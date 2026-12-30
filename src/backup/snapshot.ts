import { creatorTransaction } from "../background/creator-preferences";
import { isPreference, type Preference } from "../shared/creator-preferences";
import { extensionDefaults, extensionSettings, sameSettings, type ExtensionSettings } from "../shared/extension-settings";
import { transaction, resultOf } from "../background/database";
import { decode } from "../background/repository";
import { isDeleted, type StoredRecord } from "../shared/history";
import { keyId } from "../shared/identity";
import { settingsPermission } from "../firefox";

export const backupHeader = { format: "bilirefill", version: 1 } as const;
export const maxRows = 300000;
export const maxRaw = 96 * 1024 * 1024;
export const maxFile = 32 * 1024 * 1024;
export const chunkSize = 1024 * 1024;
export const volumeSuffixes = Array.from(
    { length: Math.ceil(maxFile / chunkSize) },
    (_, i) => "." + String(i + 1).padStart(3, "0")
);
export const day = 86400000;
export function check(ok: unknown, reason = "备份结构或完整性校验失败"): asserts ok {
    if (!ok) {
        throw new Error(reason);
    }
}
export async function digest(blob: Blob | ArrayBuffer) {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", blob instanceof Blob ? await blob.arrayBuffer() : blob));
    return Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
}
export async function bounded(stream: ReadableStream<Uint8Array>, limit: number) {
    const reader = stream.getReader();
    const parts: BlobPart[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            return new Blob(parts);
        }
        size += value.byteLength;
        if (size > limit) {
            await reader.cancel();
            throw new Error("文件或解压后的内容超过安全上限");
        }
        parts.push(value as Uint8Array<ArrayBuffer>);
    }
}
export async function gzip(raw: Blob) {
    check(raw.size <= maxRaw, "备份原文超过 96 MiB，请到工具页分卷导出");
    return bounded(raw.stream().pipeThrough(new CompressionStream("gzip")), maxFile);
}
export async function unzip(file: Blob) {
    check(file.size <= maxFile, "压缩文件过大");
    return bounded(file.stream().pipeThrough(new DecompressionStream("gzip")), maxRaw);
}
export async function json(blob: Blob): Promise<unknown> {
    check(blob.size <= maxRaw, "文件超过安全上限");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await blob.arrayBuffer());
    return JSON.parse(text);
}

function historyRecord(row: unknown) {
    const record = decode(row).record;
    check(record.revision < Number.MAX_SAFE_INTEGER, keyId(record) + " 版本超限，请到工具页导出 JSON 备份并核对损坏记录清单");
    return record;
}

function creatorRecord(row: unknown) {
    check(isPreference(row), "UP 主偏好损坏，请到工具页导出 JSON 备份并核对损坏记录清单");
    return row;
}

function decodePage<T>(
    section: "history" | "up",
    rows: unknown[],
    read: (raw: unknown) => T,
    keys?: IDBValidKey[],
    damaged?: string[]
) {
    const records: T[] = [];
    for (const [i, row] of rows.entries()) {
        try {
            records.push(read(row));
        } catch (error) {
            if (section === "history" && isDeleted(row)) {
                // 手动备份不展示已删除的损坏项。自动备份仍须完整，错误中也不暴露主键。
                if (!damaged) {
                    throw new Error("观看历史数据异常，无法生成完整备份。本机数据未改动。", { cause: error });
                }
                continue;
            }
            if (!damaged || !keys) {
                throw error;
            }
            damaged.push((section === "up" ? "UP " : "") + JSON.stringify(keys[i]));
        }
    }
    return records;
}

// 每个库在各自的只读事务内分页。手动导出按实际键推进，即使整页损坏也能继续。
async function scan<T extends StoredRecord | Preference>(
    section: "history" | "up",
    read: (raw: unknown) => T,
    keyOf: (record: T) => IDBValidKey,
    visit: (rows: T[]) => void,
    damaged?: string[]
) {
    const run = section === "history" ? transaction : creatorTransaction;
    await run("readonly", async (store) => {
        let range: IDBKeyRange | undefined;
        for (;;) {
            const rows: unknown[] = await resultOf(store.getAll(range, 500));
            if (!rows.length) {
                return;
            }
            const keys = damaged ? await resultOf(store.getAllKeys(range, 500)) : undefined;
            const records = decodePage(section, rows, read, keys, damaged);
            let cursor: IDBValidKey;
            if (keys) {
                cursor = keys.at(-1)!;
            } else {
                cursor = keyOf(records.at(-1)!);
            }
            range = IDBKeyRange.lowerBound(cursor, true);
            visit(records);
        }
    });
}

