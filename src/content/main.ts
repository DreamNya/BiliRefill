import { CreatorPreferences } from "./creator-preferences";
import { startCards } from "./cards";
import { watchCoverSettings } from "./cover-settings";
import { HistoryClient, ping } from "./history-client";
import { startNavigation } from "./navigation";
import { startTooltips } from "./popover";

declare const __DEV__: boolean;

const page = new AbortController();
const client = new HistoryClient(() => {
    if (!page.signal.aborted) {
        console.warn("[BiliRefill] 扩展已重新加载，请刷新页面");
        page.abort();
    }
});
document.addEventListener("visibilitychange", () => client.checkContext(), { signal: page.signal });

if (__DEV__) {
    void ping().then((reply) => {
        if (!client.checkContext()) {
            return;
        }
        if (reply.ok) {
            console.info("[BiliRefill] 后台通信正常");
        } else {
            console.error(`[BiliRefill] 后台通信失败 (${reply.error.code}) ${reply.error.message}`);
        }
    });
}

void watchCoverSettings(document.documentElement, page.signal).catch(() => {
    if (client.checkContext()) {
        console.warn("[BiliRefill] 无法读取封面设置，沿用默认显示");
    }
});
startTooltips(page.signal);
startCards(client, page.signal);
if (location.hostname === "www.bilibili.com" && location.pathname.startsWith("/video/")) {
    startNavigation(client, page.signal, new CreatorPreferences(page.signal));
}
window.addEventListener(
    "pagehide",
    (event) => {
        if (!event.persisted) {
            page.abort();
            client.flushOnExit();
        }
    },
    { signal: page.signal }
);
