import "../content/color-scheme";
import { watchCoverSettings } from "../content/cover-settings";
import { HistoryClient } from "../content/history-client";
import { startTooltips } from "../content/popover";
import { bindFilters, form, readFilters } from "./filters";
import { createDurationBackfill } from "./duration";
import { createTimeline, renderParts, updateProgress } from "./timeline";
import { suggestRefresh, watchHistory } from "./sync";
import { setupDeletion } from "./deletion";
import { bindScroll, hideTimeline, measure, resetScroll, setHint, setRange, timeline } from "./scroll";
import { setupMedia } from "./media-controls";
import type { Changes, Reply, Request, Stats, View } from "./protocol";

const state = document.querySelector<HTMLElement>(".state")!;
const message = document.querySelector<HTMLElement>("#message")!;
const progress = document.querySelector("progress")!;
const retry = document.querySelector<HTMLButtonElement>("#retry")!;
const refresh = document.querySelector<HTMLButtonElement>("#refresh")!;
const stats = document.querySelector<HTMLElement>("#stats")!;
const warning = document.querySelector<HTMLElement>("#warning")!;
const summary = document.querySelector<HTMLElement>("#matches")!;
const dialog = document.querySelector<HTMLDialogElement>("#part-dialog")!;
const parts = document.querySelector<HTMLElement>("#parts")!;
const number = new Intl.NumberFormat("zh-CN");
let worker: Worker | undefined;
let settings: AbortController | undefined;
let queryTimer: number | undefined;
let loadingTimer: number | undefined;
let requestId = 0;
let currentView: View | undefined;
let lines = 2;
let prepared: { view: View; fragment: DocumentFragment } | undefined;
let idle: number | undefined;
let preparing = false;
let resizeTimer: number | undefined;
let ready = false;
let byPart = false;
let sync: ReturnType<typeof watchHistory> | undefined;
const client = new HistoryClient(() => suggestRefresh("扩展已更新，请重新打开历史页"));
const backfill = createDurationBackfill(
    client,
    () => currentView,
    (key) => sync?.verify(key)
);
const media = setupMedia(
    timeline,
    () => {
        if (currentView && !timeline.inert) {
            timeline.replaceChildren(createTimeline(currentView, expand, deletion.open));
        }
    },
    backfill.apply
);
const deletion = setupDeletion(client, (key) => sync?.verify(key), media.schedule);

function send(request: Request) {
    worker?.postMessage(request);
}

function showMessage(text: string) {
    message.textContent = text;
    state.hidden = !text;
}

function discardPreparation() {
    if (idle !== undefined) {
        cancelIdleCallback(idle);
        idle = undefined;
    }
    prepared = undefined;
    preparing = false;
}

function invalidate() {
    media.reset();
    requestId++;
    window.clearTimeout(queryTimer);
    window.clearTimeout(resizeTimer);
    discardPreparation();
    resetScroll();
    currentView = undefined;
    dialog.close();
    timeline.inert = true;
}

function query(delay = 0) {
    if (!ready) {
        return;
    }
    invalidate();
    queryTimer = window.setTimeout(() => {
        const filters = readFilters();
        if (!filters) {
            hideTimeline();
            showMessage("");
            return;
        }
        byPart = filters.byPart;
        const layout = measure();
        lines = layout.lines;
        send({ type: "QUERY", requestId, filters, layout });
    }, delay);
}

function move(row: number) {
    media.reset();
    const next = prepared;
    discardPreparation();
    requestId++;
    if (next?.view.row === row) {
        showResult(next.view, next.fragment);
    } else {
        timeline.inert = true;
        send({ type: "WINDOW", requestId, row });
    }
}

function expand(bvid: string) {
    dialog.dataset.bvid = bvid;
    send({ type: "GET_PARTS", requestId, bvid });
}

function showResult(view: View, fragment?: DocumentFragment) {
    if (!view.matched) {
        hideTimeline();
        showMessage("没有找到符合条件的观看记录");
        return;
    }
    if (!currentView) {
        setRange(view);
    }
    currentView = view;
    timeline.inert = false;
    const unit = byPart ? "条分 P 记录" : "个视频";
    const range = view.rows <= lines ? "" : `第 ${number.format(view.start + 1)}–${number.format(view.end)} 项，`;
    summary.textContent = `${range}共 ${number.format(view.matched)} ${unit}`;
    setHint(view);
    showMessage("");
    timeline.replaceChildren(fragment ?? createTimeline(view, expand, deletion.open));
    media.observe();
    prepareNext();
}

function prepareNext() {
    if (!currentView || document.hidden || timeline.inert || prepared || preparing) {
        return;
    }
    const nextRow = currentView.row + lines;
    if (nextRow < currentView.rows) {
        preparing = true;
        idle = requestIdleCallback(
            () => {
                idle = undefined;
                if (document.hidden) {
                    preparing = false;
                    return;
                }
                send({ type: "PREPARE", requestId, row: nextRow });
            },
            { timeout: 500 }
        );
    }
}

function showStats(data: Pick<Stats, "videos" | "valid">) {
    stats.textContent = number.format(data.videos) + " 个视频 · " + number.format(data.valid) + " 条有效分 P 记录";
}

