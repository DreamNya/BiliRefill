import { creatorDefaults, creatorSettings, type CreatorSettings } from "../shared/creator-preferences";

export async function watchCreatorSettings(signal: AbortSignal, update: (settings: CreatorSettings) => void) {
    let loaded = false;
    let values: Record<string, unknown> = {};
    function changed(changes: Record<string, chrome.storage.StorageChange>, area: string) {
        if (area !== "local") {
            return;
        }
        let dirty = false;
        for (const key of Object.keys(creatorDefaults)) {
            if (changes[key]) {
                values[key] = changes[key].newValue;
                dirty = true;
            }
        }
        if (loaded && dirty) {
            update(creatorSettings(values));
        }
    }
    chrome.storage.onChanged.addListener(changed);
    signal.addEventListener(
        "abort",
        () => {
            if (chrome.runtime?.id) {
                chrome.storage.onChanged.removeListener(changed);
            }
        },
        { once: true }
    );
    let initial: Record<string, unknown> | undefined;
    try {
        initial = await chrome.storage.local.get(creatorDefaults);
    } finally {
        // 首读失败也要继续响应变更。首读期间收到的通知优先，缺失项由 creatorSettings 补默认值。
        loaded = true;
        if (!signal.aborted && (initial || Object.keys(values).length)) {
            values = { ...initial, ...values };
            update(creatorSettings(values));
        }
    }
}