class BackupPacker {
    private readonly header: string;
    private readonly between = ']},"up":{"records":[';
    private readonly end = "]}}";
    private readonly fixed: number;
    private readonly parts: Blob[] = [];
    private sections = { history: [] as BlobPart[], up: [] as BlobPart[] };
    private bytes: number;
    private rows = 0;

    constructor(
        private readonly mode: "manual" | "webdav",
        createdAt: number,
        settings: Partial<ExtensionSettings>,
        private readonly limit: number
    ) {
        this.header =
            JSON.stringify({ ...backupHeader, exportedAt: createdAt, settings }).slice(0, -1) + ',"history":{"records":[';
        this.fixed = this.header.length + this.between.length + this.end.length;
        check(this.fixed <= limit, "备份设置超过文件限制");
        this.bytes = this.fixed;
    }

    append(section: "history" | "up", records: StoredRecord[] | Preference[]) {
        if (!records.length) {
            return;
        }
        const chunk = new Blob([JSON.stringify(records).slice(1, -1)]);
        const size = chunk.size + (this.sections[section].length ? 1 : 0);
        if (this.mode === "webdav") {
            check(this.rows + records.length <= maxRows, "记录超过 30 万条，请到工具页分卷导出");
            check(this.bytes + size <= this.limit, "整库原文超过 96 MiB，请到工具页分卷导出");
        } else if (chunk.size + this.fixed > this.limit || records.length > maxRows) {
            check(records.length > 1, "单条记录超过文件限制，无法导出");
            const mid = Math.floor(records.length / 2);
            this.append(section, records.slice(0, mid));
            this.append(section, records.slice(mid));
            return;
        } else if (this.bytes + size > this.limit || this.rows + records.length > maxRows) {
            this.flush();
        }
        const pieces = this.sections[section];
        if (pieces.length) {
            pieces.push(",");
            this.bytes++;
        }
        pieces.push(chunk);
        this.rows += records.length;
        this.bytes += chunk.size;
    }

    finish() {
        this.flush();
        return this.parts;
    }

    private flush() {
        this.parts.push(
            new Blob([this.header, ...this.sections.history, this.between, ...this.sections.up, this.end], {
                type: "application/json",
            })
        );
        this.sections = { history: [], up: [] };
        this.bytes = this.fixed;
        this.rows = 0;
    }
}

export async function readExtensionSettings() {
    return extensionSettings(await chrome.storage.local.get(Object.keys(extensionDefaults)));
}

// 两种导出共用 v1 序列化。WebDAV 只允许完整单卷，分片在压缩之后进行。
export async function buildBackup(mode: "manual" | "webdav", limit = maxRaw) {
    const createdAt = Date.now();
    // v1 导入要求 settings 字段存在。未授权时用空对象，不让默认值覆盖其他设备的设置。
    const settings =
        __FIREFOX__ && mode === "webdav" && !(await chrome.permissions.contains(settingsPermission()))
            ? null
            : await readExtensionSettings();
    const packer = new BackupPacker(mode, createdAt, __FIREFOX__ ? (settings ?? {}) : settings!, limit);
    const damaged: string[] = [];
    const skipDamaged = mode === "manual" ? damaged : undefined;
    let count = 0;
    let upCount = 0;
    let deleted = 0;
    await scan(
        "history",
        historyRecord,
        (record) => [record.bvid, record.p],
        (records) => {
            packer.append("history", records);
            count += records.length;
            deleted += records.filter((r) => r.status === "deleted").length;
        },
        skipDamaged
    );
    await scan(
        "up",
        creatorRecord,
        (record) => record.mid,
        (records) => {
            packer.append("up", records);
            upCount += records.length;
        },
        skipDamaged
    );
    const parts = packer.finish();
    return { createdAt, blob: parts[0]!, parts, count, deleted, historyCount: count - deleted, upCount, damaged, settings };
}

export async function snapshot() {
    const { createdAt, blob, count, historyCount, upCount, settings } = await buildBackup("webdav");
    // 删除标记仍需备份并计入文件上限，清单只统计用户可见的记录。
    if (!count && !upCount && ((__FIREFOX__ && !settings) || sameSettings(settings!, extensionDefaults))) {
        return;
    }
    if (__FIREFOX__) {
        return { file: await gzip(blob), createdAt, records: historyCount + upCount, includeSettings: !!settings };
    }
    return { file: await gzip(blob), createdAt, records: historyCount + upCount };
}
