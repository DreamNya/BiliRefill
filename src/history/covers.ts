import { cached, cachedAt, saveBatch } from "./cache";
import { request } from "./network";

const maxSize = 2 * 1024 * 1024;
const lanes = [0, 1, 2];

async function picture(response: Response) {
    if (Number(response.headers.get("Content-Length")) > maxSize) {
        throw new Error("封面过大");
    }
    const blob = await response.blob();
    if (!/^image\/(webp|jpeg|png|avif)$/i.test(blob.type) || !blob.size || blob.size > maxSize) {
        throw new Error("封面无效");
    }
    return blob;
}

async function download(url: string, signal: AbortSignal, epoch: string | null) {
    const blob = await picture(await request(url, signal));
    const image = await createImageBitmap(blob);
    image.close();
    const at = Date.now();
    await saveBatch("covers", [{ key: url, body: blob }], epoch, signal);
    return { blob, at };
}

export async function showCovers(
    urls: string[],
    targets: (url: string) => HTMLElement[],
    canFetch: (url: string) => boolean,
    failed: (url: string) => void,
    signal: AbortSignal,
    epoch: string | null
) {
    // 每个下载槽在同源标签页间共享。等待锁期间不固定卡片，拿到锁后再检查。
    await Promise.all(
        lanes.map(async (lane) => {
            while (urls.length && !signal.aborted) {
                const url = urls.shift()!;
                try {
                    const result = await navigator.locks.request("bilirefill-cover-" + lane, { signal }, async () => {
                        if (!targets(url).length) {
                            return;
                        }
                        const hit = await cached("covers", url);
                        if (hit) {
                            return { blob: await picture(hit), at: cachedAt(hit.headers) };
                        }
                        if (!targets(url).length || !canFetch(url)) {
                            return;
                        }
                        return download(url, signal, epoch);
                    });
                    if (!result || signal.aborted) {
                        continue;
                    }
                    const src = URL.createObjectURL(result.blob);
                    try {
                        for (const cover of targets(url)) {
                            const image = new Image();
                            image.dataset.cachedAt = String(result.at);
                            image.dataset.coverUrl = url;
                            image.alt = "";
                            image.src = src;
                            await image.decode();
                            if (targets(url).includes(cover)) {
                                cover.prepend(image);
                            }
                        }
                    } finally {
                        URL.revokeObjectURL(src);
                    }
                } catch {
                    if (!signal.aborted) {
                        failed(url);
                    }
                }
            }
        })
    );
}
