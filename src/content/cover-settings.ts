import { parseBadgeTheme, progressKey, themeKey, type BadgeTheme } from "../shared/extension-settings";
import { startBadgeHover } from "./popover";

export function setProgress(enabled: boolean) {
    return chrome.storage.local.set({ [progressKey]: enabled });
}

export function setBadgeTheme(theme: BadgeTheme) {
    return chrome.storage.local.set({ [themeKey]: theme });
}

export async function watchCoverSettings(
    root: HTMLElement,
    signal: AbortSignal,
    update?: (enabled: boolean, theme: BadgeTheme) => void
) {
    const closeBadge = startBadgeHover(root, signal);
    // 初次读取期间，两项偏好可能分别收到更新，按键保留较新的值。
    let settings: Record<string, unknown> = {};
    function apply() {
        const enabled = settings[progressKey] !== false;
        const theme = parseBadgeTheme(settings[themeKey]);
        const cup = theme !== "classic";
        if (root.classList.contains("bilirefill-cup-theme") !== cup) {
            closeBadge();
        }
        root.classList.toggle("bilirefill-hide-progress", !enabled);
        root.classList.toggle("bilirefill-cup-theme", cup);
        root.classList.toggle("bilirefill-strawberry", theme === "strawberry");
        root.classList.toggle("bilirefill-sky-soda", theme === "sky-soda");
        update?.(enabled, theme);
    }
    function onChange(changes: Record<string, chrome.storage.StorageChange>, area: string) {
        if (area !== "local" || (!changes[progressKey] && !changes[themeKey])) {
            return;
        }
        for (const key of [progressKey, themeKey]) {
            if (changes[key]) {
                settings[key] = changes[key].newValue;
            }
        }
        if (progressKey in settings && themeKey in settings) {
            apply();
        }
    }
    chrome.storage.onChanged.addListener(onChange);
    signal.addEventListener(
        "abort",
        () => {
            if (chrome.runtime?.id) {
                chrome.storage.onChanged.removeListener(onChange);
            }
        },
        { once: true }
    );
    const defaults = { [progressKey]: true, [themeKey]: "classic" };
    let initial: Record<string, unknown> | undefined;
    try {
        initial = await chrome.storage.local.get(defaults);
    } finally {
        // 首读失败也补齐两项默认值，让之后单独切换进度条或主题的通知仍能生效。
        if (!signal.aborted) {
            const hasUpdate = progressKey in settings || themeKey in settings;
            settings = { ...(initial ?? defaults), ...settings };
            if (initial || hasUpdate) {
                apply();
            }
        }
    }
}
