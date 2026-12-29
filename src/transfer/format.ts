import { isPreference, type Preference } from "../shared/creator-preferences";
import { importableSettings, type ExtensionSettings } from "../shared/extension-settings";
import { backupHeader, check, chunkSize, digest, json, unzip, maxRaw, maxRows, volumeSuffixes } from "../backup/snapshot";
import { fitsHistoryText, isDeleted, isStoredRecord, isTimestamp, type StoredRecord } from "../shared/history";
import { isObject, isPartKey, keyId } from "../shared/identity";
import { convertLegacy } from "./legacy";
import { readArchive } from "./zip";

// 油猴脚本身份用于识别旧文件，独立于扩展显示名称。
const scriptName = "Bilibili视频观看历史记录";
const namespace = "Bilibili-video-History";

export type Issue = {
    kind: "broken" | "conflict" | "warning";
    key: string;
    reason: string;
    raw: unknown;
    current?: StoredRecord | Preference;
};
export type Candidate = { key: string; raw: unknown; record: StoredRecord };
export type Source = {
    name: string;
    hasHistory: boolean;
    settings?: Partial<ExtensionSettings>;
    skippedSettings?: number;
    up?: { rows: Preference[]; issues: Issue[]; duplicates: number };
    rows: Candidate[];
    issues: Issue[];
    duplicates: number;
};

