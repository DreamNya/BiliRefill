// 仅响应扩展创建的节点。空字符串表示显示当前文本，标题更新时无需同步第二份文案。
const tips = new WeakMap<HTMLElement, string>();
const boundTips = new WeakSet<HTMLElement>();
let tooltipEnter: ((event: PointerEvent | FocusEvent) => void) | undefined;
let tooltipSignal: AbortSignal | undefined;

type BadgeHoverController = {
    root: HTMLElement;
    bind(badge: HTMLElement): void;
};
const badgeControllers = new Set<BadgeHoverController>();

function onTooltipTrigger(event: PointerEvent | FocusEvent) {
    if (event.target === event.currentTarget) {
        tooltipEnter?.(event);
    }
}

export function setTooltip(target: HTMLElement, text = "") {
    tips.set(target, text);
    if (!boundTips.has(target)) {
        boundTips.add(target);
        const options = tooltipSignal ? { signal: tooltipSignal } : undefined;
        target.addEventListener("pointerover", onTooltipTrigger, options);
        target.addEventListener("focusin", onTooltipTrigger, options);
    }
}

export function bindBadgeHover(badge: HTMLElement) {
    for (const controller of badgeControllers) {
        if (!badge.isConnected || controller.root.contains(badge)) {
            controller.bind(badge);
        }
    }
}

// 直接提升原角标，保留链接的点击冒泡、日期提示和多 P 的悬停监听。
export function startBadgeHover(root: HTMLElement, signal: AbortSignal) {
    let active: HTMLElement | undefined;
    let motion: Animation | undefined;
    let leaveControl: AbortController | undefined;
    const boundBadges = new WeakSet<HTMLElement>();
    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

    function close() {
        leaveControl?.abort();
        leaveControl = undefined;
        motion?.cancel();
        motion = undefined;
        if (active) {
            active.popover = null;
            delete active.dataset.detail;
            active = undefined;
        }
    }

    function leave(event: PointerEvent) {
        if (event.currentTarget !== active) {
            return;
        }
        // 收起完成前仍在顶层，避免超出封面的部分被提前裁掉。
        if (!motion || reducedMotion.matches || motion.currentTime === 0) {
            close();
        } else {
            motion.playbackRate = -1;
            motion.play();
        }
    }

    function enter(event: PointerEvent) {
        const badge = event.currentTarget;
        if (event.pointerType === "touch" || !(badge instanceof HTMLElement)) {
            return;
        }
        if (badge === active) {
            // 同一帧也可能先移出再移入。立即更新方向，避免读到 reverse() 尚未提交的旧速率。
            if (motion && motion.playbackRate < 0) {
                motion.playbackRate = 1;
                // 已到展开终点时调用 play() 会从头播放。
                if (motion.playState !== "finished") {
                    motion.play();
                }
            }
            return;
        }
        close();
        // 由容器样式决定收起时显示简写、分 P 还是完整文字。
        const caption = getComputedStyle(badge, "::after").content;
        const changesText = caption !== "none" && caption !== JSON.stringify(badge.textContent);
        active = badge;
        leaveControl = new AbortController();
        badge.addEventListener("pointerout", leave, { capture: true, signal: leaveControl.signal });
        const compact = reducedMotion.matches ? null : getComputedStyle(badge).width;
        badge.dataset.detail = badge.textContent;
        // 顶层会使预览卡片失去 :hover。能放下完整文字时，在原位播放同一段动画。
        const preview =
            !root.classList.contains("bilirefill-cup-theme") &&
            badge.closest(".bili-video-card__image--wrap, .bili-video-card__cover, .video-card__content");
        if (!preview || badge.offsetLeft + badge.offsetWidth > badge.parentElement!.clientWidth) {
            badge.popover = "manual";
            badge.showPopover();
        }
        if (compact === null) {
            return;
        }
        const expanded = getComputedStyle(badge).width;
        if (compact !== expanded || changesText) {
            // 文案在透明时切换。与宽度共用一条时间线，反向播放时也能从当前透明度接续。
            const fade = changesText ? [{ offset: 0.5, color: "transparent", textShadow: "none" }] : [];
            const animation = badge.animate(
                [
                    { width: compact, "--bilirefill-caption": changesText ? caption : "attr(data-detail)" },
                    ...fade,
                    { width: expanded, "--bilirefill-caption": "attr(data-detail)" },
                ],
                { duration: 200, easing: "cubic-bezier(0.4, 0, 0.2, 1)", fill: "backwards" }
            );
            motion = animation;
            animation.onfinish = () => {
                if (motion === animation && animation.playbackRate < 0 && animation.playState === "finished") {
                    close();
                }
            };
        }
    }

    function bind(badge: HTMLElement) {
        if (boundBadges.has(badge)) {
            return;
        }
        boundBadges.add(badge);
        badge.addEventListener("pointerover", enter, { capture: true, signal });
    }

    const controller: BadgeHoverController = { root, bind };
    badgeControllers.add(controller);
    for (const badge of root.querySelectorAll<HTMLElement>(".bilirefill-badge")) {
        bind(badge);
    }
    signal.addEventListener(
        "abort",
        () => {
            badgeControllers.delete(controller);
            close();
        },
        { once: true }
    );
    return close;
}

