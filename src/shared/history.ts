import { isObject, isPartKey, positive, type PartKey, type SummaryKey } from "./identity";

type Metadata = PartKey & {
    cid: number | null;
    title: string | null;
    partTitle: string | null;
    durationSec: number | null;
    // 只有从油猴脚本估算的时长带来源标记。
    durationSource?: "estimated";
    updatedAt: number;
    legacyTime?: string;
};
export type HistoryDraft = Metadata &
    ({ status: "visited"; positionSec: null } | { status: "watched"; positionSec: number; legacyPercent?: number });
export type HistoryRecord = HistoryDraft & { revision: number };
type Deletion = PartKey & { status: "deleted"; updatedAt: number; revision: number };
export type StoredRecord = HistoryRecord | Deletion;

const legacyTimePattern = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;

// 只判断原始数据是否已删除，供界面和报告过滤损坏项。写入前仍需完整校验。
export function isDeleted(value: unknown) {
    return isObject(value) && value.status === "deleted";
}

function nonnegative(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function isTimestamp(value: unknown): value is number {
    return nonnegative(value) && Number.isSafeInteger(value) && value <= 8640000000000000;
}

const fields = new Set([
    "bvid",
    "p",
    "cid",
    "title",
    "partTitle",
    "status",
    "updatedAt",
    "durationSec",
    "durationSource",
    "positionSec",
    "legacyPercent",
    "legacyTime",
]);

function validTitle(value: unknown) {
    return value === null || (typeof value === "string" && value.length <= 65536);
}

function checkDraft(record: Record<string, unknown>, allowRevision: boolean) {
    if (!isPartKey(record)) {
        return false;
    }
    for (const k in record) {
        if (Object.hasOwn(record, k) && !fields.has(k) && !(allowRevision && k === "revision")) {
            return false;
        }
    }
    if (
        !(record.cid === null || positive(record.cid)) ||
        !isTimestamp(record.updatedAt) ||
        ("legacyTime" in record && (typeof record.legacyTime !== "string" || !legacyTimePattern.test(record.legacyTime))) ||
        !validTitle(record.title) ||
        !validTitle(record.partTitle) ||
        !(record.durationSec === null || (nonnegative(record.durationSec) && record.durationSec > 0)) ||
        ("durationSource" in record &&
            (record.durationSource !== "estimated" || record.durationSec === null || record.status !== "watched"))
    ) {
        return false;
    }
    if (record.status === "visited") {
        return record.positionSec === null && !("legacyPercent" in record);
    }
    return (
        record.status === "watched" &&
        nonnegative(record.positionSec) &&
        (!("legacyPercent" in record) || (nonnegative(record.legacyPercent) && record.legacyPercent <= 100))
    );
}

export function isHistoryDraft(value: unknown): value is HistoryDraft {
    return isObject(value) && checkDraft(value, false);
}

// 本地读写和导入使用相同的字段上限，禁止静默截断。
export function fitsHistoryText(row: HistoryDraft | StoredRecord) {
    return row.status === "deleted" || (validTitle(row.title) && validTitle(row.partTitle));
}

export function isStoredRecord(value: unknown): value is StoredRecord {
    if (!isObject(value) || !positive(value.revision)) {
        return false;
    }
    if (value.status === "deleted") {
        if (!isPartKey(value) || !isTimestamp(value.updatedAt)) {
            return false;
        }
        let count = 0;
        for (const k in value) {
            if (Object.hasOwn(value, k) && ++count > 5) {
                return false;
            }
        }
        return count === 5;
    }
    return checkDraft(value, true);
}

// updatedAt 是实际采样时间。允许用户回退播放，但不能用旧快照或仅访问状态清空进度。
export function mergeDraft(draft: HistoryDraft, previous?: StoredRecord): HistoryDraft | "CID_CONFLICT" | "CONFLICT" {
    if (!previous || previous.status === "deleted") {
        return draft;
    }
    if (previous.cid !== null && draft.cid !== null && draft.cid !== previous.cid) {
        return "CID_CONFLICT";
    }
    if (draft.updatedAt < previous.updatedAt || (draft.status === "visited" && previous.status === "watched")) {
        return "CONFLICT";
    }
    const merged: HistoryDraft = {
        ...draft,
        cid: draft.cid ?? previous.cid,
        title: draft.title ?? previous.title,
        partTitle: draft.partTitle ?? previous.partTitle,
    };
    // 进度按时间更新，时长独立选择，实测优先于估算。继承时长时必须一起继承来源。
    if (previous.durationSec === null || (draft.durationSec !== null && !draft.durationSource)) {
        return merged;
    }
    if (!previous.durationSource) {
        merged.durationSec = previous.durationSec;
        delete merged.durationSource;
    } else if (draft.durationSec === null && draft.positionSec !== null && draft.positionSec <= previous.durationSec) {
        merged.durationSec = previous.durationSec;
        merged.durationSource = previous.durationSource;
    }
    return merged;
}

export type Summary = {
    key: SummaryKey;
    status: HistoryRecord["status"] | "multiple" | null;
    p: number | null;
    partCount: number;
    updatedAt: number | null;
    positionSec: number | null;
    durationSec: number | null;
    durationSource?: "estimated";
    legacyPercent: number | null;
    // 聚合结果不存在可供写入的单一版本。
    versions: { p: number; revision: number }[];
};

export function summarize(key: SummaryKey, rows: StoredRecord[]): Summary {
    const parts: HistoryRecord[] = [];
    let latest = 0;
    let sorted = true;
    let lastP = 0;
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        if (row.status !== "deleted" && row.bvid === key.bvid && (key.p === undefined || key.p === row.p)) {
            if (row.p < lastP) {
                sorted = false;
            }
            lastP = row.p;
            if (row.updatedAt > latest) {
                latest = row.updatedAt;
            }
            parts.push(row);
        }
    }
    const count = parts.length;
    if (count === 0) {
        return {
            key,
            status: null,
            p: null,
            partCount: 0,
            updatedAt: null,
            positionSec: null,
            durationSec: null,
            legacyPercent: null,
            versions: [],
        };
    }
    if (count === 1) {
        const single = parts[0]!;
        return {
            key,
            status: single.status,
            p: single.p,
            partCount: 1,
            updatedAt: single.updatedAt,
            positionSec: single.positionSec,
            durationSec: single.durationSec,
            ...(single.durationSource && { durationSource: single.durationSource }),
            legacyPercent: single.status === "watched" ? (single.legacyPercent ?? null) : null,
            versions: [{ p: single.p, revision: single.revision }],
        };
    }
    if (!sorted) {
        parts.sort((a, b) => a.p - b.p);
    }
    const versions: { p: number; revision: number }[] = new Array(count);
    for (let i = 0; i < count; i++) {
        const part = parts[i]!;
        versions[i] = { p: part.p, revision: part.revision };
    }
    return {
        key,
        status: "multiple",
        p: null,
        partCount: count,
        updatedAt: latest,
        positionSec: null,
        durationSec: null,
        legacyPercent: null,
        versions,
    };
}
