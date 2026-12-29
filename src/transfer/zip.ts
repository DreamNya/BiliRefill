// 仅在内存读取 Tampermonkey ZIP 的脚本头和对应存储，不解包到磁盘。
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let i = 0; i < 8; i++) {
        value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    }
    return value;
});

function crc32(bytes: Uint8Array) {
    let sum = -1;
    for (const byte of bytes) {
        sum = (sum >>> 8) ^ crcTable[(sum ^ byte) & 255]!;
    }
    return (sum ^ -1) >>> 0;
}

export async function readArchive(buffer: ArrayBuffer, matches: (source: string) => boolean) {
    const view = new DataView(buffer);
    const u16 = (i: number) => view.getUint16(i, true);
    const u32 = (i: number) => view.getUint32(i, true);
    const invalid = new Error("ZIP 目录、大小或校验值无效，请尝试解压后选择目标 .storage.json");
    let end = buffer.byteLength - 22;
    while (
        end >= Math.max(0, buffer.byteLength - 65557) &&
        (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== buffer.byteLength)
    ) {
        end--;
    }
    if (end < Math.max(0, buffer.byteLength - 65557) || u32(end + 4) !== 0 || u16(end + 8) !== u16(end + 10)) {
        throw invalid;
    }
    const entries = new Map<string, number>();
    let offset = u32(end + 16);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (let i = 0; i < u16(end + 10); i++) {
        if (offset + 46 > end || u32(offset) !== 0x02014b50) {
            throw invalid;
        }
        const size = u16(offset + 28);
        const next = offset + 46 + size + u16(offset + 30) + u16(offset + 32);
        if (next > end) {
            throw invalid;
        }
        const name = decoder.decode(new Uint8Array(buffer, offset + 46, size));
        if (entries.has(name)) {
            throw invalid;
        }
        entries.set(name, offset);
        offset = next;
    }
    if (offset !== end) {
        throw invalid;
    }

    let budget = 256 * 1024 * 1024;
    async function read(entry: number) {
        const start = u32(entry + 42);
        const compressed = u32(entry + 20);
        const length = u32(entry + 24);
        const method = u16(entry + 10);
        if (u16(entry + 8) & 1 || (method !== 0 && method !== 8) || (budget -= length) < 0) {
            throw new Error("ZIP 加密、压缩方式不支持或展开超过 256 MiB，请解压后选择目标 .storage.json");
        }
        if (start + 30 > u32(end + 16) || u32(start) !== 0x04034b50) {
            throw invalid;
        }
        const data = start + 30 + u16(start + 26) + u16(start + 28);
        if (data + compressed > u32(end + 16)) {
            throw invalid;
        }
        let bytes = new Uint8Array(buffer, data, compressed);
        if (method === 8) {
            const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
            bytes = new Uint8Array(length);
            let written = 0;
            for (;;) {
                const chunk = await reader.read();
                if (chunk.done) {
                    break;
                }
                if (written + chunk.value.length > length) {
                    await reader.cancel();
                    throw invalid;
                }
                bytes.set(chunk.value, written);
                written += chunk.value.length;
            }
            if (written !== length) {
                throw invalid;
            }
        }
        if (bytes.length !== length || crc32(bytes) !== u32(entry + 16)) {
            throw invalid;
        }
        return decoder.decode(bytes);
    }
    let target: number | undefined;
    for (const [name, entry] of entries) {
        if (!name.endsWith(".user.js")) {
            continue;
        }
        const storage = entries.get(name.slice(0, -8) + ".storage.json");
        if (storage === undefined || !matches(await read(entry))) {
            continue;
        }
        if (target !== undefined) {
            throw new Error("存在多个同名同命名空间脚本，请单独选择目标 .storage.json");
        }
        target = storage;
    }
    if (target === undefined) {
        throw new Error("ZIP 中找不到目标脚本和同名存储，请确认导出时包含脚本存储");
    }
    return read(target);
}
