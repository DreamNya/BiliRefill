import type { HistoryRecord, Summary } from "../shared/history";
import { compactProgress, percentage, progressText } from "../shared/format";
import type { PanelPosition } from "../shared/extension-settings";
import { insertMark, isNavbarHistory, navbarItem } from "./adapters/cards";
import { bindPanelDrag, clampPanelPosition, loadPanelPosition, savePanelPosition } from "./panel-position";
import { bindBadgeHover, setTooltip, showPopover } from "./popover";

export function cardLabel(summary: Summary, linked?: Summary, navbarHistory = false) {
    if (!summary.status) {
        return null;
    }
    const primary = linked?.status ? linked : summary;
    if (primary.status === "multiple") {
        const compact = "多 P · " + summary.partCount;
        return { text: compact + " 条", compact, percent: null };
    }
    // Evolved 已在封面右下角标出当前 P。只有命中目标分 P 时才可省略编号。
    const brief = navbarHistory && !!linked?.status;
    const part = primary.p !== 1 || (linked && !brief) || summary.key.p !== undefined ? "P" + primary.p : "";
    const { positionSec } = primary;
    const percent = percentage(primary);
    const short = compactProgress(positionSec, percent);
    const compact = part && !brief ? part + " " + short : short;
    if (summary.status === "multiple") {
        const text = "P" + primary.p + " " + short + " · 共 " + summary.partCount + " 条";
        return { text, compact: brief ? short : text, percent };
    }
    const progress = positionSec === null ? "已访问" : "已观看 " + progressText(positionSec, percent);
    // 本地只有其他 P 的记录时，角标标明实际 P 号，避免把它的进度条画在链接目标上。
    return { text: part ? part + " · " + progress : progress, compact, percent: linked?.status === null ? null : percent };
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = "") {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
}

const recordDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium", hour12: false });

export function markCover(cover: HTMLElement, summary: Summary, position: boolean, inline: boolean, linked?: Summary) {
    const navbarHistory = !!linked && isNavbarHistory(cover);
    const label = cardLabel(summary, linked, navbarHistory);
    if (!label || !summary.status || summary.updatedAt === null) {
        return undefined;
    }
    const mark = element("span", "bilirefill-mark");
    // 阻止浏览器把站点链接上的原生提示继承给角标，保留链接自身的 title。
    if (cover.closest("[title]")) {
        mark.title = "";
    }
    const badge = element("span", "bilirefill-badge", label.text);
    bindBadgeHover(badge);
    const date = recordDate.format(summary.updatedAt);
    if (summary.status !== "multiple") {
        setTooltip(badge, date);
    }
    badge.dataset.state = summary.status;
    badge.dataset.compact = label.compact;
    if (label.percent !== null) {
        badge.style.setProperty("--bilirefill-level", label.percent + "%");
    }
    if (!navbarHistory && summary.status === "multiple" && linked?.status) {
        badge.dataset.part = cardLabel(linked)?.compact ?? label.compact;
    }
    mark.append(badge);
    if (label.percent !== null && label.percent > 0) {
        const bar = element("span", "bilirefill-progress");
        setTooltip(bar, linked && linked.updatedAt !== null ? recordDate.format(linked.updatedAt) : date);
        bar.style.setProperty("--bilirefill-width", Math.max(3, label.percent) + "%");
        mark.append(bar);
    }
    cover.classList.toggle("bilirefill-cover", position);
    cover.classList.toggle("bilirefill-inline", inline);
    const clear = insertMark(cover, mark);
    return { mark, badge, date, clear };
}

function partRow(part: HistoryRecord) {
    const row = element("li", "bilirefill-part");
    const title = "P" + part.p + (part.partTitle ? " · " + part.partTitle : "");
    const name = element("strong", "bilirefill-part-name", title);
    setTooltip(name);
    const percent = percentage(part);
    const text = part.status === "visited" ? "已访问" : "已观看 " + progressText(part.positionSec, percent);
    const date = new Date(part.updatedAt);
    const time = element("time", "bilirefill-part-date", recordDate.format(date));
    time.dateTime = date.toISOString();
    row.dataset.state = part.status;
    if (percent !== null) {
        row.classList.add("bilirefill-measured");
        row.style.setProperty("--bilirefill-width", percent + "%");
    }
    row.append(name, time, element("span", "bilirefill-part-status", text));
    return row;
}

