import { keyId, type SummaryKey } from "../shared/identity";
import type { Summary } from "../shared/history";
import type { Change } from "../shared/protocol";
import { isNavbarHistory, readCard, watchCards, type Card } from "./adapters/cards";
import type { HistoryClient } from "./history-client";
import { SummaryCache } from "./summary-cache";
import { bindDetails, markCover } from "./views";

type CardState = Card & {
    request: number;
    groupKey?: SummaryKey;
    linked?: Summary;
    summary?: Summary;
    versions?: Summary["versions"];
    view?: ReturnType<typeof markCover>;
    closeDetails?: () => void;
};

type PaintEntry = { node: HTMLElement; state: CardState; summary: Summary };
type PendingFetch = {
    node: HTMLElement;
    state: CardState;
    request: number;
    cachedMain?: Summary;
    cachedLinked?: Summary;
};

function sameCard(card: Card | null, previous: Card) {
    return card?.cover === previous.cover && card.key.bvid === previous.key.bvid && card.key.p === previous.key.p;
}

// 只在已知分 P 的版本连续时就地更新。增删分 P、导入或漏收通知都需要重新核对聚合结果。
export function advance(summary: Summary | undefined, change: Change) {
    const next = change.summary;
    if (
        !summary ||
        !next ||
        change.operation !== "save" ||
        next.partCount !== 1 ||
        next.key?.bvid !== change.bvid ||
        next.key?.p !== change.p ||
        !Array.isArray(next.versions) ||
        next.versions[0]?.revision !== change.revision
    ) {
        return undefined;
    }
    const previous = summary.versions.find(({ p }) => p === change.p);
    if (!previous || previous.revision + 1 !== change.revision) {
        return undefined;
    }
    if (summary.partCount === 1) {
        return { ...next, key: summary.key };
    }
    return {
        ...summary,
        updatedAt: Math.max(summary.updatedAt ?? 0, next.updatedAt ?? 0),
        versions: summary.versions.map((v) => (v === previous ? { p: change.p, revision: change.revision } : v)),
    };
}

function sameVersions(previous: CardState["versions"], next: Summary["versions"]) {
    if (!previous || previous.length !== next.length) {
        return false;
    }
    for (let i = 0; i < next.length; i++) {
        const a = previous[i]!;
        const b = next[i]!;
        if (a.p !== b.p || a.revision !== b.revision) {
            return false;
        }
    }
    return true;
}

