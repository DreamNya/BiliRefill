import type { PreferenceChange } from "../../shared/creator-preferences";
import { filterRootRecords } from "./mutations";

const rateItem = ".bpx-player-ctrl-playbackrate-menu-item";
export function watchRate(video: HTMLVideoElement, root: Element, save: (change: PreferenceChange) => void, signal: AbortSignal) {
    let pending: { rate?: number; before: number; until: number } | undefined;
    let manual = false;
    function confirm() {
        if (!pending || signal.aborted || performance.now() > pending.until) {
            return;
        }
        const rate = video.playbackRate;
        if (
            pending.rate !== undefined
                ? rate !== pending.rate
                : rate === pending.before ||
                  Number(root.querySelector(rateItem + ".bpx-state-active")?.getAttribute("data-value")) !== rate
        ) {
            return;
        }
        pending = undefined;
        manual = true;
        save({ playbackRate: rate });
    }
    root.addEventListener(
        "click",
        (event) => {
            if (!event.isTrusted || !(event.target instanceof Element)) {
                return;
            }
            const value = event.target.closest(rateItem)?.getAttribute("data-value");
            if (value) {
                pending = { rate: Number(value), before: video.playbackRate, until: performance.now() + 800 };
                // 重选当前档位时不会触发 ratechange。
                confirm();
            }
        },
        { capture: true, signal }
    );
    document.addEventListener(
        "keydown",
        (event) => {
            if (
                !event.isTrusted ||
                event.ctrlKey ||
                event.altKey ||
                event.metaKey ||
                !["Comma", "Period", "BracketLeft", "BracketRight", "Equal", "Minus"].includes(event.code)
            ) {
                return;
            }
            if (event.target instanceof Element && event.target.closest("input,textarea,[contenteditable]")) {
                return;
            }
            pending = { before: video.playbackRate, until: performance.now() + 500 };
        },
        { capture: true, signal }
    );
    // 播放器同步更新时在冒泡阶段提交，避免紧接着的导航先于异步媒体事件。
    root.addEventListener("click", confirm, { signal });
    video.addEventListener("ratechange", confirm, { signal });
    return (rate: number) => {
        if (manual) {
            return;
        }
        if (video.playbackRate !== rate) {
            pending = undefined;
            video.playbackRate = rate;
        }
        // SPA 后退时控件可能错过原生事件，实际速率已正确但菜单仍显示上一页的值。
        // 仅在初始化时补发通知，不点击菜单或覆盖用户之后的选择。
        requestAnimationFrame(() => {
            if (signal.aborted || manual || pending || video.playbackRate !== rate) {
                return;
            }
            const selected = root.querySelector(rateItem + ".bpx-state-active")?.getAttribute("data-value");
            if (selected && Number(selected) !== rate) {
                video.dispatchEvent(new Event("ratechange"));
            }
        });
    };
}

const subtitleMenu = ".bpx-player-ctrl-subtitle";
const language = ".bpx-player-ctrl-subtitle-language-item";
const chinese = language + '[data-lan="ai-zh"]';
const close = ".bpx-player-ctrl-subtitle-close-switch";
const active = "bpx-state-active";

export function watchSubtitles(
    root: Element,
    save: (change: PreferenceChange) => void,
    signal: AbortSignal,
    valid: () => boolean
) {
    let target: boolean | undefined;
    let manual = false;
    let pending: { before: boolean; until: number } | undefined;
    let menu: Element | null = null;
    let initialized: Element | undefined;
    let until = 0;
    let attempts = 0;
    let retry: number | undefined;

    function sync() {
        if (signal.aborted || !menu) {
            return;
        }
        const ai = menu.querySelector<HTMLElement>(chinese);
        const off = menu.querySelector<HTMLElement>(close);
        if (!ai || !off) {
            return;
        }
        const enabled = ai.classList.contains(active);
        const disabled = off.classList.contains(active);
        // 人工字幕、其他语言及菜单切换中间态都不作为 AI 中文的开关。
        if (enabled === disabled || menu.querySelector(language + ".bpx-state-active:not([data-lan='ai-zh'])")) {
            return;
        }
        if (manual) {
            if (pending && performance.now() <= pending.until && enabled !== pending.before) {
                pending = undefined;
                save({ aiSubtitle: enabled });
            }
            return;
        }
        if (target === undefined) {
            return;
        }
        // 同一菜单可能在初始化后再次恢复站点字幕。短时间内有限纠正，用户操作立即接管。
        const now = performance.now();
        if (initialized !== ai && now >= until) {
            attempts = 0;
            until = now + 3000;
        }
        initialized = ai;
        if (target === enabled || now >= until || attempts >= 3 || retry !== undefined || !valid()) {
            return;
        }
        attempts++;
        retry = window.setTimeout(() => {
            retry = undefined;
            sync();
        }, 250 * attempts);
        (target ? ai : off).click();
    }
    const observer = new MutationObserver((records) => {
        if (menu && root.contains(menu)) {
            sync();
            return;
        }
        if (menu) {
            // 原控件栏被移除时才重新核对整个播放器。
            mount(root.querySelector(subtitleMenu));
            return;
        }
        for (const record of filterRootRecords(records) ?? []) {
            for (const node of record.addedNodes) {
                if (!(node instanceof Element) || !root.contains(node)) {
                    continue;
                }
                const found = node.matches(subtitleMenu) ? node : node.querySelector(subtitleMenu);
                if (found) {
                    mount(found);
                    return;
                }
            }
        }
    });
    function mount(found: Element | null) {
        observer.disconnect();
        menu = found;
        if (menu) {
            observer.observe(menu, { childList: true, subtree: true, attributeFilter: ["class", "data-lan"] });
            // 控件栏整体替换时也能重新挂载，不订阅整个播放器的属性变化。
            for (let parent = menu.parentElement; parent; parent = parent.parentElement) {
                observer.observe(parent, { childList: true });
                if (parent === root) {
                    break;
                }
            }
            sync();
        } else {
            observer.observe(root, { childList: true, subtree: true });
        }
    }
    root.addEventListener(
        "click",
        (event) => {
            if (!event.isTrusted || !menu || !(event.target instanceof Element) || !menu.contains(event.target)) {
                return;
            }
            const el = event.target;
            const item = el.closest(language);
            if (
                !item &&
                !el.closest(close + ", .bpx-player-ctrl-subtitle-result-wrap, .bpx-player-ctrl-subtitle-result") &&
                el !== menu
            ) {
                return;
            }
            manual = true;
            pending = undefined;
            if (item && !item.matches(chinese)) {
                return;
            }
            const ai = menu.querySelector(chinese);
            if (ai) {
                pending = { before: ai.classList.contains(active), until: performance.now() + 1500 };
                queueMicrotask(sync);
            }
        },
        { capture: true, signal }
    );
    signal.addEventListener(
        "abort",
        () => {
            window.clearTimeout(retry);
            observer.disconnect();
        },
        { once: true }
    );
    mount(root.querySelector(subtitleMenu));
    return (enabled: boolean) => {
        target = enabled;
        sync();
    };
}