// 离开、复用或删除节点时让旧请求失效。
export function bindDetails(
    { badge, date }: { badge: HTMLElement; date: string },
    cover: HTMLElement,
    wasHovered: boolean,
    load: () => Promise<HistoryRecord[] | null>
) {
    let panel: HTMLElement | undefined;
    let active: AbortController | undefined;
    let hoverTimer: number | undefined;
    let leaveTimer: number | undefined;
    function close() {
        clearTimeout(hoverTimer);
        clearTimeout(leaveTimer);
        active?.abort();
        panel?.remove();
        panel = undefined;
    }
    function closeIfOutside() {
        if (!badge.matches(":hover") && !panel?.matches(":hover")) {
            close();
        }
    }
    async function show() {
        // 只在停留满 180 ms 时查询历史。快速划过无需为每个角标监听离开事件。
        if (panel || document.hidden || !badge.matches(":hover")) {
            return;
        }
        const popover = element("div", "bilirefill-details");
        const list = element("ul", "bilirefill-parts");
        panel = popover;
        active = new AbortController();
        const options = { signal: active.signal };
        list.setAttribute("aria-label", "分 P 观看历史");
        badge.addEventListener(
            "mouseleave",
            () => {
                if (popover.isConnected) {
                    // 给鼠标从角标移入详情留出时间。
                    leaveTimer = window.setTimeout(closeIfOutside, 150);
                } else {
                    close();
                }
            },
            options
        );
        popover.addEventListener("mouseleave", closeIfOutside, options);
        document.addEventListener(
            "keydown",
            (event) => {
                if (event.key === "Escape") {
                    close();
                }
            },
            options
        );
        window.addEventListener("resize", close, options);
        document.addEventListener("visibilitychange", close, options);
        window.addEventListener(
            "scroll",
            (event) => {
                if (event.target !== list) {
                    close();
                }
            },
            { ...options, capture: true }
        );
        const parts = await load();
        if (panel !== popover) {
            return;
        }
        if (!parts?.length || !cover.isConnected) {
            close();
            return;
        }
        for (const part of parts) {
            list.append(partRow(part));
        }
        const header = element("div", "bilirefill-details-title", "分 P 观看记录");
        header.append(element("span", "bilirefill-count", "共 " + parts.length + " 条"));
        header.append(element("span", "bilirefill-latest", "最近记录 " + date));
        popover.append(header, list);
        // 详情仍在浏览器顶层绘制，鼠标移入时保持 Evolved 菜单的悬停状态。
        showPopover(popover, cover, "start", navbarItem(cover));
    }
    function enter() {
        clearTimeout(leaveTimer);
        clearTimeout(hoverTimer);
        if (!panel) {
            hoverTimer = window.setTimeout(show, 180);
        }
    }
    badge.addEventListener("mouseenter", enter);
    // 进度刷新替换角标时，静止的鼠标未必再次触发 mouseenter。延时结束后 show 会核对新角标。
    if (wasHovered || badge.matches(":hover")) {
        enter();
    }
    return () => {
        badge.removeEventListener("mouseenter", enter);
        close();
    };
}

export class HistoryView {
    private readonly panel = element("div", "bilirefill-panel");
    private readonly actions = element("div", "bilirefill-actions");
    private readonly status = element("div", "bilirefill-status");
    private readonly deleteButton = element("button", "bilirefill-delete");
    private readonly cup = element("span", "bilirefill-cup");

    constructor(
        private readonly resume: () => void,
        remove: () => void,
        signal: AbortSignal
    ) {
        this.status.setAttribute("role", "status");
        this.actions.hidden = true;
        this.status.setAttribute("aria-live", "polite");
        this.panel.append(this.actions, this.status);
        const settings = element("button", "bilirefill-settings");
        settings.type = "button";
        settings.setAttribute("aria-label", "历史进度设置");
        setTooltip(settings, "历史进度设置");
        const button = this.deleteButton;
        const toggle = (open: boolean) => {
            settings.setAttribute("aria-expanded", String(open));
            button.inert = !open;
        };
        toggle(false);
        settings.addEventListener("click", () => toggle(button.inert), { signal });
        this.cup.addEventListener(
            "contextmenu",
            (event) => {
                event.preventDefault();
                toggle(button.inert);
            },
            { signal }
        );
        this.panel.addEventListener(
            "keydown",
            (event) => {
                if (event.key === "Escape" && !button.inert) {
                    toggle(false);
                    if (settings.offsetWidth) {
                        settings.focus();
                    } else {
                        this.cup.parentElement?.focus();
                    }
                }
            },
            { signal }
        );
        button.type = "button";
        button.setAttribute("aria-label", "左键双击删除当前分 P 的历史");
        setTooltip(button, "左键双击删除当前分 P 的历史");
        button.addEventListener(
            "dblclick",
            (event) => {
                if (!button.inert && event.button === 0) {
                    remove();
                }
            },
            { signal }
        );
        this.actions.append(settings, button);
        signal.addEventListener("abort", () => this.clear(), { once: true });
    }

