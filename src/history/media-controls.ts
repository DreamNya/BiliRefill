import { setupCacheDialog } from "./cache-dialog";
import { createMedia } from "./media";
import type { Video } from "./metadata";
import { blockedKey, canLoadMedia, hosts, onlineKey, pausedUntil } from "./network";
import { mediaPermission } from "../firefox";

export function setupMedia(container: HTMLElement, restore: () => void, onVideos?: (videos: Video[]) => void) {
    const button = document.querySelector<HTMLButtonElement>("#online")!;
    const feedback = document.querySelector<HTMLElement>("#feedback")!;
    const status = document.querySelector<HTMLElement>("#network-status")!;
    const retry = document.querySelector<HTMLButtonElement>("#retry-media")!;
    let enabled = false;
    let retryTimer: number | undefined;

    function notice(text = "", canRetry = false) {
        window.clearTimeout(retryTimer);
        feedback.hidden = !text;
        status.textContent = text;
        retry.hidden = !canRetry;
        retry.disabled = false;
    }

    function issue() {
        const until = pausedUntil();
        if (enabled && until) {
            const delay = until - Date.now();
            notice(
                delay > 0
                    ? "B 站请求受限，请在 " + new Date(until).toLocaleString() + " 后手动重试。"
                    : "联网加载已暂停，可手动重试。",
                true
            );
            if (delay > 0) {
                retry.disabled = true;
                retryTimer = window.setTimeout(issue, Math.min(delay, 2147483647));
            }
        }
    }

    const media = createMedia(container, () => enabled, issue, onVideos);
    function revert() {
        media.reset();
        restore();
        notice();
        if (enabled && pausedUntil()) {
            issue();
        }
    }

    async function sync() {
        const granted = __FIREFOX__ ? await canLoadMedia() : await chrome.permissions.contains(hosts).catch(() => false);
        button.disabled = false;
        button.textContent = granted ? "关闭联网加载" : "允许联网加载资料和封面";
        button.setAttribute("aria-pressed", String(granted));
        if (__FIREFOX__ && !granted && localStorage.getItem(onlineKey) === "1") {
            // 用户在 about:addons 撤销授权后，WebDAV 重新获得共享权限也不能重开资料加载。
            localStorage.removeItem(onlineKey);
        }
        if (granted === enabled) {
            return;
        }
        enabled = granted;
        if (granted) {
            notice();
            if (pausedUntil()) {
                issue();
            }
            media.observe();
        } else {
            revert();
            if (__FIREFOX__) {
                notice("已关闭联网加载。已缓存的资料和封面在有效期内仍可离线查看。如需删除，请在「缓存管理」中清除缓存。");
            }
        }
    }
    button.onclick = async () => {
        button.disabled = true;
        try {
            if (enabled) {
                media.reset();
                if (__FIREFOX__) {
                    localStorage.removeItem(onlineKey);
                }
                await chrome.permissions.remove(hosts);
            } else if (!(await chrome.permissions.request(__FIREFOX__ ? mediaPermission(hosts) : hosts))) {
                notice("未获得联网权限，仍可浏览本地记录。");
            } else if (__FIREFOX__) {
                localStorage.setItem(onlineKey, "1");
            }
        } catch {
            notice("无法更改联网权限，请检查扩展设置。");
        } finally {
            await sync();
        }
    };
    function listen() {
        chrome.permissions.onRemoved.addListener(sync);
        chrome.permissions.onAdded.addListener(sync);
        void sync();
    }
    listen();
    window.addEventListener("pageshow", (event) => {
        if (event.persisted) {
            listen();
            if (enabled && pausedUntil()) {
                issue();
            }
        }
    });

    retry.onclick = () => {
        if (pausedUntil() > Date.now()) {
            issue();
            return;
        }
        localStorage.removeItem(blockedKey);
        notice();
        media.retry();
    };
    setupCacheDialog(media.schedule, revert);
    window.addEventListener("storage", (event) => {
        if (__FIREFOX__ && event.key === onlineKey) {
            void sync();
        }
        if (event.key === blockedKey) {
            if (pausedUntil()) {
                issue();
                media.schedule();
            } else if (enabled) {
                notice();
                media.schedule();
            }
        }
    });
    window.addEventListener("pagehide", () => {
        window.clearTimeout(retryTimer);
        if (chrome.runtime?.id) {
            chrome.permissions.onRemoved.removeListener(sync);
            chrome.permissions.onAdded.removeListener(sync);
        }
    });
    return media;
}
