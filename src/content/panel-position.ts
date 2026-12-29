import { isPanelPosition, panelPositionKey, type PanelPosition } from "../shared/extension-settings";

function limit(value: number, viewportSize: number, panelSize: number) {
    const margin = 8;
    return Math.max(margin, Math.min(value, viewportSize - panelSize - margin));
}

export function clampPanelPosition(
    { left, top }: PanelPosition,
    viewport: { width: number; height: number },
    size: { width: number; height: number }
): PanelPosition {
    return {
        left: limit(left, viewport.width, size.width),
        top: limit(top, viewport.height, size.height),
    };
}

export async function loadPanelPosition(signal: AbortSignal): Promise<PanelPosition | undefined> {
    try {
        const settings = await chrome.storage.local.get(panelPositionKey);
        const position: unknown = settings[panelPositionKey];
        return !signal.aborted && isPanelPosition(position) ? position : undefined;
    } catch (error) {
        if (!signal.aborted) {
            console.warn("[BiliRefill] 无法读取历史进度浮层位置", error);
        }
        return undefined;
    }
}

export async function savePanelPosition(position: PanelPosition, signal: AbortSignal) {
    try {
        await chrome.storage.local.set({ [panelPositionKey]: position });
    } catch (error) {
        if (!signal.aborted) {
            console.warn("[BiliRefill] 无法保存历史进度浮层位置", error);
        }
    }
}

export function bindPanelDrag(options: {
    panel: HTMLElement;
    getOrigin: () => PanelPosition;
    fit: (position: PanelPosition) => PanelPosition;
    onDrag: (position: PanelPosition) => void;
    onDrop: (position: PanelPosition | undefined) => void;
    signal: AbortSignal;
}) {
    const { panel, getOrigin, fit, onDrag, onDrop, signal } = options;
    let drag: { pointerId: number; startX: number; startY: number; origin: PanelPosition; position?: PanelPosition } | undefined;

    panel.addEventListener(
        "pointerdown",
        (event) => {
            if (event.target !== panel || drag || !event.isPrimary || event.button !== 0) {
                return;
            }
            event.preventDefault();
            panel.setPointerCapture(event.pointerId);
            drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origin: getOrigin() };
        },
        { signal }
    );
    panel.addEventListener(
        "pointermove",
        (event) => {
            if (!drag || event.pointerId !== drag.pointerId) {
                return;
            }
            const dx = event.clientX - drag.startX;
            const dy = event.clientY - drag.startY;
            if (drag.position || Math.hypot(dx, dy) >= 4) {
                drag.position = fit({ left: drag.origin.left + dx, top: drag.origin.top + dy });
                onDrag(drag.position);
            }
        },
        { signal }
    );
    const finish = (event: PointerEvent) => {
        if (!drag || event.pointerId !== drag.pointerId) {
            return;
        }
        const committed = event.type === "pointerup" && drag.position ? fit(drag.position) : undefined;
        drag = undefined;
        onDrop(committed);
    };
    panel.addEventListener("pointerup", finish, { signal });
    panel.addEventListener("pointercancel", finish, { signal });
    panel.addEventListener("lostpointercapture", finish, { signal });
    signal.addEventListener(
        "abort",
        () => {
            if (drag && panel.hasPointerCapture(drag.pointerId)) {
                panel.releasePointerCapture(drag.pointerId);
            }
            drag = undefined;
        },
        { once: true }
    );
}
