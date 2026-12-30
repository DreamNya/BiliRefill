import { base, Dav, DavError, DavLimitError } from "./dav";
import { check, chunkSize, digest, json, maxFile, maxRows, volumeSuffixes } from "./snapshot";
type UploadProgress = { meta: Manifest; next: number };
export type Pending = UploadProgress & { payload: string; includeSettings?: boolean };

const marker = /^\d{4}-\d{2}-\d{2}T\d{9}Z_[a-f0-9]{32}\.manifest\.json$/;
export type Manifest = {
    version: 1 | 2;
    id: string;
    createdAt: number;
    records: number;
    countScope: "visible";
    bytes: number;
    parts: number;
    sha256: string;
};

export async function manifest(file: Blob, createdAt: number, records: number): Promise<Manifest> {
    const stamp = new Date(createdAt).toISOString().replace(/[:.]/g, "");
    return {
        version: file.size > chunkSize ? 2 : 1,
        id: stamp + "_" + crypto.randomUUID().replaceAll("-", ""),
        createdAt,
        records,
        countScope: "visible",
        bytes: file.size,
        parts: Math.ceil(file.size / chunkSize),
        sha256: await digest(file),
    };
}
function body(m: Manifest, i: number) {
    const name = m.id + ".json.gz";
    if (m.parts === 1) {
        return name;
    }
    return name + volumeSuffixes[i];
}
export function validManifest(m: Manifest) {
    return (
        (m?.version === 1 ? m.parts === 1 : m?.version === 2 && m.parts > 1) &&
        m.countScope === "visible" &&
        typeof m.id === "string" &&
        marker.test(m.id + ".manifest.json") &&
        Number.isSafeInteger(m.createdAt) &&
        m.createdAt > 0 &&
        Number.isSafeInteger(m.records) &&
        m.records >= 0 &&
        m.records <= maxRows &&
        Number.isSafeInteger(m.bytes) &&
        m.bytes > 0 &&
        m.bytes <= maxFile &&
        m.parts === Math.ceil(m.bytes / chunkSize) &&
        /^[0-9a-f]{64}$/.test(m.sha256)
    );
}
async function existing(dav: Dav, path: string, limit: number) {
    try {
        return await dav.get(dav.folder + path, limit);
    } catch (e) {
        if (e instanceof DavError && e.status === 404) {
            return;
        }
        throw e;
    }
}
export async function download(dav: Dav, m: Manifest) {
    const parts: Blob[] = [];
    for (let i = 0; i < m.parts; i++) {
        parts.push(await dav.get(dav.folder + body(m, i), chunkSize));
    }
    const file = new Blob(parts, { type: "application/gzip" });
    check(file.size === m.bytes && (await digest(file)) === m.sha256, "备份不完整或已损坏");
    return file;
}

async function ensureFolders(dav: Dav) {
    for (const path of [base, dav.folder]) {
        try {
            await dav.list(path, 0);
        } catch (e) {
            if (!(e instanceof DavError && e.status === 404)) {
                throw e;
            }
            await dav.mkdir(path);
        }
    }
}

// 只重用原任务的路径和冻结字节。即使上次 PUT 成功后未收到应答，也可在原位置继续。
export async function upload(
    dav: Dav,
    job: UploadProgress,
    file: Blob,
    resume: boolean,
    checkpoint: (next: number) => Promise<void>,
    verifyContent = false
) {
    const m = job.meta;
    const name = m.id + ".manifest.json";
    await ensureFolders(dav);
    const text = JSON.stringify(m);
    if (resume) {
        check(file.size === m.bytes && (await digest(file)) === m.sha256, "本机暂存文件损坏");
    }
    const committed = resume ? await existing(dav, name, 4096) : undefined;
    const hasManifest = !!committed && (await committed.text()) === text;
    for (let i = 0; i < m.parts; i++) {
        const path = body(m, i);
        const part = file.slice(i * chunkSize, (i + 1) * chunkSize);
        // 断点之前及应答不确定的当前片允许直接认领，缺失或截断时补传。
        const saved = resume && (hasManifest || i <= job.next) ? await existing(dav, path, chunkSize) : undefined;
        if (!saved || saved.size !== part.size || (await digest(saved)) !== (await digest(part))) {
            await dav.put(dav.folder + path, part);
        }
        if (!hasManifest && i >= job.next) {
            await checkpoint(i + 1);
        }
    }
    const manifestBlob = new Blob([text]);
    if (!hasManifest) {
        await dav.put(dav.folder + name, manifestBlob);
    }
    // 新清单必须回读。只保留一份时，补传完成后也要重新确认清单和全部正文。
    if (!hasManifest || verifyContent) {
        const saved = await existing(dav, name, 4096);
        check(saved && (await saved.text()) === text, "备份清单回读失败");
    }
    if (verifyContent) {
        await download(dav, m);
    } else {
        await verifySizes(dav, m, file, manifestBlob, hasManifest);
    }
}

