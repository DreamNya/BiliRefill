import type { HistoryClient } from "../content/history-client";
import { keyId } from "../shared/identity";
import { batchLimit, changeKey, isBulkChange, isChange } from "../shared/protocol";
import type { Version, View } from "./protocol";

const refresh = document.querySelector<HTMLButtonElement>("#refresh")!;
const label = refresh.querySelector("span")!;

export function suggestRefresh(text = "有新的观看记录，点击刷新") {
    refresh.classList.add("pending");
    if (label.textContent !== text) {
        label.textContent = text;
    }
}

export function watchHistory(
    client: HistoryClient,
    send: (keys: Version[]) => void,
    view: () => View | undefined,
    signal: AbortSignal
) {
    const pending = new Map<string, Version>();
    let waiting = true;
    let timer: number | undefined;
    let lastEvent: string | undefined;
    refresh.classList.remove("pending");
    label.textContent = "刷新历史";

    function schedule() {
        if (signal.aborted || waiting || document.hidden || !pending.size || timer !== undefined) {
            return;
        }
        timer = window.setTimeout(() => {
            timer = undefined;
            if (document.hidden) {
                return;
            }
            waiting = true;
            send([...pending.values()]);
            pending.clear();
        }, 60);
    }

    function verify({ bvid, p, revision }: Version) {
        const id = keyId({ bvid, p });
        if ((pending.get(id)?.revision ?? -1) >= revision) {
            return;
        }
        if (pending.size >= batchLimit && !pending.has(id)) {
            suggestRefresh("观看历史有变更，点击刷新");
            return;
        }
        pending.set(id, { bvid, p, revision });
        schedule();
    }

    const unsubscribe = client.subscribe(null, (change, batch) => {
        if (batch || change.operation === "import") {
            if (lastEvent === change.eventId) {
                return;
            }
            lastEvent = change.eventId;
            // 导入通知可能连续覆盖大量记录，不逐项回读。
            suggestRefresh("已导入观看记录，点击刷新");
        } else {
            lastEvent = change.eventId;
            verify(change);
        }
    });

    // storage 只保留最后一条通知。恢复时检查是否漏收，并复核当前屏，无需重读整库。
    async function checkpoint(initial: boolean) {
        const previous = lastEvent;
        try {
            const value: unknown = (await chrome.storage.local.get(changeKey))[changeKey];
            if (signal.aborted || lastEvent !== previous) {
                return;
            }
            const event = Array.isArray(value) ? value[0] : value;
            const id = isChange(event) || isBulkChange(event) ? event.eventId : undefined;
            if (!initial && id !== lastEvent) {
                suggestRefresh("观看历史有变更，点击刷新");
            }
            lastEvent = id;
        } catch {
            if (!signal.aborted) {
                suggestRefresh("同步中断，点击刷新");
            }
        }
    }
    void checkpoint(true);
    document.addEventListener(
        "visibilitychange",
        () => {
            if (document.hidden) {
                return;
            }
            void checkpoint(false);
            for (const group of view()?.groups ?? []) {
                for (const { record } of group.items) {
                    verify(record);
                }
            }
            schedule();
        },
        { signal }
    );
    signal.addEventListener(
        "abort",
        () => {
            unsubscribe();
            window.clearTimeout(timer);
            pending.clear();
        },
        { once: true }
    );
    return {
        verify,
        complete() {
            waiting = false;
            schedule();
        },
    };
}
