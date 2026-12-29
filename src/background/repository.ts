import {
    isDeleted,
    isStoredRecord,
    mergeDraft,
    summarize,
    type HistoryRecord,
    type StoredRecord,
    type Summary,
} from "../shared/history";
import { isObject, type PartKey, type SummaryKey } from "../shared/identity";
import { HistoryError, type PartData, type WriteMessage, type WriteData } from "../shared/protocol";
import { resultOf, transaction } from "./database";

// 每个键仅在当前版本旁保存最后一次操作 ID。更早的重试由版本检查拒绝。
export function decode(value: unknown) {
    if (isObject(value)) {
        const { operationId, ...record } = value;
        if ((operationId === undefined || typeof operationId === "string") && isStoredRecord(record)) {
            return { record, operationId };
        }
    }
    throw new HistoryError("INVALID_RECORD", "历史记录损坏，已停止读写该条记录");
}

// 历史页和导入核对共用有效记录口径。只统计时不保留整库数据。
export async function scanHistory(
    store: IDBObjectStore,
    visit?: (record: HistoryRecord) => void,
    progress?: (valid: number) => void
) {
    // 数据库行数只用于分页。最后一批校验完成前无法确定有效分 P 总数。
    const stored = await resultOf(store.count());
    let valid = 0;
    let broken = 0;
    let scanned = 0;
    let range: IDBKeyRange | undefined;
    progress?.(0);
    while (scanned < stored) {
        const previous = valid;
        const rows: unknown[] = await resultOf(store.getAll(range, 1000));
        if (!rows.length) {
            throw new Error("历史记录读取不完整");
        }
        for (const value of rows) {
            let record: StoredRecord;
            try {
                record = decode(value).record;
            } catch (error) {
                if (!(error instanceof HistoryError && error.code === "INVALID_RECORD")) {
                    throw error;
                }
                if (!isDeleted(value)) {
                    broken++;
                }
                continue;
            }
            if (record.status !== "deleted") {
                valid++;
                visit?.(record);
            }
        }
        scanned += rows.length;
        if (valid !== previous) {
            progress?.(valid);
        }
        if (scanned < stored) {
            // 批尾可能是损坏记录。按对象仓库的内联主键继续，不依赖记录通过业务校验。
            const last = rows[rows.length - 1] as { bvid: IDBValidKey; p: IDBValidKey };
            range = IDBKeyRange.lowerBound([last.bvid, last.p], true);
        }
    }
    return { valid, broken };
}

async function read(store: IDBObjectStore, { bvid, p }: PartKey) {
    const value: unknown = await resultOf(store.get([bvid, p]));
    return value === undefined ? null : decode(value);
}

export function getPart(key: PartKey): Promise<PartData> {
    return transaction("readonly", async (store) => {
        const row = (await read(store, key))?.record;
        return { record: row && row.status !== "deleted" ? row : null, revision: row?.revision ?? 0 };
    });
}

// 复合主键范围只读取一个 BV，IndexedDB 按数字 P 升序返回。
async function readParts(store: IDBObjectStore, bvid: string) {
    const range = IDBKeyRange.bound([bvid, 1], [bvid, Number.MAX_SAFE_INTEGER]);
    const rows = await resultOf(store.getAll(range));
    const parts: HistoryRecord[] = [];
    for (let i = 0; i < rows.length; i++) {
        const record = decode(rows[i]).record;
        if (record.status !== "deleted") {
            parts.push(record);
        }
    }
    return parts;
}

export function listParts(bvid: string) {
    return transaction("readonly", (store) => readParts(store, bvid));
}

// 未观看也会返回空摘要。仅略过损坏键，让客户端区分查询失败和没有观看记录。
export function getSummaries(keys: SummaryKey[]): Promise<Summary[]> {
    return transaction("readonly", async (store) => {
        const groups = new Map<string, Promise<HistoryRecord[]>>();
        for (const { bvid, p } of keys) {
            if (p === undefined && !groups.has(bvid)) {
                groups.set(bvid, readParts(store, bvid));
            }
        }
        const summaries = await Promise.all(
            keys.map(async (key) => {
                try {
                    const group = groups.get(key.bvid);
                    if (group) {
                        return summarize(key, await group);
                    }
                    const item = await read(store, { bvid: key.bvid, p: key.p! });
                    return summarize(key, item ? [item.record] : []);
                } catch (error) {
                    if (error instanceof HistoryError && error.code === "INVALID_RECORD") {
                        return undefined;
                    }
                    throw error;
                }
            })
        );
        return summaries.filter((item) => item !== undefined);
    });
}

function conflict(message: string): never {
    throw new HistoryError("CONFLICT", message);
}

function nextRecord(message: WriteMessage, previous: StoredRecord | undefined, revision: number): StoredRecord {
    if (message.type === "DELETE_PART") {
        return { bvid: message.bvid, p: message.p, status: "deleted", updatedAt: Date.now(), revision };
    }
    const draft = mergeDraft(message.record, previous);
    if (draft === "CID_CONFLICT") {
        throw new HistoryError("CID_CONFLICT", "同一分 P 的 cid 已改变，已保留旧记录");
    }
    if (draft === "CONFLICT") {
        conflict("不能用更早的快照或仅访问状态覆盖观看进度");
    }
    return { ...draft, revision };
}

export function writePart(message: WriteMessage) {
    const key = message.type === "SAVE_PART" ? message.record : message;
    const { operationId, expectedRevision } = message;
    return transaction("readwrite", async (store) => {
        const current = await read(store, key);
        const previous = current?.record;
        const revision = previous?.revision ?? 0;
        let row: StoredRecord;
        const duplicate = current?.operationId === operationId;
        if (duplicate && previous) {
            const matches =
                message.type === "DELETE_PART"
                    ? previous.status === "deleted"
                    : previous.status !== "deleted" &&
                      Object.entries(message.record).every(
                          ([field, value]) => value === null || Reflect.get(previous, field) === value
                      );
            if (!matches || revision !== expectedRevision + 1) {
                conflict("操作 ID 已被其他写入使用");
            }
            row = previous;
        } else {
            if (
                expectedRevision !== revision ||
                revision === Number.MAX_SAFE_INTEGER ||
                (message.previousOperationId !== undefined && message.previousOperationId !== current?.operationId)
            ) {
                conflict("历史版本已改变，请重新读取");
            }
            row = nextRecord(message, previous, revision + 1);
            await resultOf(store.put({ ...row, operationId }));
        }
        const data: WriteData = row.status === "deleted" ? { revision: row.revision } : { record: row, revision: row.revision };
        return { data, duplicate };
    });
}