// 普通备份优先一次列出大小。仅在目录超限时单查，大小未知时按需回读比对冻结字节。
async function verifySizes(dav: Dav, m: Manifest, file: Blob, manifestBlob: Blob, hasManifest: boolean) {
    const name = m.id + ".manifest.json";
    let remote: Map<string, number | undefined> | undefined;
    try {
        remote = await dav.sizes(dav.folder);
    } catch (e) {
        if (!(e instanceof DavLimitError)) {
            throw e;
        }
    }
    const sizeOf = async (path: string) => {
        if (remote) {
            check(remote.has(path), "备份不完整或已损坏");
            return remote.get(path);
        }
        try {
            return await dav.size(dav.folder + path);
        } catch (e) {
            if (e instanceof DavError && e.status === 404) {
                check(false, "备份不完整或已损坏");
            }
            throw e;
        }
    };
    const manifestSize = await sizeOf(name);
    if (manifestSize !== undefined) {
        check(manifestSize === manifestBlob.size, "备份不完整或已损坏");
    } else if (hasManifest) {
        const saved = await existing(dav, name, 4096);
        check(saved && (await saved.text()) === (await manifestBlob.text()), "备份不完整或已损坏");
    }
    for (let i = 0; i < m.parts; i++) {
        const path = body(m, i);
        const part = file.slice(i * chunkSize, (i + 1) * chunkSize);
        const actual = await sizeOf(path);
        if (actual !== undefined) {
            check(actual === part.size, "备份不完整或已损坏");
        } else {
            const saved = await existing(dav, path, chunkSize);
            check(saved && saved.size === part.size && (await digest(saved)) === (await digest(part)), "备份不完整或已损坏");
        }
    }
}

export async function deviceFiles(dav: Dav) {
    try {
        return await dav.list(dav.folder);
    } catch (e) {
        if (e instanceof DavError && e.status === 404) {
            return new Map<string, boolean>();
        }
        throw e;
    }
}

function manifestNames(files: Map<string, boolean>, pendingId?: string) {
    const excluded = pendingId && pendingId + ".manifest.json";
    return [...files.keys()]
        .filter((name) => name !== excluded && marker.test(name) && !files.get(name))
        .sort()
        .reverse();
}

async function readManifest(dav: Dav, name: string) {
    // 目录列出后文件又消失，不能用不完整的视图决定删除哪些版本。
    const data = await dav.get(dav.folder + name, 4096);
    let meta: Manifest;
    try {
        meta = (await json(data)) as Manifest;
    } catch {
        return undefined;
    }
    return validManifest(meta) && meta.id + ".manifest.json" === name ? meta : undefined;
}

async function readManifests(dav: Dav, names: string[]) {
    const results: Manifest[] = [];
    const batch = 4;
    for (let i = 0; i < names.length; i += batch) {
        const group = await Promise.all(names.slice(i, i + batch).map((name) => readManifest(dav, name)));
        for (const meta of group) {
            if (meta) {
                results.push(meta);
            }
        }
    }
    return results;
}

function complete(files: Map<string, boolean>, meta: Manifest) {
    for (let i = 0; i < meta.parts; i++) {
        if (files.get(body(meta, i)) !== false) {
            return false;
        }
    }
    return true;
}

// 一次刷新共用目录快照。分页只读取当前批清单，失败后仍能重试本批。
export async function versionPages(dav: Dav, pendingId?: string) {
    const files = await deviceFiles(dav);
    const names = manifestNames(files, pendingId);
    let offset = 0;
    return async () => {
        const page = names.slice(offset, offset + 20);
        const results = await readManifests(dav, page);
        offset += page.length;
        return { items: results.filter((meta) => complete(files, meta)), more: offset < names.length };
    };
}

async function removeIgnoringMissing(dav: Dav, path: string) {
    try {
        await dav.remove(path);
    } catch (e) {
        if (e instanceof DavError && e.status === 404) {
            return;
        }
        throw e;
    }
}

export async function deleteVersion(dav: Dav, meta: Manifest, onProgress?: () => void) {
    check(validManifest(meta), "备份清单无效");
    // 先删正文分片，最后删清单；404 视为已删除，确保中断后可幂等重试。
    for (let i = 0; i < meta.parts; i++) {
        await removeIgnoringMissing(dav, dav.folder + body(meta, i));
        onProgress?.();
    }
    await removeIgnoringMissing(dav, dav.folder + meta.id + ".manifest.json");
}

async function removeVersion(dav: Dav, files: Map<string, boolean>, meta: Manifest) {
    // 最后删清单。中途退出，下一次轮换仍能从清单找到剩余文件。
    for (let i = 0; i < meta.parts; i++) {
        const path = body(meta, i);
        if (files.get(path) === false) {
            await dav.remove(dav.folder + path);
        }
    }
    await dav.remove(dav.folder + meta.id + ".manifest.json");
}

export async function prune(dav: Dav, keepCount: number, current: Manifest) {
    if (!Number.isSafeInteger(keepCount) || keepCount <= 0) {
        return;
    }
    const files = await dav.list(dav.folder);
    const names = manifestNames(files);
    check(files.get(current.id + ".manifest.json") === false && complete(files, current), "最新备份缺少文件，已停止清理");
    // 仅目录中 ID 最大的发布者可以清理，避免并发发布者互删。较早的续传留待下次轮换。
    if (names[0] !== current.id + ".manifest.json" || names.length <= keepCount) {
        return;
    }

    // 先完成全部读取。只有清单有效且正文齐全的版本才占保留名额。
    const previous = await readManifests(dav, names.slice(1));
    let kept = 1;
    for (const meta of previous) {
        if (kept < keepCount) {
            if (complete(files, meta)) {
                kept++;
            }
            continue;
        }
        await removeVersion(dav, files, meta);
    }
}