// 使用浏览器顶层避开封面和滚动列表的裁切。对话框内的提示也留在其可访问子树中。
export function showPopover(panel: HTMLElement, anchor: HTMLElement, align: "start" | "center", host?: HTMLElement | null) {
    // 两款主题的水杯在操作按钮上下各伸出 10px，提示框需避开杯沿。
    const gap = anchor.matches(".bilirefill-cup-theme .bilirefill-actions > *") ? 16 : 6;
    const edge = 8;
    panel.style.removeProperty("--bilirefill-room");
    panel.popover = "manual";
    (host ?? anchor.closest("dialog") ?? document.body).append(panel);
    panel.showPopover();
    const rect = anchor.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    const height = document.documentElement.clientHeight;
    const below = height - rect.bottom;
    const above = below < panel.offsetHeight + gap + edge && rect.top > below;
    const left = rect.left + (align === "center" ? (rect.width - panel.offsetWidth) / 2 : 0);
    panel.style.left = Math.max(edge, Math.min(left, width - panel.offsetWidth - edge)) + "px";
    panel.style.top = above ? "auto" : rect.bottom + gap + "px";
    panel.style.bottom = above ? height - rect.top + gap + "px" : "auto";
    panel.style.setProperty("--bilirefill-room", Math.max(0, (above ? rect.top : below) - gap - edge) + "px");
    panel.dataset.side = above ? "above" : "below";
}

export function startTooltips(signal?: AbortSignal) {
    const tip = document.createElement("div");
    tip.className = tip.id = "bilirefill-tooltip";
    tip.setAttribute("role", "tooltip");
    let target: HTMLElement | undefined;
    let timer: number | undefined;
    let activeControl: AbortController | undefined;
    const size = new ResizeObserver(() => {
        if (!target?.getClientRects().length) {
            close();
        }
    });
    const content = new MutationObserver(close);

    function close() {
        if (!target) {
            return;
        }
        activeControl?.abort();
        activeControl = undefined;
        clearTimeout(timer);
        size.disconnect();
        content.disconnect();
        if (target.getAttribute("aria-describedby") === tip.id) {
            target.removeAttribute("aria-describedby");
        }
        tip.remove();
        target = undefined;
    }

    function leave(event: Event) {
        if (event.target === target) {
            close();
        }
    }

    function onKeydown(event: KeyboardEvent) {
        if (event.key === "Escape") {
            close();
        }
    }

    function enter(event: PointerEvent | FocusEvent) {
        const node = event.target;
        if (!(node instanceof HTMLElement) || !tips.has(node) || node === target) {
            return;
        }
        const keyboard = event instanceof FocusEvent;
        if (keyboard ? !node.matches(":focus-visible") : event.pointerType === "touch") {
            return;
        }
        close();
        target = node;
        activeControl = new AbortController();
        const activeSignal = activeControl.signal;
        const capture = { capture: true, signal: activeSignal };
        node.addEventListener("pointerout", leave, { signal: activeSignal });
        node.addEventListener("focusout", leave, { signal: activeSignal });
        document.addEventListener("pointerdown", close, capture);
        document.addEventListener("keydown", onKeydown, capture);
        document.addEventListener("visibilitychange", close, { signal: activeSignal });
        window.addEventListener("scroll", close, { capture: true, passive: true, signal: activeSignal });
        window.addEventListener("resize", close, { signal: activeSignal });
        timer = window.setTimeout(
            () => {
                if (document.hidden || !node.getClientRects().length || !node.matches(":hover, :focus-visible")) {
                    close();
                    return;
                }
                const text = tips.get(node) || node.textContent;
                if (!text) {
                    close();
                    return;
                }
                tip.textContent = text;
                showPopover(tip, node, "center");
                if (
                    text !== node.getAttribute("aria-label") &&
                    text !== node.textContent &&
                    !node.hasAttribute("aria-describedby")
                ) {
                    node.setAttribute("aria-describedby", tip.id);
                }
                size.observe(node);
                content.observe(node, { childList: true, characterData: true, subtree: true });
            },
            keyboard ? 0 : 250
        );
    }

    tooltipEnter = enter;
    tooltipSignal = signal;
    signal?.addEventListener(
        "abort",
        () => {
            close();
            if (tooltipEnter === enter) {
                tooltipEnter = undefined;
                tooltipSignal = undefined;
            }
        },
        { once: true }
    );
}
