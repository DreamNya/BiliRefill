import { clearCache, clearKey, clearResultKey, usage, type CacheUsage } from "./cache";
import { cacheReady, defaults, metadataLimit, MiB, settings, watchCacheSettings, type CacheSettings } from "./cache-settings";

const empty = { bytes: 0, count: 0 };

export function formatCacheSize(bytes: number) {
    const kib = Math.ceil(bytes / 1024);
    return kib < 1024 ? kib + " KiB" : (bytes / MiB).toFixed(1) + " MiB";
}

export function setupCacheDialog(schedule: () => void, revert: () => void) {
    const dialog = document.querySelector<HTMLDialogElement>("#cache-dialog")!;
    const form = dialog.querySelector<HTMLFormElement>("#cache-settings")!;
    const fields = form.querySelector("fieldset")!;
    const metadataDays = form.querySelector<HTMLInputElement>("#metadata-days")!;
    const coverDays = form.querySelector<HTMLInputElement>("#cover-days")!;
    const coverMiB = form.querySelector<HTMLInputElement>("#cover-limit")!;
    const reset = form.querySelector<HTMLButtonElement>("#cache-defaults")!;
    const save = form.querySelector<HTMLButtonElement>("#cache-save")!;
    const clear = form.querySelector<HTMLButtonElement>("#clear-media")!;
    const status = dialog.querySelector<HTMLElement>("#cache-status")!;
    let busy = false;

    function fill(values: CacheSettings) {
        metadataDays.valueAsNumber = values.metadataDays;
        coverDays.valueAsNumber = values.coverDays;
        coverMiB.valueAsNumber = values.coverMiB;
    }
    function showUsage(metadata: CacheUsage, covers: CacheUsage) {
        function show(id: "metadata" | "cover", { bytes, count }: CacheUsage, limit: number) {
            const progress = dialog.querySelector<HTMLProgressElement>("#" + id + "-usage")!;
            progress.max = limit;
            progress.value = bytes;
            dialog.querySelector<HTMLElement>("#" + id + "-count")!.textContent =
                count.toLocaleString("zh-CN") + (id === "metadata" ? " 条" : " 张");
            dialog.querySelector<HTMLElement>("#" + id + "-size")!.textContent =
                "约 " + formatCacheSize(bytes) + " / " + limit / MiB + " MiB";
        }
        show("metadata", metadata, metadataLimit);
        show("cover", covers, settings.coverMiB * MiB);
    }
    function pending(value: boolean) {
        busy = value;
        fields.disabled = reset.disabled = save.disabled = clear.disabled = value;
    }
    async function refresh(done = "", failure = "", onCount = "") {
        pending(true);
        const previous = settings;
        status.textContent = "正在统计缓存…";
        try {
            const { metadata, covers } = await usage();
            showUsage(metadata, covers);
            status.textContent = failure + (done || onCount);
        } catch {
            for (const bar of dialog.querySelectorAll<HTMLProgressElement>("#usage progress")) {
                if (!bar.hasAttribute("value")) {
                    bar.max = 1;
                    bar.value = 0;
                }
            }
            const head = (failure + done).replace(/。$/, "，");
            status.textContent = head + "暂时无法统计缓存占用。";
        } finally {
            pending(false);
        }
        if (previous !== settings && dialog.open) {
            fill(settings);
            await refresh("已同步其他页面的设置。", failure);
        }
    }
    const store = watchCacheSettings(() => {
        schedule();
        if (dialog.open && !busy) {
            fill(settings);
            void refresh("已同步其他页面的设置。");
        }
    });
    document.querySelector<HTMLButtonElement>("#manage")!.onclick = async () => {
        dialog.showModal();
        schedule();
        if (!busy) {
            pending(true);
            await cacheReady;
            fill(settings);
            await refresh();
        }
    };
    dialog.addEventListener("close", schedule);
    reset.onclick = () => {
        fill(defaults);
        status.textContent = "已填入默认值，保存后生效。";
    };
    form.oninput = () => {
        status.textContent = "";
    };
    form.onsubmit = async (event) => {
        event.preventDefault();
        if (busy || !form.reportValidity()) {
            return;
        }
        const previous = settings;
        pending(true);
        try {
            await store({
                metadataDays: metadataDays.valueAsNumber,
                coverDays: coverDays.valueAsNumber,
                coverMiB: coverMiB.valueAsNumber,
            });
        } catch {
            status.textContent = "保存失败，请稍后重试。";
            pending(false);
            if (previous !== settings && dialog.open) {
                fill(settings);
                await refresh("已同步其他页面的设置。", "本次保存失败，");
            }
            return;
        }
        await refresh("缓存设置已保存。");
    };
    clear.onclick = async () => {
        const previous = settings;
        let failed = false;
        pending(true);
        revert();
        try {
            await clearCache();
            showUsage(empty, empty);
            status.textContent = "缓存已清除，观看历史已保留。";
        } catch {
            failed = true;
            status.textContent = "清除缓存失败，请稍后重试。";
        } finally {
            pending(false);
        }
        if (previous !== settings && dialog.open) {
            fill(settings);
            await refresh("已同步其他页面的设置。", failed ? "清除缓存失败，" : "");
        } else if (failed && dialog.open) {
            await refresh("", "清除缓存失败，", "请稍后重试。");
        }
    };
    window.addEventListener("storage", (event) => {
        if (event.key === clearKey) {
            revert();
        } else if (event.key === clearResultKey) {
            if (event.newValue?.endsWith(":ok")) {
                showUsage(empty, empty);
                if (dialog.open && !busy) {
                    status.textContent = "其他页面已清除缓存。";
                }
            } else if (dialog.open && !busy) {
                void refresh("", "其他页面清除缓存失败，", "已刷新当前占用。");
            }
        }
    });
    const cleanup = requestIdleCallback(() => void usage().catch(() => undefined));
    window.addEventListener("pagehide", () => cancelIdleCallback(cleanup));
}
