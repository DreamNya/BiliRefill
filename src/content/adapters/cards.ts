import { isSummaryKey, type SummaryKey } from "../../shared/identity";
import {
    cardIgnoredTarget,
    extensionUI,
    reconfigureRoots,
    subscribeRoots,
    timeClass,
    type RootObserverClient,
} from "./mutations";
import { appRoots, hasAppRoot } from "./roots";
import { parseCardLink } from "./video-link";

// Bilibili Evolved 将自定义顶栏挂在站点应用旁边，四个浮层都在顶栏内延迟渲染。
const navbar = "custom-navbar";
const playlist = ".action-list-item-wrap";
const ending = ".bpx-player-ending-related-item";
const special = playlist + ", " + ending;
// 与 parseCardLink 的 BV 预检一致。克隆标记独立匹配，链接失效或标记挂在链接外时也能清理。
const candidate = 'a[href*="bv" i], ' + special;
const descendants = candidate + ", .bilirefill-mark";
const liveMarks = new WeakMap<Element, Element>();
const coverSelector =
    ".bili-dyn-card-video__cover, .bpx-player-ending-related-item-img, .bili-cover-card__thumbnail, .rcmd-cover-img";
const cardLeaf = "a, img, picture, .cover, .bili-video-card__image--wrap, " + special + ", " + coverSelector;

// 分区、空间和热门的预览与“稍后播放”在封面链接外，标记也挂到这个共同父节点。
function coverLink(parent: Element) {
    if (parent.classList.contains("bili-video-card__cover")) {
        return parent.tagName === "DIV" ? parent.querySelector<HTMLAnchorElement>(":scope > a.bili-cover-card") : null;
    }
    if (parent.classList.contains("video-card__content") && parent.parentElement?.classList.contains("video-card")) {
        return parent.querySelector<HTMLAnchorElement>(":scope > a");
    }
    return null;
}

function outerCover(node: HTMLElement) {
    const parent = node.parentElement;
    if (!parent) {
        return null;
    }
    return (parent.classList.contains("bili-video-card__cover") || parent.classList.contains("video-card__content")) &&
        coverLink(parent) === node
        ? parent
        : null;
}

// 同层重叠时让“稍后播放”优先接收点击。按钮还未挂载时追加到封面末尾。
export function insertMark(cover: HTMLElement, mark: HTMLElement) {
    const later = cover.querySelector(":scope > :is(.bili-watch-later--wrap, .bili-card-watch-later, .watch-later)");
    liveMarks.set(cover, mark);
    cover.insertBefore(mark, later);
    return () => {
        liveMarks.delete(cover);
        mark.remove();
        cover.classList.remove("bilirefill-cover", "bilirefill-inline");
    };
}

// 移动原卡片时保留标记和监听器，cloneNode(true) 复制的标记没有登记。
function clearClone(mark: Element) {
    const cover = mark.parentElement;
    if (!cover || liveMarks.get(cover) === mark) {
        return;
    }
    mark.remove();
    if (!liveMarks.has(cover)) {
        cover.classList.remove("bilirefill-cover", "bilirefill-inline");
    }
}

// 图片本身是替换元素，标签应挂到能覆盖整张图片的容器上。
function findCover(link: HTMLAnchorElement) {
    const cover = link.querySelector<HTMLElement>(coverSelector);
    if (cover && !(cover instanceof HTMLImageElement)) {
        return outerCover(link) ?? cover;
    }
    const image = link.querySelector("picture, img");
    if (!image || image.closest(".bili-avatar, .b-avatar, .avatar, .face")) {
        return null;
    }
    // 首页和搜索的按钮在链接内，避开可能随预览替换的图片子树。
    return outerCover(link) ?? link.querySelector<HTMLElement>(".bili-video-card__image--wrap") ?? image.parentElement;
}

export type Card = { key: SummaryKey; cover: HTMLElement; href?: string; base?: string };

export function isNavbarHistory(node: HTMLElement) {
    return node.matches(".custom-navbar-history-list .history-cover-container");
}

export function navbarItem(node: HTMLElement) {
    return node.closest<HTMLElement>(".custom-navbar .custom-navbar-item");
}

export function readCard(node: HTMLElement, base: string, previous?: Card): Card | null {
    if (!node.isConnected) {
        return null;
    }
    const href = node instanceof HTMLAnchorElement ? node.getAttribute("href") : null;
    if (node instanceof HTMLAnchorElement && href !== null) {
        if (!href) {
            return null;
        }
        // 相对链接还依赖页面基址。站点可以单独替换封面，不能复用上次的 DOM 查询结果。
        const key = previous?.href === href && previous.base === base ? previous.key : parseCardLink(href, base);
        const cover = key && findCover(node);
        return cover ? { key, cover, href, base } : null;
    }
    // 只信任已知卡片上的完整 BV，不把选集 data-key、数字 aid 或封面文件名当作 BV。
    if (!node.matches(special) || node.querySelector("a[href]")) {
        return null;
    }
    const inList = node.matches(playlist);
    const key = { bvid: inList ? node.dataset.key : node.dataset.bvid };
    const cover = node.querySelector<HTMLElement>(inList ? ".action-list-item .cover" : ".bpx-player-ending-related-item-img");
    return isSummaryKey(key) && cover && !(cover instanceof HTMLImageElement) ? { key, cover } : null;
}

