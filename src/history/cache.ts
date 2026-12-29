import { cacheReady, day, metadataLimit, MiB, settings } from "./cache-settings";

const stores = {
    metadata: { name: "bilirefill-metadata-v1", limit: metadataLimit },
    covers: {
        name: "bilirefill-covers-v1",
        get limit() {
            return settings.coverMiB * MiB;
        },
    },
};
type Bucket = keyof typeof stores;
type Item = { key: string; body: Blob; missing?: boolean };
export type CacheUsage = { bytes: number; count: number };
const lock = "bilirefill-history-cache";
export const clearKey = "bilirefill:cache-cleared";
export const clearResultKey = "bilirefill:cache-clear-result";
const timeHeader = "x-bilirefill-time";
const sizeHeader = "x-bilirefill-size";
const missingHeader = "x-bilirefill-missing";
const sizeKey = (name: string) => name + ":bytes";
export const missingTTL = day;

export function fresh(time: number, now = Date.now(), lifetime = settings.metadataDays * day) {
    return Number.isFinite(time) && time <= now && now - time < lifetime;
}

export function freshCover(time: number, now = Date.now()) {
    return fresh(time, now, settings.coverDays * day);
}

export function cachedAt(headers: Headers) {
    return Number(headers.get(timeHeader) ?? NaN);
}

function freshEntry(bucket: Bucket, at: number, missing: boolean, now = Date.now()) {
    return bucket === "covers" ? freshCover(at, now) : fresh(at, now, missing ? missingTTL : undefined);
}

export async function cached(bucket: Bucket, key: string) {
    try {
        const response = await caches.match(key, { cacheName: stores[bucket].name });
        if (!response?.ok) {
            return;
        }
        if (freshEntry(bucket, cachedAt(response.headers), response.headers.has(missingHeader))) {
            return response;
        }
    } catch {
        // 缓存不可用时，仍允许本屏在线展示。
    }
    return undefined;
}

// 写入时间与字节数也保留在请求头中。keys() 即可估算容量，无须读取所有图片。
async function trim(cache: Cache, bucket: Bucket, limit: number): Promise<CacheUsage> {
    const entries = (await cache.keys()).map((request) => ({
        request,
        at: cachedAt(request.headers),
        missing: request.headers.has(missingHeader),
        size: Number(request.headers.get(sizeHeader)),
    }));
    const now = Date.now();
    const expired: Request[] = [];
    const valid: typeof entries = [];
    for (const entry of entries) {
        if (!freshEntry(bucket, entry.at, entry.missing, now) || !Number.isSafeInteger(entry.size) || entry.size <= 0) {
            expired.push(entry.request);
        } else {
            valid.push(entry);
        }
    }
    valid.sort((a, b) => b.at - a.at);
    let bytes = 0;
    let count = 0;
    for (const { request, size, missing } of valid) {
        if (bytes + size > limit) {
            expired.push(request);
        } else {
            bytes += size;
            // 缺失 BV 的冷却标记占用空间，但不算一条视频资料。
            if (!missing) {
                count++;
            }
        }
    }
    for (let offset = 0; offset < expired.length; offset += 32) {
        await Promise.all(expired.slice(offset, offset + 32).map((request) => cache.delete(request)));
    }
    return { bytes, count };
}

export async function saveBatch(bucket: Bucket, items: Item[], epoch: string | null, signal: AbortSignal) {
    if (!items.length || signal.aborted) {
        return;
    }
    await cacheReady;
    if (signal.aborted) {
        return;
    }
    await navigator.locks
        .request(lock, { signal }, async () => {
            if (localStorage.getItem(clearKey) !== epoch || signal.aborted) {
                return;
            }
            const { name, limit } = stores[bucket];
            const cache = await caches.open(name);
            // 只记总字节数上界，避免每下载一张图就枚举整个缓存。覆盖写入可能高估，接近上限再校准。
            const keyForSize = sizeKey(name);
            const previous = localStorage.getItem(keyForSize);
            let bytes = previous === null ? (await trim(cache, bucket, limit)).bytes : Number(previous);
            for (const { key, body, missing } of items) {
                if (signal.aborted) {
                    break;
                }
                if (!body.size || body.size > limit) {
                    continue;
                }
                if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes + body.size > limit) {
                    bytes = (await trim(cache, bucket, Math.min(limit - body.size, limit * 0.9))).bytes;
                }
                bytes += body.size;
                localStorage.setItem(keyForSize, String(bytes));
                const headers: Record<string, string> = { [timeHeader]: String(Date.now()), [sizeHeader]: String(body.size) };
                if (missing) {
                    headers[missingHeader] = "1";
                }
                const put = () => cache.put(new Request(key, { headers }), new Response(body, { headers }));
                try {
                    await put();
                } catch (error) {
                    if (!(error instanceof DOMException && error.name === "QuotaExceededError")) {
                        throw error;
                    }
                    bytes = (await trim(cache, bucket, Math.min(limit / 2, limit - body.size))).bytes + body.size;
                    localStorage.setItem(keyForSize, String(bytes));
                    await put();
                }
            }
        })
        .catch(() => undefined);
}

export async function usage() {
    await cacheReady;
    return navigator.locks.request(lock, async () => {
        const names = await caches.keys();
        const scan = async (bucket: Bucket) => {
            const { name, limit } = stores[bucket];
            if (!names.includes(name)) {
                return { bytes: 0, count: 0 };
            }
            const result = await trim(await caches.open(name), bucket, limit);
            localStorage.setItem(sizeKey(name), String(result.bytes));
            return result;
        };
        return { metadata: await scan("metadata"), covers: await scan("covers") };
    });
}

export async function clearCache() {
    await navigator.locks.request(lock, async () => {
        const id = crypto.randomUUID();
        localStorage.setItem(clearKey, id);
        const results = await Promise.allSettled(
            Object.values(stores).map(({ name }) => {
                localStorage.removeItem(sizeKey(name));
                return caches.delete(name);
            })
        );
        const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
        localStorage.setItem(clearResultKey, id + ":" + (failed ? "failed" : "ok"));
        if (failed) {
            throw failed.reason;
        }
    });
}
