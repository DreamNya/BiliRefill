import { appRoots } from "./roots";

// 时间控件的高频文本刷新由播放器内部维护，进度采样已并入 Playback 定时器，结构观察器直接跳过。
export const timeClass = "bpx-player-ctrl-time-current";
export const extensionUI = ".bilirefill-mark, .bilirefill-details, .bilirefill-panel";

// 播放器内部高频变动区域（弹幕、字幕、顶栏、浮层、发送栏等），既不含主播放器结构也不含卡片或片尾推荐。
export const playerSilentNoise =
    ".bpx-player-dm-wrap, .bpx-player-dm-mask-wrap, .bpx-player-row-dm-wrap, " +
    ".bpx-player-subtitle-wrap, .bpx-player-top-wrap, .bpx-player-state-wrap, " +
    ".bpx-player-toast-wrap, .bpx-player-sending-area, .bpx-player-loading-panel, " +
    ".bpx-player-contextmenu";

// 仅卡片侧额外屏蔽的视频容器和控制栏（不含片尾推荐 .bpx-player-ending-*）。
export const cardIgnoredTarget =
    extensionUI +
    ", ." +
    timeClass +
    ", " +
    playerSilentNoise +
    ", .bpx-player-video-wrap, .bpx-player-control-wrap, .bpx-player-ctrl-wrap";

export type RootObserverClient = {
    readonly extraClass?: string;
    readonly attributes?: boolean;
    readonly bodyChildList?: boolean;
    readonly removalPaths?: WeakSet<Element>;
    fullBody: boolean;
    onMutations(records: MutationRecord[], fullBody: boolean): void;
    onRootListChange?(records: MutationRecord[]): void;
};

const clients = new Set<RootObserverClient>();
let observingFullBody = false;
let observingAttributes = false;
let observedRoots: HTMLElement[] = [];
let dispatchingRoot = false;
let dispatchingBody = false;
let reconfiguring = false;
let pendingReconfigure = false;

