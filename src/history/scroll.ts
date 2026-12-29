import type { Layout, View } from "./protocol";

const viewport = document.querySelector<HTMLElement>("#viewport")!;
const track = document.querySelector<HTMLElement>("#track")!;
const summary = document.querySelector<HTMLElement>("#summary")!;
const hint = document.querySelector<HTMLElement>("#hint")!;
export const timeline = document.querySelector<HTMLElement>("#timeline")!;

let step = 1;
let stride = 1;
let screens = 0;
let settled = 0;
let target = 0;
let lines: Layout["lines"] = 2;
let snapTimer: number | undefined;
let frame: number | undefined;

export function resetScroll() {
    screens = 0;
    window.clearTimeout(snapTimer);
    if (frame !== undefined) {
        cancelAnimationFrame(frame);
        frame = undefined;
    }
}

export function hideTimeline() {
    resetScroll();
    summary.hidden = viewport.hidden = true;
    timeline.replaceChildren();
}

// 先按可读的最小卡宽排到五列，再从两行的高度预算反推 16:9 封面的宽度上限。
export function measure(): Layout {
    summary.hidden = viewport.hidden = false;
    const style = getComputedStyle(viewport);
    const px = (name: string) => parseFloat(style.getPropertyValue(name));
    const rail = px("--rail");
    const gap = px("--gap");
    const padding = 2 * px("--timeline-padding");
    const verticalPadding = padding + px("--first-day-padding");
    const width = viewport.clientWidth - rail - padding;
    const minCard = px("--min-card");
    const columns = Math.max(1, Math.min(5, Math.floor((width + gap) / (minCard + gap))));
    const gaps = (columns - 1) * gap;
    const cardWidth = (width - gaps) / columns;
    const available = Math.floor(window.innerHeight - viewport.getBoundingClientRect().top - window.scrollY - 10);
    // 窄屏日期移到卡片上方，按两行分别属于不同日期预留空间。
    const caption = px("--title-gap") + 2 * px("--title-line") + px("--meta-gap") + px("--meta-height") + (rail ? 0 : 34);
    const coverHeight = (available - verticalPadding - px("--row-gap")) / 2 - caption;
    const maxWidth = Math.floor((coverHeight * 16) / 9);
    lines = maxWidth >= Math.min(minCard, cardWidth) ? 2 : 1;
    const fitted = lines === 2 ? Math.min(maxWidth, cardWidth) : cardWidth;
    timeline.style.maxWidth = fitted < cardWidth ? padding + rail + gaps + columns * fitted + "px" : "";
    // 极小窗口至少保留一行完整卡片，允许外层页面自然滚动。
    step = Math.max(available, verticalPadding + caption + Math.ceil((fitted * 9) / 16));
    viewport.style.height = step + "px";
    timeline.style.setProperty("--columns", String(columns));
    return { columns, lines };
}

// 整个滚动范围由一个占位块撑开。内部只有一份吸顶内容，滚动时整屏替换。
export function setRange(view: View) {
    screens = Math.ceil(view.rows / lines);
    target = settled = Math.max(0, Math.min(screens - 1, Math.floor(view.row / lines)));
    track.style.height = screens * step + "px";
    // 浏览器会截断超高占位块。按实际行程等比分配屏号，正反向共用同一步长。
    stride = screens > 1 ? (viewport.scrollHeight - viewport.clientHeight) / (screens - 1) : step;
    viewport.scrollTop = target * stride;
}

export function setHint(view: View) {
    hint.textContent = view.row + lines >= view.rows ? "已到最早记录" : "向下滚动查看更多 ↓";
}

export function bindScroll(move: (row: number) => void) {
    function select(screen: number) {
        if (!screens || screen === target) {
            return;
        }
        target = screen;
        if (timeline.contains(document.activeElement)) {
            viewport.focus({ preventScroll: true });
        }
        if (viewport.getBoundingClientRect().bottom > window.innerHeight) {
            viewport.scrollIntoView({ block: "nearest" });
        }
        move(screen * lines);
    }

    function go(screen: number) {
        window.clearTimeout(snapTimer);
        settled = Math.max(0, Math.min(screen, screens - 1));
        viewport.scrollTop = settled * stride;
        select(settled);
    }

    function position() {
        return Math.max(0, Math.min(screens - 1, viewport.scrollTop / stride));
    }

    viewport.addEventListener(
        "scroll",
        () => {
            if (!screens) {
                return;
            }
            if (frame === undefined) {
                frame = requestAnimationFrame(() => {
                    frame = undefined;
                    const offset = position();
                    // 拖动到首尾后可以立刻反向滚动，不必等上一轮吸附计时结束。
                    if (offset === 0 || offset === screens - 1) {
                        settled = offset;
                    }
                    select(Math.round(offset));
                });
            }
            window.clearTimeout(snapTimer);
            snapTimer = window.setTimeout(() => {
                const offset = position();
                const delta = offset - settled;
                // 单次滚轮位移可能比半屏短。停止后吸附到相邻屏，拖动长距离时直接定位。
                go(
                    Math.round(offset) === settled && Math.abs(delta) * stride >= 32
                        ? settled + Math.sign(delta)
                        : Math.round(offset)
                );
            }, 140);
        },
        { passive: true }
    );

    window.addEventListener("keydown", (event) => {
        if (
            !screens ||
            event.defaultPrevented ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            (event.target instanceof Element && event.target.closest("form,dialog,input,select,textarea,[contenteditable]"))
        ) {
            return;
        }
        const keys: Record<string, number> = { PageDown: target + 1, PageUp: target - 1, Home: 0, End: screens - 1 };
        const screen = keys[event.key];
        if (typeof screen !== "number") {
            return;
        }
        event.preventDefault();
        viewport.focus({ preventScroll: true });
        viewport.scrollIntoView({ block: "nearest" });
        go(screen);
    });
}