function changed(data: Changes) {
    sync?.complete();
    if (data.refresh) {
        suggestRefresh();
    }
    if (data.rebuild) {
        showStats(data);
        if (!data.valid) {
            ready = false;
            invalidate();
            hideTimeline();
            form.hidden = true;
            showMessage(warning.hidden ? "还没有观看记录" : "没有可显示的有效记录");
            return;
        }
        if (!currentView) {
            query();
            return;
        }
        const anchor = currentView.start;
        invalidate();
        const layout = measure();
        lines = layout.lines;
        send({ type: "LAYOUT", requestId, layout, anchor });
    } else if (data.updated.length) {
        // 进度变化无需重新挂载卡片，保留已解码封面、联网任务和当前焦点。
        if (currentView && !timeline.inert) {
            updateProgress(timeline, currentView, data.updated);
        }
        if (dialog.open && dialog.dataset.bvid && data.updated.some((item) => item.bvid === dialog.dataset.bvid)) {
            expand(dialog.dataset.bvid);
        }
        discardPreparation();
        prepareNext();
    }
}

function loaded(data: Stats) {
    window.clearTimeout(loadingTimer);
    progress.hidden = true;
    refresh.disabled = false;
    showStats(data);
    warning.hidden = !data.broken;
    warning.textContent = data.broken ? "已跳过 " + number.format(data.broken) + " 条损坏记录，原始数据未修改。" : "";
    ready = data.valid > 0;
    form.hidden = !ready;
    showMessage(ready ? "" : data.broken ? "没有可显示的有效记录" : "还没有观看记录");
    query();
    sync?.complete();
}

function stopWorker() {
    ready = false;
    invalidate();
    window.clearTimeout(loadingTimer);
    worker?.terminate();
    worker = undefined;
    settings?.abort();
    sync = undefined;
    backfill.reset();
    deletion.close();
}

function failed() {
    stopWorker();
    hideTimeline();
    progress.hidden = form.hidden = true;
    retry.hidden = false;
    refresh.disabled = true;
    showMessage("无法读取本地观看历史");
}

function receive(data: Reply) {
    switch (data.type) {
        case "PROGRESS":
            message.textContent = data.read
                ? "已读取 " + number.format(data.read) + " 条有效分 P 记录…"
                : "正在读取本地观看历史…";
            break;
        case "SORTING":
            message.textContent = "共 " + number.format(data.total) + " 条有效分 P 记录，正在整理时间轴…";
            break;
        case "READY":
            loaded(data.stats);
            break;
        case "CHANGED":
            changed(data.changes);
            break;
        case "SYNC_ERROR":
            sync?.complete();
            suggestRefresh("同步失败，点击刷新");
            break;
        case "ERROR":
            failed();
            break;
        case "RESULT":
            if (data.requestId === requestId) {
                showResult(data.view);
            }
            break;
        case "PREPARED":
            if (data.requestId === requestId) {
                if (document.hidden) {
                    preparing = false;
                    return;
                }
                idle = requestIdleCallback(
                    () => {
                        idle = undefined;
                        preparing = false;
                        if (!document.hidden) {
                            prepared = { view: data.view, fragment: createTimeline(data.view, expand, deletion.open) };
                        }
                    },
                    { timeout: 500 }
                );
            }
            break;
        case "PARTS":
            if (data.requestId === requestId && dialog.dataset.bvid === data.parts[0]?.record.bvid && data.parts.length) {
                renderParts(parts, data.parts, deletion.open);
                if (!dialog.open) {
                    dialog.showModal();
                    media.schedule();
                }
            }
            break;
    }
}

function start() {
    stopWorker();
    stats.textContent = "";
    hideTimeline();
    warning.hidden = retry.hidden = state.hidden = progress.hidden = form.hidden = true;
    refresh.disabled = true;
    message.textContent = "正在准备观看历史…";
    loadingTimer = window.setTimeout(() => {
        state.hidden = progress.hidden = false;
    }, 150);
    try {
        const current = new Worker("history-worker.js", { type: "module" });
        worker = current;
        current.onmessage = ({ data }: MessageEvent<Reply>) => {
            if (worker === current) {
                receive(data);
            }
        };
        current.onerror = current.onmessageerror = () => {
            if (worker === current) {
                failed();
            }
        };
        settings = new AbortController();
        sync = watchHistory(
            client,
            (keys) => send({ type: "SYNC", keys }),
            () => currentView,
            settings.signal
        );
        send({ type: "INIT" });
        void watchCoverSettings(timeline, settings.signal).catch(() => {
            // 读取显示偏好失败时沿用当前状态，不影响历史查询。
        });
    } catch {
        failed();
    }
}

startTooltips();
bindFilters(query);
bindScroll(move);
document.addEventListener("visibilitychange", prepareNext);
dialog.addEventListener("close", () => {
    delete dialog.dataset.bvid;
    parts.replaceChildren();
});
dialog.addEventListener("close", media.schedule);
retry.onclick = refresh.onclick = start;
window.addEventListener("resize", () => {
    if (!ready) {
        return;
    }
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
        if (!currentView) {
            query();
            return;
        }
        const anchor = currentView.start;
        invalidate();
        const layout = measure();
        lines = layout.lines;
        send({ type: "LAYOUT", requestId, layout, anchor });
    }, 80);
});
window.addEventListener("pagehide", stopWorker);
window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
        start();
    }
});
start();
