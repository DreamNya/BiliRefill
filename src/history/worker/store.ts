import { resultOf, transaction } from "../../background/database";
import { decode, scanHistory } from "../../background/repository";
import type { HistoryRecord } from "../../shared/history";
import type { Version } from "../protocol";

// 通知仅用于定位，版本和删除状态都以同一只读事务里的实际记录为准。
export function readChanges(keys: Version[]) {
    return transaction("readonly", async (store) => {
        const rows = await Promise.all(keys.map(({ bvid, p }) => resultOf(store.get([bvid, p]))));
        return rows.map((value, index) => {
            const { record } = decode(value);
            if (record.revision < keys[index]!.revision) {
                throw new Error("变更版本与本地记录不一致");
            }
            return record;
        });
    });
}

export function readSnapshot(progress: (read: number) => void) {
    return transaction("readonly", async (store) => {
        const records: HistoryRecord[] = [];
        const { broken } = await scanHistory(store, (record) => records.push(record), progress);
        return { records, broken };
    });
}
