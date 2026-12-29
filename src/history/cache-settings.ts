import { isObject, positive } from "../shared/identity";

export const day = 86400000;
export const MiB = 1024 * 1024;
export const metadataLimit = 10 * MiB;
export const defaults = { metadataDays: 7, coverDays: 30, coverMiB: 10 };
export const maximum = { metadataDays: 30, coverDays: 365, coverMiB: 100 };
export type CacheSettings = typeof defaults;
const key = "bilirefill:history-cache";

export function parseSettings(value: unknown): CacheSettings {
    const data = isObject(value) ? value : {};
    function read(field: keyof CacheSettings) {
        const v = data[field];
        return positive(v) && v <= maximum[field] ? v : defaults[field];
    }
    return { metadataDays: read("metadataDays"), coverDays: read("coverDays"), coverMiB: read("coverMiB") };
}

export let settings = { ...defaults };
export let cacheReady = Promise.resolve();

export function watchCacheSettings(changed: () => void) {
    function apply(value: unknown) {
        const next = parseSettings(value);
        const previous = settings;
        if (
            next.metadataDays === previous.metadataDays &&
            next.coverDays === previous.coverDays &&
            next.coverMiB === previous.coverMiB
        ) {
            return;
        }
        settings = next;
        changed();
    }

    let updated = false;
    function onChange(changes: Record<string, chrome.storage.StorageChange>) {
        if (changes[key]) {
            updated = true;
            apply(changes[key].newValue);
        }
    }
    function listen() {
        updated = false;
        chrome.storage.local.onChanged.addListener(onChange);
        cacheReady = chrome.storage.local
            .get(key)
            .then((data) => {
                if (!updated) {
                    apply(data[key]);
                }
            })
            .catch(() => undefined);
    }
    listen();
    window.addEventListener("pageshow", (event) => {
        if (event.persisted) {
            listen();
        }
    });
    window.addEventListener("pagehide", () => {
        if (chrome.runtime?.id) {
            chrome.storage.local.onChanged.removeListener(onChange);
        }
    });
    return async (next: CacheSettings) => {
        const values = parseSettings(next);
        await chrome.storage.local.set({ [key]: values });
        apply(values);
    };
}
