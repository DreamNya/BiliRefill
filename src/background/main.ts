import { creatorSettings, isCreatorMessage } from "../shared/creator-preferences";
import { creatorRequest, clearDefaultRate, queueCreatorTask } from "./creator-preferences";
import { runBackup } from "../backup/runner";
import { alarmName } from "../backup/state";
import { isObject } from "../shared/identity";
import { devPing, HistoryError, isHistoryMessage, type HistoryMessage, type Reply } from "../shared/protocol";
import { notifyChange } from "./changes";
import { getPart, getSummaries, listParts, writePart } from "./repository";

declare const __DEV__: boolean;

async function dispatch(message: HistoryMessage) {
    switch (message.type) {
        case "GET_PART":
            return getPart(message);
        case "GET_SUMMARIES":
            return getSummaries(message.keys);
        case "LIST_PARTS":
            return listParts(message.bvid);
        case "SAVE_PART":
        case "DELETE_PART": {
            const { data, duplicate } = await writePart(message);
            if (!duplicate) {
                await notifyChange(message, data);
            }
            return data;
        }
    }
}

async function handle(message: unknown): Promise<Reply<unknown>> {
    if (__DEV__ && isObject(message) && message.type === devPing.type) {
        return { ok: true, data: "PONG" };
    }
    if (isCreatorMessage(message)) {
        try {
            return { ok: true, data: await queueCreatorTask(() => creatorRequest(message)) };
        } catch (error) {
            console.error("[BiliRefill] UP 主偏好读写失败", error);
            return { ok: false, error: { code: "STORAGE_UNAVAILABLE", message: "暂时无法访问 UP 主偏好" } };
        }
    }
    if (!isHistoryMessage(message)) {
        return { ok: false, error: { code: "INVALID_REQUEST", message: "无效的历史请求" } };
    }
    try {
        return { ok: true, data: await dispatch(message) };
    } catch (error) {
        if (error instanceof HistoryError) {
            return { ok: false, error: { code: error.code, message: error.message } };
        }
        console.error("[BiliRefill] 数据库操作失败", error);
        return { ok: false, error: { code: "STORAGE_UNAVAILABLE", message: "暂时无法访问历史数据库" } };
    }
}

chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.defaultPlaybackRate) {
        const rate = creatorSettings({ defaultPlaybackRate: changes.defaultPlaybackRate.newValue }).defaultPlaybackRate;
        void queueCreatorTask(() => clearDefaultRate(rate)).catch((error) =>
            console.error("[BiliRefill] 清理默认倍速失败", error)
        );
    }
});

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) {
        return false;
    }
    if (isObject(message) && message.type === "WEBDAV_BACKUP") {
        const config = message.configuration;
        if (typeof config !== "string" || !config) {
            return false;
        }
        if (sender.url !== chrome.runtime.getURL("webdav.html") && sender.url !== chrome.runtime.getURL("transfer.html")) {
            return false;
        }

        void runBackup(message.automatic === true ? undefined : config).then(
            (message) => sendResponse({ ok: true, message }),
            (e) => sendResponse({ ok: false, message: e instanceof Error ? e.message : "备份失败" })
        );
        return true;
    }
    void handle(message).then(sendResponse);
    return true;
});
const wakeCheckKey = "bilirefill:webdavWakeCheckedAt";
const wakeCheckInterval = 60 * 60 * 1000;
let woke = false;

function checkOnWake(force = true) {
    const run = () => {
        woke = true;
        void chrome.storage?.session?.set({ [wakeCheckKey]: Date.now() }).catch(() => undefined);
        void runBackup().catch(() => undefined); // 备份错误已经写入设置，下次唤醒重试。
    };
    if (force) {
        run();
        return;
    }
    if (!chrome.storage?.session) {
        return;
    }
    void chrome.storage.session
        .get(wakeCheckKey)
        .then((items) => {
            if (woke) {
                return;
            }
            const last: unknown = items[wakeCheckKey];
            if (typeof last !== "number" || Date.now() - last >= wakeCheckInterval || Date.now() < last) {
                run();
            }
        })
        .catch(() => {
            if (!woke) {
                run();
            }
        });
}
chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === alarmName) {
        checkOnWake(true);
    }
});
chrome.runtime.onInstalled.addListener(() => checkOnWake(true));
chrome.runtime.onStartup.addListener(() => checkOnWake(true));
checkOnWake(false);