export function startCards(client: HistoryClient, signal: AbortSignal) {
    const historyPage = location.hostname === "www.bilibili.com" && /^\/(?:account\/)?history(?:\/|$)/.test(location.pathname);
    const states = new WeakMap<HTMLElement, CardState>();
    const index = new Map<string, Set<HTMLElement>>();
    const dirty = new Set<HTMLElement>();
    const pending = new Set<HTMLElement>();
    const cache = new SummaryCache();
    let frame = 0;
    let rendering = false;

    function current(node: HTMLElement, state: CardState, base: string) {
        if (states.get(node) !== state) {
            return false;
        }
        return sameCard(readCard(node, base, state), state);
    }

    function clear(state: CardState) {
        state.closeDetails?.();
        state.closeDetails = undefined;
        state.view?.clear();
        state.view = undefined;
    }

    function removeState(node: HTMLElement, old: CardState) {
        if (old.view || old.closeDetails) {
            clear(old);
        }
        states.delete(node);
        pending.delete(node);
        const group = index.get(old.key.bvid);
        group?.delete(node);
        if (!group?.size) {
            index.delete(old.key.bvid);
        }
    }

    function syncCard(node: HTMLElement, base: string) {
        const old = states.get(node);
        const card = node.isConnected ? readCard(node, base, old) : null;
        const grouped = card?.key.p !== undefined && (historyPage || isNavbarHistory(node));
        if (old) {
            if (
                card &&
                sameCard(card, old) &&
                grouped === !!old.groupKey &&
                (!old.view || old.view.mark.parentElement === old.cover)
            ) {
                old.href = card.href;
                old.base = card.base;
                return;
            }
            removeState(node, old);
        }
        if (card) {
            let group = index.get(card.key.bvid);
            if (!group) {
                group = new Set<HTMLElement>();
                index.set(card.key.bvid, group);
            }
            group.add(node);
            const groupKey = grouped ? { bvid: card.key.bvid } : undefined;
            states.set(node, { ...card, groupKey, request: 0 });
            refresh(node);
        } else {
            untrack(node);
        }
    }

    function flushDirty() {
        if (!dirty.size) {
            return;
        }
        rendering = true;
        try {
            const base = document.baseURI;
            for (const node of dirty) {
                syncCard(node, base);
            }
            dirty.clear();
        } finally {
            rendering = false;
        }
    }

    function collectPending() {
        const batch: PendingFetch[] = [];
        const keys: SummaryKey[] = [];
        const ready: PaintEntry[] = [];
        for (const node of pending) {
            const state = states.get(node);
            if (!state) {
                pending.delete(node);
                continue;
            }
            if (!node.isConnected) {
                removeState(node, state);
                untrack(node);
                continue;
            }
            if (state.summary) {
                pending.delete(node);
                ready.push({ node, state, summary: state.summary });
                continue;
            }
            const mainKey = state.groupKey ?? state.key;
            const cachedMain = cache.get(mainKey);
            const cachedLinked = state.groupKey ? cache.get(state.key) : undefined;
            if (cachedMain === null || cachedLinked === null) {
                continue;
            }
            pending.delete(node);
            if (cachedMain && (!state.groupKey || cachedLinked)) {
                state.summary = cachedMain;
                state.linked = cachedLinked;
                ready.push({ node, state, summary: cachedMain });
                continue;
            }
            batch.push({ node, state, request: state.request, cachedMain, cachedLinked });
            // 历史页和顶栏历史按 BV 合并卡片，链接的 p 仍决定封面进度。同批查询可复用后台的 BV 范围读取。
            if (state.groupKey && !cachedMain) {
                keys.push(state.groupKey);
            }
            if (!state.groupKey || !cachedLinked) {
                keys.push(state.key);
            }
        }
        return { batch, keys, ready };
    }

    function applyFetched(batch: PendingFetch[], summaries: Map<string, Summary>) {
        const loaded: PaintEntry[] = [];
        const hidden = document.hidden;
        let retryDirty = false;
        for (let i = 0; i < batch.length; i++) {
            const { node, state, request, cachedMain, cachedLinked } = batch[i]!;
            if (state.request !== request || states.get(node) !== state) {
                continue;
            }
            const mainKey = state.groupKey ?? state.key;
            const summary = cachedMain ?? summaries.get(keyId(mainKey));
            state.linked = state.groupKey ? (cachedLinked ?? summaries.get(keyId(state.key))) : undefined;
            state.summary = state.groupKey && !state.linked ? undefined : summary;
            if (hidden || !summary || (state.groupKey && !state.linked)) {
                pending.add(node);
            } else if (dirty.has(node)) {
                pending.add(node);
                retryDirty = true;
            } else {
                loaded.push({ node, state, summary });
            }
        }
        if (retryDirty) {
            schedule();
        }
        paint(loaded);
    }

    async function render() {
        if (signal.aborted || document.hidden || (!pending.size && !dirty.size)) {
            frame = 0;
            return;
        }
        flushDirty();
        if (!pending.size) {
            frame = 0;
            return;
        }
        const { batch, keys, ready } = collectPending();
        frame = 0;
        paint(ready);
        if (!batch.length) {
            return;
        }
        const summaries = await cache.fetch(client, keys, signal);
        if (signal.aborted || summaries === null) {
            return;
        }
        applyFetched(batch, summaries);
    }

    function paint(batch: PaintEntry[]) {
        if (!batch.length) {
            return;
        }
        // 先集中读取样式，再写 DOM，避免长列表逐张强制重新排版。
        const base = document.baseURI;
        const changes = [];
        for (let i = 0; i < batch.length; i++) {
            const { node, state, summary } = batch[i]!;
            if (dirty.has(node)) {
                pending.add(node);
                schedule();
                continue;
            }
            if (sameVersions(state.versions, summary.versions)) {
                continue;
            }
            // 未观看且当前无角标时无需重复查询 DOM、清理或尝试生成角标。
            if (!summary.status && !state.view) {
                state.versions = summary.versions;
                continue;
            }
            if (!current(node, state, base)) {
                continue;
            }
            const style = summary.status ? getComputedStyle(state.cover) : null;
            changes.push({
                node,
                state,
                summary,
                position: style?.position === "static" || state.cover.classList.contains("bilirefill-cover"),
                inline: style?.display === "inline" || state.cover.classList.contains("bilirefill-inline"),
            });
        }
        for (let i = 0; i < changes.length; i++) {
            const { node, state, summary, position, inline } = changes[i]!;
            const hovered = state.view?.badge.matches(":hover") ?? false;
            if (state.view || state.closeDetails) {
                clear(state);
            }
            state.versions = summary.versions;
            state.view = markCover(state.cover, summary, position, inline, state.linked);
            if (summary.status === "multiple" && state.view) {
                state.closeDetails = bindDetails(state.view, state.cover, hovered, async () => {
                    const parts = await client.listParts(state.key.bvid);
                    if (signal.aborted) {
                        return null;
                    }
                    if (!parts.ok) {
                        console.warn(`[BiliRefill] 查询分 P 详情失败 (${parts.error.code}) ${parts.error.message}`);
                        return null;
                    }
                    return !document.hidden && sameVersions(state.versions, parts.data) && current(node, state, document.baseURI)
                        ? parts.data
                        : null;
                });
            }
        }
    }

    function schedule() {
        if (!frame && !rendering && !document.hidden && (pending.size || dirty.size)) {
            frame = requestAnimationFrame(() => void render());
        }
    }

    function refresh(node: HTMLElement, change?: Change) {
        const state = states.get(node);
        if (state) {
            if (!node.isConnected) {
                removeState(node, state);
                untrack(node);
                return;
            }
            state.summary = change && advance(state.summary, change);
            if (state.groupKey && state.summary && change && change.p === state.key.p) {
                state.linked = change.summary;
            }
            state.request++;
            pending.add(node);
            schedule();
        }
    }

    function update(node: HTMLElement, inside: boolean) {
        if (!inside) {
            dirty.delete(node);
            const old = states.get(node);
            if (old) {
                removeState(node, old);
            }
            return;
        }
        dirty.add(node);
        schedule();
    }

    const unsubscribe = client.subscribe(null, (change) => {
        if (change.operation === "import") {
            cache.clear();
            for (const group of index.values()) {
                group.forEach((node) => refresh(node));
            }
            return;
        }
        cache.invalidateBvid(change.bvid);
        for (const node of index.get(change.bvid) ?? []) {
            const state = states.get(node);
            if (state && (state.groupKey || state.key.p === undefined || state.key.p === change.p)) {
                refresh(node, change);
            }
        }
    });
    const restore = () => {
        if (document.hidden) {
            cancelAnimationFrame(frame);
            frame = 0;
        } else {
            schedule();
        }
    };
    document.addEventListener("visibilitychange", restore, { signal });
    window.addEventListener(
        "pageshow",
        (event) => {
            if (event.persisted) {
                cache.clear();
                for (const group of index.values()) {
                    group.forEach((node) => refresh(node));
                }
            }
        },
        { signal }
    );
    const untrack = watchCards(update, (node) => states.has(node) || dirty.has(node), signal);
    signal.addEventListener(
        "abort",
        () => {
            cancelAnimationFrame(frame);
            unsubscribe();
            for (const group of index.values()) {
                for (const node of group) {
                    const state = states.get(node);
                    if (state && (state.view || state.closeDetails)) {
                        clear(state);
                    }
                }
            }
            cache.clear();
            dirty.clear();
            pending.clear();
            index.clear();
        },
        { once: true }
    );
}