function collectAdded(root: Element, nodes: Set<HTMLElement> | undefined) {
    if (root instanceof HTMLElement && root.matches(candidate)) {
        (nodes ??= new Set()).add(root);
    }
    const found = root.querySelectorAll<HTMLElement>(descendants);
    for (let i = 0; i < found.length; i++) {
        const item = found[i]!;
        if (!(item instanceof HTMLAnchorElement) && item.classList.contains("bilirefill-mark")) {
            clearClone(item);
        } else if (item.firstElementChild) {
            (nodes ??= new Set()).add(item);
        }
    }
    return nodes;
}

// 记录当前活跃的已追踪卡片及其祖先路径，删除无关容器时可 O(1) 跳过，命中后仅沿 paths 剪枝遍历。
export class CardPathIndex {
    private readonly active = new Set<HTMLElement>();
    readonly paths = new WeakSet<Element>();

    has(node: HTMLElement) {
        return this.active.has(node);
    }

    add(node: HTMLElement, stopAt: Element | null = typeof document !== "undefined" ? document.body : null) {
        this.active.add(node);
        for (let current: Element | null = node; current; current = current.parentElement) {
            this.paths.add(current);
            if (current === stopAt) {
                break;
            }
        }
    }

    delete(node: HTMLElement) {
        this.active.delete(node);
    }

    clear() {
        this.active.clear();
    }

    onPath(node: Element) {
        return this.active.size > 0 && this.paths.has(node);
    }

    collectRemoved(root: Element, nodes: Set<HTMLElement> | undefined) {
        const stack: Element[] = [root];
        while (stack.length) {
            const current = stack.pop()!;
            if (current instanceof HTMLElement && this.active.has(current)) {
                (nodes ??= new Set()).add(current);
            }
            for (let child = current.firstElementChild; child; child = child.nextElementSibling) {
                if (this.paths.has(child)) {
                    stack.push(child);
                }
            }
        }
        return nodes;
    }

    collectRemovedNodes(target: Element, removedNodes: ArrayLike<Node>, nodes: Set<HTMLElement> | undefined) {
        if (!this.onPath(target)) {
            return nodes;
        }
        for (let i = 0; i < removedNodes.length; i++) {
            const node = removedNodes[i];
            if (node instanceof Element && this.paths.has(node)) {
                nodes = this.collectRemoved(node, nodes);
            }
        }
        return nodes;
    }

    pruneOutside(
        insideRoots: (node: Node) => boolean,
        hasState: (node: HTMLElement) => boolean,
        nodes: Set<HTMLElement> | undefined
    ) {
        if (!this.active.size) {
            return nodes;
        }
        for (const node of this.active) {
            if (!insideRoots(node)) {
                (nodes ??= new Set()).add(node);
            } else if (!hasState(node)) {
                this.active.delete(node);
            }
        }
        return nodes;
    }
}