function decode64(text: string) {
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function matchesSource(source: string) {
    const header = /^\s*\/\/[ \t]*==UserScript==([\s\S]*?)\/\/[ \t]*==\/UserScript==/m.exec(source)?.[1];
    return (
        !!header &&
        /^[ \t]*\/\/[ \t]*@name[ \t]+(.+)$/m.exec(header)?.[1]?.trim() === scriptName &&
        /^[ \t]*\/\/[ \t]*@namespace[ \t]+(.+)$/m.exec(header)?.[1]?.trim() === namespace
    );
}

function matchesScript(entry: unknown) {
    if (
        !isObject(entry) ||
        (entry.name !== undefined && entry.name !== scriptName) ||
        (entry.namespace !== undefined && entry.namespace !== namespace)
    ) {
        return false;
    }
    if (typeof entry.source === "string") {
        try {
            return matchesSource(entry.source.includes("==UserScript==") ? entry.source : decode64(entry.source));
        } catch {
            return false;
        }
    }
    return entry.name === scriptName && entry.namespace === namespace;
}

function legacyStorage(value: unknown) {
    let storage = value;
    if (Array.isArray(value) || (isObject(value) && ("scripts" in value || "storage" in value))) {
        const entries = Array.isArray(value) ? value : "scripts" in value ? value.scripts : [value];
        const targets = Array.isArray(entries) ? entries.filter(matchesScript) : [];
        if (targets.length !== 1 || !isObject(targets[0])) {
            throw new Error("无法唯一确认旧脚本名称和命名空间，请单独选择目标 .storage.json");
        }
        storage = targets[0].storage;
    }
    if (typeof storage === "string") {
        try {
            storage = JSON.parse(storage.trimStart().startsWith("{") ? storage : decode64(storage));
        } catch {
            throw new Error("脚本存储编码无效");
        }
    }
    if (isObject(storage) && "data" in storage) {
        storage = storage.data;
    }
    if (!isObject(storage) || !Object.keys(storage).some((k) => /^bv/i.test(k))) {
        throw new Error("没有找到旧 BV 历史，请确认已包含脚本存储");
    }
    return storage;
}

function section(value: unknown) {
    check(isObject(value) && Array.isArray(value.records) && value.records.length <= maxRows, "备份分区结构或记录数无效");
    return value.records as unknown[];
}

export function samePreference(a: Preference, b: Preference) {
    return (
        a.mid === b.mid &&
        a.name === b.name &&
        a.playbackRate === b.playbackRate &&
        a.aiSubtitle === b.aiSubtitle &&
        a.updatedAt === b.updatedAt
    );
}

export function isVisibleRow(item: Candidate | Preference) {
    return !("record" in item) || item.record.status !== "deleted";
}

// 同一身份出现不同内容时，从候选中剔除该身份，并列出所有冲突项。
function collect<T extends Candidate | Preference>(
    section: { rows: T[]; duplicates: number; issues: Issue[] },
    equals: (a: T, b: T) => boolean,
    conflict: (row: T) => Issue
) {
    const seen = new Map<number | string, T | null>();
    return {
        add(id: number | string, item: T) {
            const previous = seen.get(id);
            if (previous === undefined) {
                seen.set(id, item);
            } else if (previous && equals(previous, item)) {
                if (isVisibleRow(item)) {
                    section.duplicates++;
                }
            } else {
                if (previous) {
                    section.issues.push(conflict(previous));
                }
                section.issues.push(conflict(item));
                seen.set(id, null);
            }
        },
        finish() {
            for (const row of seen.values()) {
                if (row) {
                    section.rows.push(row);
                }
            }
        },
    };
}

function parseUp(records: unknown[]) {
    const up: NonNullable<Source["up"]> = { rows: [], issues: [], duplicates: 0 };
    const entries = collect(up, samePreference, (raw) => ({
        kind: "conflict",
        key: "UP " + raw.mid,
        reason: "文件内同一 UP 主有不同偏好",
        raw,
    }));
    for (const [i, raw] of records.entries()) {
        if (isPreference(raw)) {
            entries.add(raw.mid, raw);
        } else {
            up.issues.push({ kind: "broken", key: "up.records[" + i + "]", reason: "UP 主偏好无效", raw });
        }
    }
    entries.finish();
    return up;
}

export function parseSource(input: unknown): Source {
    const source: Source = { name: "旧脚本", hasHistory: true, rows: [], issues: [], duplicates: 0 };
    const entries = collect(
        source,
        (a, b) => sameRecord(a.record, b.record),
        ({ key, raw }) => ({
            kind: "conflict",
            key,
            raw,
            reason: "文件内同一 BV/P 有不同内容",
        })
    );
    if (isObject(input) && ("history" in input || "up" in input || "format" in input)) {
        check(!("records" in input), "备份分区结构无效");
        // 完整扩展备份必须包含当前三个分区。独立分区 JSON 不带备份头。
        if ("format" in input || "version" in input || "exportedAt" in input) {
            check(input.format === backupHeader.format && input.version === backupHeader.version, "备份标识或版本不受支持");
            check(isTimestamp(input.exportedAt), "导出时间无效");
            check("settings" in input && "history" in input && "up" in input, "扩展备份缺少扩展设置、观看历史或 UP 主偏好");
        }
        source.name = "扩展备份 v" + backupHeader.version;
        if ("settings" in input) {
            check(isObject(input.settings), "扩展设置必须是对象");
            const settings = importableSettings(input.settings);
            const valid = Object.keys(settings).length;
            source.skippedSettings = Object.keys(input.settings).length - valid;
            if (valid) {
                source.settings = settings;
            }
        }
        source.hasHistory = "history" in input;
        const records = source.hasHistory ? section(input.history) : [];
        if ("up" in input) {
            const up = section(input.up);
            check(records.length + up.length <= maxRows, "单卷记录超过上限");
            source.up = parseUp(up);
        }
        records.forEach((raw: unknown, i: number) => {
            if (isStoredRecord(raw) && raw.revision < Number.MAX_SAFE_INTEGER) {
                const key = keyId(raw);
                entries.add(key, { key, raw, record: raw });
            } else {
                source.issues.push({ kind: "broken", key: "history.records[" + i + "]", raw, reason: "备份记录或版本无效" });
            }
        });
        // 文件内冲突可能同时带出同一分 P 的旧标题、进度和删除标记，整组不进入报告。
        if (source.issues.length) {
            const deleted = new Set<string>();
            for (const raw of records) {
                if (isDeleted(raw) && isPartKey(raw)) {
                    deleted.add(keyId(raw));
                }
            }
            source.issues = source.issues.filter(({ raw }) => !isDeleted(raw) && !(isPartKey(raw) && deleted.has(keyId(raw))));
        }
    } else {
        for (const [key, raw] of Object.entries(legacyStorage(input))) {
            try {
                const { record, warning } = convertLegacy(key, raw);
                check(fitsHistoryText(record), "标题超过安全上限，请另存原始记录");
                if (warning) {
                    source.issues.push({ kind: "warning", key, raw, reason: warning });
                }
                entries.add(keyId(record), { key, raw, record });
            } catch (error) {
                source.issues.push({ kind: "broken", key, raw, reason: error instanceof Error ? error.message : "旧值无效" });
            }
        }
    }
    entries.finish();
    return source;
}

export function sameRecord(a: StoredRecord, b: StoredRecord) {
    return (
        Object.keys(a).length === Object.keys(b).length &&
        Object.keys(a).every((field) => field === "revision" || Reflect.get(a, field) === Reflect.get(b, field))
    );
}

async function readCompressed(file: Blob) {
    const input = await json(await unzip(file));
    // 压缩快照的所有分区都必须完整，不能把部分损坏的备份当作成功恢复。
    check(
        isObject(input) &&
            "format" in input &&
            Object.keys(input).every((key) => ["format", "version", "exportedAt", "history", "up", "settings"].includes(key)) &&
            ["history", "up"].every((key) => isObject(input[key]) && Object.keys(input[key]).length === 1)
    );
    const source = parseSource(input);
    // 压缩包校验按原始行数检查重复键，包括不计入界面统计的删除标记。
    check(!source.issues.length && source.rows.length === section(input.history).length, "存在无效或重复的分 P 记录");
    check(!source.up?.issues.length && !source.up?.duplicates, "存在无效或重复的 UP 主偏好");
    return source;
}

function combineFiles(files: File[]) {
    const first = files[0];
    check(first, "尚未选择文件");
    const name = /^(.+\.json\.gz)\.\d{3}$/i.exec(first.name)?.[1];
    if (!name) {
        check(files.length === 1, "一次只能选择一个文件或同一份 WebDAV 备份的全部分卷");
        return first;
    }
    check(files.length > 1 && files.length <= volumeSuffixes.length, "请一次选齐同一份 WebDAV 备份的所有分卷");
    const ordered = [...files].sort((a, b) => a.name.localeCompare(b.name));
    for (const [i, part] of ordered.entries()) {
        check(part.name === name + volumeSuffixes[i], "分卷缺失、重复或来自不同备份，请从 .001 开始选齐所有分卷");
        check(part.size > 0 && part.size <= chunkSize, "分卷大小无效");
    }
    return new File(ordered, name, { type: "application/gzip" });
}

export async function readFile(input: File | File[]) {
    const files = Array.isArray(input) ? input : [input];
    const file = combineFiles(files);
    check(file.size <= maxRaw, "文件过大");
    const header = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    if (header[0] === 31 && header[1] === 139) {
        try {
            return { source: await readCompressed(file), id: await digest(file), name: file.name };
        } catch (error) {
            if (files.length > 1 && error instanceof TypeError) {
                throw new Error("分卷不完整或已损坏，请检查是否选齐最后一卷", { cause: error });
            }
            throw error;
        }
    }
    check(!/\.gz$/i.test(file.name), "gzip 文件头无效");
    const buffer = await file.arrayBuffer();
    const zipped = buffer.byteLength >= 4 && new DataView(buffer).getUint32(0, true) === 0x04034b50;
    const text = zipped ? await readArchive(buffer, matchesSource) : new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    // 从 GM 存储中截取部分键值时，最后一项可能保留分隔逗号。仅兼容这种顶层旧键值表。
    const content = !zipped && /^\s*\{\s*"BV[a-z0-9]{10}(?:\?p=\d+)?"\s*:/i.test(text) ? text.replace(/,(\s*})\s*$/, "$1") : text;
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch {
        throw new Error("无法解析文件，请选择 UTF-8 JSON 或 Tampermonkey 备份");
    }
    const source = parseSource(parsed);
    return { source, id: (await digest(buffer)) + ":" + Intl.DateTimeFormat().resolvedOptions().timeZone, name: file.name };
}
