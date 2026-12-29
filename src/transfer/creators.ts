import { creatorTransaction } from "../background/creator-preferences";
import { resultOf } from "../background/database";
import { isPreference, creatorSettings, type Preference } from "../shared/creator-preferences";
import { samePreference, type Issue } from "./format";

export async function defaultRate() {
    return creatorSettings(await chrome.storage.local.get("defaultPlaybackRate")).defaultPlaybackRate;
}

export type CreatorWrite = { next: Preference; expected?: Preference };
function conflict(raw: Preference, reason: string, current?: Preference): Issue {
    return { kind: "conflict", key: "UP " + raw.mid, reason, raw, current };
}

export async function inspectCreator(
    store: IDBObjectStore,
    row: Preference,
    rate: number
): Promise<CreatorWrite | Issue | "skip"> {
    const next = { ...row };
    if (next.playbackRate === rate) {
        delete next.playbackRate;
    }
    // 与本机基准相同的记录没有可导入的偏好，也不能据此删除本机设置。
    if (!next.aiSubtitle && next.playbackRate === undefined) {
        return "skip";
    }
    const current: unknown = await resultOf(store.get(row.mid));
    if (current === undefined) {
        return { next };
    }
    if (!isPreference(current)) {
        return conflict(row, "本机 UP 主偏好损坏，未覆盖");
    }
    if (samePreference(current, next) || current.updatedAt > next.updatedAt) {
        return "skip";
    }
    if (current.updatedAt === next.updatedAt) {
        return conflict(row, "时间相同但 UP 主偏好不同，未覆盖", current);
    }
    return { next, expected: current };
}

export async function checkDefaultRate(rate: number) {
    if (rate !== (await defaultRate())) {
        throw new Error("默认倍速已更改，请重新预检。");
    }
}

export async function commitCreators(batch: CreatorWrite[]) {
    return creatorTransaction("readwrite", async (store) => {
        const saved: Preference[] = [];
        const issues: Issue[] = [];
        const rows = await Promise.all(batch.map(({ next }) => resultOf<unknown>(store.get(next.mid))));
        for (const [i, { next, expected }] of batch.entries()) {
            const current = rows[i];
            if (
                current === undefined
                    ? expected !== undefined
                    : !expected || !isPreference(current) || !samePreference(current, expected)
            ) {
                issues.push(conflict(next, "预检后本机 UP 主偏好已改变，请重新预检"));
                continue;
            }
            saved.push(next);
        }
        await Promise.all(saved.map(async (row) => resultOf(store.put(row))));
        return { saved, issues };
    });
}