export function watchCards(
    update: (node: HTMLElement, inside: boolean, base: string) => void,
    hasState: (node: HTMLElement) => boolean,
    signal: AbortSignal
) {
    let roots = appRoots(navbar);
    const tracked = new CardPathIndex();

    function insideRoots(node: Node) {
        if (!node.isConnected) {
            return false;
        }
        for (let i = 0; i < roots.length; i++) {
            if (roots[i]!.contains(node)) {
                return true;
            }
        }
        return false;
    }

    function process(nodes: Set<HTMLElement>) {
        const base = document.baseURI;
        for (const node of nodes) {
            const inside = insideRoots(node);
            if (!inside && !tracked.has(node) && !hasState(node)) {
                continue;
            }
            update(node, inside, base);
            if (inside && hasState(node)) {
                tracked.add(node);
            } else {
                tracked.delete(node);
            }
        }
    }

    function collectTargetCards(target: Element, affected: Set<HTMLElement> | undefined) {
        // 延迟封面和 href 变化也要筛选。已有状态的链接即使失效或清空也必须交给 update 回收。
        const link =
            target.closest("a") ??
            (target.classList.contains("bili-video-card__cover") || target.classList.contains("video-card__content")
                ? coverLink(target)
                : null);
        if (link instanceof HTMLAnchorElement && (hasState(link) || (link.firstElementChild && link.matches(candidate)))) {
            (affected ??= new Set()).add(link);
        }
        // 特殊条目内即使插入普通链接，也会改变 readCard 对 data-key / data-bvid 的判断。
        const card = target.closest<HTMLElement>(special);
        if (card) {
            (affected ??= new Set()).add(card);
        }
        return affected;
    }

    function processChildList(
        record: MutationRecord,
        target: Element,
        isIgnored: (target: Element) => boolean,
        affected: Set<HTMLElement> | undefined
    ) {
        if (target.classList.contains(timeClass)) {
            return affected;
        }
        const addedNodes = record.addedNodes;
        const removedNodes = record.removedNodes;
        const addedCount = addedNodes.length;
        const removedCount = removedNodes.length;
        const hasAdded = addedCount > 1 || (addedCount === 1 && addedNodes[0] instanceof Element);
        const hasRemoved = removedCount > 1 || (removedCount === 1 && removedNodes[0] instanceof Element);
        if (!hasAdded && !hasRemoved) {
            return affected;
        }
        if (isIgnored(target)) {
            // 容器先清空再移除（或处于隔离区域）时，target 已不在当前根节点内，但 removedNodes 仍握有失联卡片。
            return hasRemoved ? tracked.collectRemovedNodes(target, removedNodes, affected) : affected;
        }
        let targetChanged = false;
        let addedChanged = false;
        if (hasAdded) {
            for (let i = 0; i < addedCount; i++) {
                const node = addedNodes[i];
                if (!(node instanceof Element)) {
                    continue;
                }
                if (node.classList.contains("bilirefill-mark")) {
                    clearClone(node);
                } else if (node.firstElementChild) {
                    if (!node.matches(extensionUI)) {
                        addedChanged = true;
                        affected = collectAdded(node, affected);
                    }
                } else if (node.matches(cardLeaf)) {
                    addedChanged = true;
                }
            }
        }
        if (hasRemoved) {
            const parentOnPath = tracked.onPath(target);
            for (let i = 0; i < removedCount; i++) {
                const node = removedNodes[i];
                if (!(node instanceof Element)) {
                    continue;
                }
                if (node.classList.contains("bilirefill-mark")) {
                    if (liveMarks.get(target) === node) {
                        targetChanged = true;
                    }
                    continue;
                }
                if (parentOnPath && tracked.paths.has(node)) {
                    affected = tracked.collectRemoved(node, affected);
                }
                if (!targetChanged && !addedChanged && (node.firstElementChild || node.matches(cardLeaf))) {
                    targetChanged = true;
                }
            }
        }
        return addedChanged || targetChanged ? collectTargetCards(target, affected) : affected;
    }

    function processAttribute(
        record: MutationRecord,
        target: Element,
        isIgnored: (target: Element) => boolean,
        affected: Set<HTMLElement> | undefined
    ) {
        if ((record.attributeName !== "href" && !target.matches(special)) || isIgnored(target)) {
            return affected;
        }
        return collectTargetCards(target, affected);
    }

    function onMutations(records: MutationRecord[], fullBody: boolean) {
        let affected: Set<HTMLElement> | undefined;
        let lastIgnored: Element | undefined;
        let lastAllowed: Element | undefined;
        const checkRootBounds = fullBody && roots[0] !== document.body;

        const isIgnored = (target: Element) => {
            if (target === lastIgnored) {
                return true;
            }
            if (target === lastAllowed) {
                return false;
            }
            if ((checkRootBounds && !insideRoots(target)) || target.closest(cardIgnoredTarget)) {
                lastIgnored = target;
                return true;
            }
            lastAllowed = target;
            return false;
        };

        for (let r = 0; r < records.length; r++) {
            const record = records[r]!;
            const target = record.target;
            if (!(target instanceof Element)) {
                continue;
            }
            affected =
                record.type === "childList"
                    ? processChildList(record, target, isIgnored, affected)
                    : processAttribute(record, target, isIgnored, affected);
        }
        if (affected?.size) {
            process(affected);
        }
    }

    function mount(previous: HTMLElement[]) {
        let nodes: Set<HTMLElement> | undefined;
        if (previous.length) {
            nodes = tracked.pruneOutside(insideRoots, hasState, nodes);
        }
        for (let i = 0; i < roots.length; i++) {
            const root = roots[i]!;
            if (!previous.includes(root) && root.firstElementChild) {
                nodes = collectAdded(root, nodes);
            }
        }
        if (nodes?.size) {
            process(nodes);
        }
    }

    const client: RootObserverClient = {
        extraClass: navbar,
        attributes: true,
        removalPaths: tracked.paths,
        fullBody: false,
        onMutations,
        onRootListChange(records) {
            let changed = false;
            for (let i = 0; i < records.length; i++) {
                const record = records[i]!;
                if (hasAppRoot(record.addedNodes, navbar) || hasAppRoot(record.removedNodes, navbar)) {
                    changed = true;
                    break;
                }
            }
            if (!changed) {
                return;
            }
            const previous = roots;
            roots = appRoots(navbar);
            reconfigureRoots();
            mount(previous);
        },
    };
    subscribeRoots(client, signal);
    mount([]);
    signal.addEventListener("abort", () => tracked.clear(), { once: true });
    return (node: HTMLElement) => {
        tracked.delete(node);
    };
}
