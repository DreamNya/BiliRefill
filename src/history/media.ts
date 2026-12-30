import { clearKey, missingTTL } from "./cache";
import { cacheReady } from "./cache-settings";
import { showCovers } from "./covers";
import { collectVisible, restoreExpired, updateCards } from "./media-cards";
import { cachedVideo, fetchCards, type Video } from "./metadata";
import { canLoadMedia, hosts, nextBatch, pausedUntil } from "./network";

export function createMedia(
    container: HTMLElement,
    enabled: () => boolean,
    issue: () => void,
    onVideos?: (videos: Video[]) => void
) {
    const viewport = document.querySelector<HTMLElement>("#viewport")!;
    const failed = new Map<string, { until: number; missing: boolean }>();
    let applied = new WeakMap<HTMLElement, Video>();
    let cacheEpoch: string | null = null;
    let debounceTimer: number | undefined;
    let controller: AbortController | undefined;
    let loading = false;
    let rescan = false;
    let mounted = false;
    const scan = () => schedule(false);
    const observer = new IntersectionObserver(scan, { root: viewport, rootMargin: "0px", threshold: [0, 0.5] });

    // 同一轮同步扫描共用可见区域。等待缓存、网络或图片解码后必须重新测量。
    function visibility() {
        if (document.hidden || container.inert || document.querySelector("dialog[open]")) {
            return () => false;
        }
        const root = viewport.getBoundingClientRect();
        const screenHeight = innerHeight;
        const bottom = Math.min(root.bottom, screenHeight);
        const right = Math.min(root.right, innerWidth);
        const top = Math.max(root.top, 0);
        const left = Math.max(root.left, 0);
        return (cover: HTMLElement) => {
            if (!container.contains(cover)) {
                return false;
            }
            const box = cover.getBoundingClientRect();
            const height = Math.min(box.bottom, bottom) - Math.max(box.top, top);
            const width = Math.min(box.right, right) - Math.max(box.left, left);
            return height > 0 && width > 0 && height * width >= 0.5 * box.width * Math.min(box.height, screenHeight);
        };
    }

    function fail(key: string, missing = false) {
        if (failed.size >= 500) {
            failed.delete(failed.keys().next().value!);
        }
        // 缓存不可写时，仍在当前页面内抑制缺失 BV 的重复请求。
        failed.set(key, { until: Date.now() + (missing ? missingTTL : 60000), missing });
        issue();
    }

    async function load(signal: AbortSignal) {
        await cacheReady;
        if (signal.aborted) {
            return;
        }
        const epoch = localStorage.getItem(clearKey);
        if (cacheEpoch !== epoch) {
            failed.clear();
            applied = new WeakMap();
            cacheEpoch = epoch;
        }
        const { cards, pending, reused } = collectVisible(container, visibility(), applied, failed);
        if (!cards.size) {
            return;
        }
        const allowed = () =>
            !signal.aborted && enabled() && navigator.onLine && !pausedUntil() && localStorage.getItem(clearKey) === epoch;
        const ready = (key: string) => (failed.get(key)?.until ?? 0) <= Date.now();

        const coverTasks: Promise<void>[] = [];
        function display(videos: Video[], notify = true) {
            if (!videos.length) {
                return;
            }
            if (notify) {
                onVideos?.(videos);
            }
            const pictures = updateCards(cards, videos, visibility(), applied);
            for (const url of pictures.keys()) {
                if (ready(url)) {
                    failed.delete(url);
                }
            }
            if (pictures.size) {
                coverTasks.push(
                    showCovers(
                        [...pictures.keys()],
                        (url) => (signal.aborted ? [] : pictures.get(url)!.filter(visibility())),
                        (url) => allowed() && ready(url),
                        fail,
                        signal,
                        epoch
                    )
                );
            }
        }

        display(reused, false);
        async function checkCache() {
            const hits = await Promise.all([...pending].map(cachedVideo));
            const videos: Video[] = [];
            for (const item of hits) {
                if (!item) {
                    continue;
                }
                pending.delete(item.bvid);
                if (!("missing" in item)) {
                    videos.push(item);
                }
            }
            if (!signal.aborted) {
                display(videos);
            }
        }

        if (pending.size) {
            await checkCache();
        }
        function candidates() {
            if (!pending.size || !allowed()) {
                return [];
            }
            const visible = visibility();
            return [...pending].filter((id) => ready(id) && cards.get(id)!.some(visible)).slice(0, 10);
        }
        while (candidates().length) {
            const wait = await navigator.locks.request("bilirefill-cards", { signal }, async () => {
                // 其他标签页可能刚填充缓存，或者上个请求结束后重新计时。
                await checkCache();
                if (!allowed() || !(await (__FIREFOX__ ? canLoadMedia() : chrome.permissions.contains(hosts)))) {
                    return 0;
                }
                const ids = candidates();
                if (!ids.length) {
                    return 0;
                }
                const remaining = nextBatch() - Date.now();
                if (remaining > 0) {
                    return remaining;
                }
                try {
                    const { videos, missing } = await fetchCards(ids, signal, epoch);
                    if (!signal.aborted) {
                        display([...videos.values()]);
                        for (const id of ids) {
                            pending.delete(id);
                            if (!videos.has(id)) {
                                fail(id, missing.has(id));
                            }
                        }
                    }
                } catch {
                    if (!signal.aborted) {
                        ids.forEach((id) => fail(id));
                    }
                }
                return candidates().length ? Math.max(1, nextBatch() - Date.now()) : 0;
            });
            if (!wait || signal.aborted) {
                break;
            }
            await new Promise<void>((resolve) => {
                const waitTimer = window.setTimeout(resolve, Math.min(wait, 2147483647));
                signal.addEventListener(
                    "abort",
                    () => {
                        window.clearTimeout(waitTimer);
                        resolve();
                    },
                    { once: true }
                );
            });
        }
        if (!signal.aborted) {
            restoreExpired(cards, applied);
        }
        await Promise.all(coverTasks);
    }

    function stop() {
        window.clearTimeout(debounceTimer);
        debounceTimer = undefined;
        rescan = false;
        controller?.abort();
        controller = undefined;
        loading = false;
    }

    function schedule(abort = false) {
        if (!mounted || document.hidden || document.querySelector("dialog[open]")) {
            stop();
            return;
        }
        if (abort) {
            stop();
        } else if (loading) {
            // 同屏滚动和可见性回调不中断在途请求，待当前批次完成后再补充扫描新露出的卡片。
            rescan = true;
            return;
        }
        window.clearTimeout(debounceTimer);
        debounceTimer = window.setTimeout(() => {
            debounceTimer = undefined;
            if (!mounted || document.hidden || document.querySelector("dialog[open]")) {
                return;
            }
            const current = new AbortController();
            controller = current;
            loading = true;
            rescan = false;
            const { signal } = current;
            void load(signal)
                .catch(() => {
                    if (!signal.aborted) {
                        issue();
                    }
                })
                .finally(() => {
                    if (controller === current) {
                        controller = undefined;
                        loading = false;
                        if (rescan && !signal.aborted) {
                            rescan = false;
                            schedule(false);
                        }
                    }
                });
        }, 200);
    }
    function reset() {
        mounted = false;
        observer.disconnect();
        stop();
    }
    function observe() {
        reset();
        mounted = true;
        for (const cover of container.querySelectorAll(".cover")) {
            observer.observe(cover);
        }
    }

    document.addEventListener("visibilitychange", scan);
    window.addEventListener("scroll", scan, { passive: true });
    viewport.addEventListener("scroll", scan, { passive: true });
    window.addEventListener("offline", () => schedule(true));
    window.addEventListener("online", scan);
    return {
        reset,
        observe,
        schedule: () => schedule(Boolean(pausedUntil())),
        retry() {
            for (const [key, failure] of failed) {
                if (!failure.missing) {
                    failed.delete(key);
                }
            }
            observe();
        },
    };
}
