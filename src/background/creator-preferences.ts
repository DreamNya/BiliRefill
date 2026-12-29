import { createDatabase, resultOf } from "./database";
import { creatorDefaults, creatorSettings, type CreatorMessage, type Preference } from "../shared/creator-preferences";

export const creatorTransaction = createDatabase("bilirefill-creators", "preferences", "mid", (store) =>
    store.createIndex("playbackRate", "playbackRate")
);

async function persist(store: IDBObjectStore, row: Preference) {
    if (row.playbackRate === undefined && !row.aiSubtitle) {
        await resultOf(store.delete(row.mid));
        return null;
    }
    row.updatedAt = Date.now();
    await resultOf(store.put(row));
    return row;
}

export function clearDefaultRate(rate: number) {
    return creatorTransaction("readwrite", async (store) => {
        const index = store.index("playbackRate");
        // 每批处理后都会移出该索引值。在同一事务内继续读取剩余匹配项，保留实际操作时间。
        const limit = 500;
        for (;;) {
            const rows: Preference[] = await resultOf(index.getAll(rate, limit));
            await Promise.all(
                rows.map(async (row) => {
                    delete row.playbackRate;
                    return row.aiSubtitle ? resultOf(store.put(row)) : resultOf(store.delete(row.mid));
                })
            );
            if (rows.length < limit) {
                return;
            }
        }
    });
}

export async function creatorRequest(message: CreatorMessage) {
    const { mid } = message;
    if (message.type === "GET_CREATOR") {
        return creatorTransaction("readonly", async (store) => (await resultOf<Preference | undefined>(store.get(mid))) ?? null);
    }
    const settings = creatorSettings(await chrome.storage.local.get(creatorDefaults));
    const { change, name } = message;
    if (!settings.rememberCreator || ("aiSubtitle" in change && !settings.rememberAISubtitle)) {
        return null;
    }
    // 只更新用户改动的一项，避免另一标签页的修改被过期快照覆盖。
    return creatorTransaction("readwrite", async (store) => {
        const previous = await resultOf<Preference | undefined>(store.get(mid));
        const row: Preference = { ...previous, mid, name, updatedAt: 0 };
        if ("playbackRate" in change) {
            if (change.playbackRate === settings.defaultPlaybackRate) {
                delete row.playbackRate;
            } else {
                row.playbackRate = change.playbackRate;
            }
        } else if (change.aiSubtitle) {
            row.aiSubtitle = true;
        } else {
            delete row.aiSubtitle;
        }
        if (previous?.aiSubtitle === row.aiSubtitle && previous?.playbackRate === row.playbackRate) {
            return previous ?? null;
        }
        return persist(store, row);
    });
}

// 让刚提交的偏好先于下一次导航读取，默认值清理与手动修改也按到达顺序执行。
let pending: Promise<unknown> = Promise.resolve();
export function queueCreatorTask<T>(work: () => Promise<T>) {
    const next = pending.then(work);
    pending = next.catch(() => undefined);
    return next;
}