function sameRoots(a: HTMLElement[], b: HTMLElement[]) {
    if (a.length !== b.length) {
        return false;
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
}

function flushReconfigure() {
    if (!dispatchingRoot && !dispatchingBody && !reconfiguring && pendingReconfigure) {
        pendingReconfigure = false;
        reconfigureRoots();
    }
}

function hasElement(nodes: NodeList) {
    const count = nodes.length;
    if (count === 0) {
        return false;
    }
    if (count === 1) {
        return nodes[0] instanceof Element;
    }
    for (let i = 0; i < count; i++) {
        if (nodes[i] instanceof Element) {
            return true;
        }
    }
    return false;
}

// closest 看到的是派发时的位置。容器移入弹幕层前后被清空时，只有移除记录还握有原来的卡片。
function hasTrackedRemoval(target: Element, removed: NodeList) {
    if (!removed.length) {
        return false;
    }
    for (const { removalPaths } of clients) {
        if (!removalPaths?.has(target)) {
            continue;
        }
        for (const node of removed) {
            if (node instanceof Element && removalPaths.has(node)) {
                return true;
            }
        }
    }
    return false;
}

export function filterRootRecords(records: MutationRecord[]): MutationRecord[] | null {
    const count = records.length;
    if (!count) {
        return null;
    }
    if (count === 1) {
        const only = records[0]!;
        const target = only.target;
        if (!(target instanceof Element)) {
            return null;
        }
        if (only.type === "childList") {
            if (target.classList.contains(timeClass) || (!hasElement(only.addedNodes) && !hasElement(only.removedNodes))) {
                return null;
            }
        }
        return target.closest(playerSilentNoise) && !hasTrackedRemoval(target, only.removedNodes) ? null : records;
    }

    let kept: MutationRecord[] | undefined;
    let ignored: Set<Element> | undefined;
    let allowed: Set<Element> | undefined;
    let lastIgnored: Element | undefined;
    let lastAllowed: Element | undefined;
    let droppedAny = false;

    for (let i = 0; i < count; i++) {
        const record = records[i]!;
        const target = record.target;
        let drop = false;
        if (!(target instanceof Element)) {
            drop = true;
        } else if (
            record.type === "childList" &&
            (target.classList.contains(timeClass) || (!hasElement(record.addedNodes) && !hasElement(record.removedNodes)))
        ) {
            drop = true;
        } else if (target === lastIgnored || ignored?.has(target)) {
            drop = !hasTrackedRemoval(target, record.removedNodes);
        } else if (target !== lastAllowed && !allowed?.has(target)) {
            if (target.closest(playerSilentNoise)) {
                if (lastIgnored) {
                    (ignored ??= new Set([lastIgnored])).add(target);
                }
                lastIgnored = target;
                drop = !hasTrackedRemoval(target, record.removedNodes);
            } else {
                if (lastAllowed) {
                    (allowed ??= new Set([lastAllowed])).add(target);
                }
                lastAllowed = target;
            }
        }
        if (drop) {
            if (!droppedAny) {
                droppedAny = true;
                if (i > 0) {
                    kept = records.slice(0, i);
                }
            }
        } else if (droppedAny) {
            (kept ??= []).push(record);
        }
    }

    if (!droppedAny) {
        return records;
    }
    return kept?.length ? kept : null;
}

function dispatchRoot(records: MutationRecord[]) {
    const filtered = filterRootRecords(records);
    if (!filtered) {
        return;
    }
    const previous = dispatchingRoot;
    const wasFullBody = observingFullBody;
    dispatchingRoot = true;
    try {
        for (const client of clients) {
            client.onMutations(filtered, wasFullBody);
        }
        if (wasFullBody) {
            let bodyRecords: MutationRecord[] | undefined;
            for (let i = 0; i < filtered.length; i++) {
                const record = filtered[i]!;
                if (record.target === document.body && record.type === "childList") {
                    (bodyRecords ??= []).push(record);
                }
            }
            if (bodyRecords) {
                for (const client of clients) {
                    client.onRootListChange?.(bodyRecords);
                }
            }
        }
    } finally {
        dispatchingRoot = previous;
        flushReconfigure();
    }
}

function dispatchBody(records: MutationRecord[]) {
    if (!records.length) {
        return;
    }
    const previous = dispatchingBody;
    dispatchingBody = true;
    try {
        for (const client of clients) {
            if (client.bodyChildList) {
                client.onMutations(records, false);
            }
            client.onRootListChange?.(records);
        }
    } finally {
        dispatchingBody = previous;
        flushReconfigure();
    }
}

let rootObserver: MutationObserver | undefined;
let bodyObserver: MutationObserver | undefined;

export function reconfigureRoots() {
    if (dispatchingRoot || dispatchingBody || reconfiguring) {
        pendingReconfigure = true;
        return;
    }
    reconfiguring = true;
    try {
        do {
            pendingReconfigure = false;
            if (!clients.size) {
                rootObserver?.disconnect();
                bodyObserver?.disconnect();
                observingFullBody = false;
                observingAttributes = false;
                observedRoots = [];
                return;
            }
            rootObserver ??= new MutationObserver(dispatchRoot);
            bodyObserver ??= new MutationObserver(dispatchBody);
            let fullBody = false;
            let attributes = false;
            let extraClass: string | undefined;
            for (const client of clients) {
                if (client.fullBody) {
                    fullBody = true;
                }
                if (client.attributes) {
                    attributes = true;
                }
                if (client.extraClass) {
                    extraClass = client.extraClass;
                }
            }
            const roots = appRoots(extraClass);
            if (roots[0] === document.body) {
                fullBody = true;
            }
            const nextTargets = fullBody ? [document.body] : roots;
            if (fullBody === observingFullBody && attributes === observingAttributes && sameRoots(observedRoots, nextTargets)) {
                continue;
            }
            dispatchRoot(rootObserver.takeRecords());
            dispatchBody(bodyObserver.takeRecords());
            if (pendingReconfigure) {
                continue;
            }
            rootObserver.disconnect();
            bodyObserver.disconnect();
            const options: MutationObserverInit = attributes
                ? { childList: true, subtree: true, attributes: true, attributeFilter: ["href", "data-key", "data-bvid"] }
                : { childList: true, subtree: true };
            observingFullBody = fullBody;
            observingAttributes = attributes;
            observedRoots = nextTargets;
            if (fullBody) {
                rootObserver.observe(document.body, options);
            } else {
                bodyObserver.observe(document.body, { childList: true });
                for (let i = 0; i < roots.length; i++) {
                    rootObserver.observe(roots[i]!, options);
                }
            }
        } while (pendingReconfigure);
    } finally {
        reconfiguring = false;
    }
}

export function subscribeRoots(client: RootObserverClient, signal: AbortSignal) {
    clients.add(client);
    reconfigureRoots();
    signal.addEventListener(
        "abort",
        () => {
            clients.delete(client);
            reconfigureRoots();
        },
        { once: true }
    );
}