    show(record: HistoryRecord) {
        this.actions.hidden = false;
        const date = recordDate.format(record.updatedAt);
        setTooltip(this.cup, date + "\n右键弹出设置");
        if (record.status === "watched") {
            const percent = percentage(record);
            const button = element("button", "bilirefill-resume");
            if (percent !== null) {
                button.style.setProperty("--bilirefill-level", percent + "%");
            }
            button.append(this.cup, element("span", "bilirefill-extra", "续播 "), progressText(record.positionSec, percent));
            button.setAttribute("aria-label", button.textContent);
            button.type = "button";
            setTooltip(button, date);
            button.addEventListener("click", this.resume);
            this.actions.append(button);
        } else {
            const visited = element("span", "bilirefill-visited", "已访问");
            visited.prepend(this.cup);
            setTooltip(visited, date);
            this.actions.append(visited);
        }
        document.body.append(this.panel);
    }

    positionPanel(video: HTMLVideoElement, signal: AbortSignal) {
        const area = video.closest(".bpx-player-video-area") ?? video.parentElement ?? video;
        // 按当前主题为右侧的「续播」预留宽度，向左展开的删除按钮不计入定位。
        const extra = this.actions.querySelector<HTMLElement>(".bilirefill-extra");
        const baseWidth = () => {
            const hidden = extra ? extra.scrollWidth - extra.offsetWidth : 0;
            return this.panel.offsetWidth - this.deleteButton.offsetWidth + hidden;
        };
        let savedPosition: PanelPosition | undefined;
        let dragPosition: PanelPosition | undefined;
        let frame = 0;

        const fit = (position: PanelPosition) =>
            clampPanelPosition(
                position,
                { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
                { width: baseWidth(), height: this.panel.offsetHeight }
            );
        const adjust = () => {
            frame = 0;
            if (this.panel.hidden) {
                return;
            }
            const position = dragPosition ?? savedPosition;
            if (position) {
                const { left, top } = fit(position);
                this.panel.style.setProperty("--bilirefill-left", left + "px");
                this.panel.style.top = top + "px";
                this.panel.style.bottom = "auto";
                return;
            }
            this.panel.style.removeProperty("--bilirefill-left");
            this.panel.style.removeProperty("top");
            // 默认位置在播放器底边附近时，为播放键和时间轴留出空间。
            const rect = area.getBoundingClientRect();
            const bottom = innerHeight - rect.bottom;
            const overlaps = rect.right > 8 && rect.left < 38 + baseWidth() && bottom < 22 + this.panel.offsetHeight;
            this.panel.style.bottom = overlaps ? Math.max(22, bottom + 72) + "px" : "";
        };
        const schedule = () => {
            if (!frame && !this.panel.hidden) {
                frame = requestAnimationFrame(adjust);
            }
        };
        const onScroll = () => {
            if (dragPosition || savedPosition || this.panel.hidden) {
                return;
            }
            schedule();
        };
        bindPanelDrag({
            panel: this.panel,
            getOrigin: () => {
                const { left, top } = this.panel.getBoundingClientRect();
                return { left: left + this.deleteButton.offsetWidth, top };
            },
            fit,
            onDrag: (position) => {
                dragPosition = position;
                schedule();
            },
            onDrop: (position) => {
                dragPosition = undefined;
                if (position) {
                    savedPosition = position;
                    void savePanelPosition(savedPosition, signal);
                }
                schedule();
            },
            signal,
        });
        // 主题切换会改变浮层尺寸，在本帧绘制前直接校正贴边位置。
        const observer = new ResizeObserver((entries) => {
            if (this.panel.hidden) {
                return;
            }
            if ((dragPosition || savedPosition) && !entries.some((entry) => entry.target === this.panel)) {
                return;
            }
            cancelAnimationFrame(frame);
            adjust();
        });
        observer.observe(area);
        observer.observe(this.panel);
        window.addEventListener("resize", schedule, { signal });
        window.addEventListener("scroll", onScroll, { signal, passive: true });
        signal.addEventListener(
            "abort",
            () => {
                observer.disconnect();
                cancelAnimationFrame(frame);
            },
            { once: true }
        );
        adjust();
        void loadPanelPosition(signal).then((position) => {
            if (!signal.aborted && !savedPosition && position) {
                savedPosition = position;
                schedule();
            }
        });
    }

    message(text: string) {
        this.status.textContent = text;
        if (text && !this.panel.isConnected) {
            document.body.append(this.panel);
        }
    }

    set visible(value: boolean) {
        this.panel.hidden = !value;
    }

    clear() {
        this.panel.remove();
        this.actions.replaceChildren();
        this.status.textContent = "";
    }
}
