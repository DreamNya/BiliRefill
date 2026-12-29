import {
    extensionUI,
    playerSilentNoise,
    reconfigureRoots,
    subscribeRoots,
    timeClass,
    type RootObserverClient,
} from "./mutations";
import { appRoots, hasAppRoot } from "./roots";
import { pageIdentity } from "./video-link";

const mainVideo = ".bpx-docker-major .bpx-player-video-wrap > video";
const playerSelector = ".bpx-player-video-wrap, .video-pod__list";
const item = ".video-pod__item";
const playerNoise = extensionUI + ", " + playerSilentNoise + ", .custom-navbar, .bpx-player-control-wrap, .bpx-player-ctrl-wrap";

export function findPlayer() {
    const videos = document.querySelectorAll<HTMLVideoElement>(mainVideo);
    return videos.length === 1 ? (videos[0] ?? null) : null;
}

// 侧栏可能先于或晚于播放器更新。选集序号只用于否决不一致的地址，CID 取自主播放器。
function validateList(list: Element) {
    const items = list.querySelectorAll(item);
    const active = new Set<Element>();
    const keys = new Set<string>();
    for (const [index, entry] of items.entries()) {
        const key = entry.getAttribute("data-key");
        const position = entry.getAttribute("aria-posinset");
        const count = entry.getAttribute("aria-setsize");
        if (!key || keys.has(key) || (position && Number(position) !== index + 1) || (count && Number(count) !== items.length)) {
            return null;
        }
        keys.add(key);
        if (entry.classList.contains("active")) {
            active.add(entry);
        }
    }
    return { items, active };
}

function containsItem(nodes: NodeList) {
    const count = nodes.length;
    if (count === 0 || (count === 1 && !(nodes[0] instanceof Element))) {
        return false;
    }
    for (let i = 0; i < count; i++) {
        const node = nodes[i];
        if (
            node instanceof Element &&
            (node.classList.contains("video-pod__item") || (node.firstElementChild && node.querySelector(item)))
        ) {
            return true;
        }
    }
    return false;
}

function containsPlayer(nodes: NodeList, parent: Element) {
    if (parent === document.body && hasAppRoot(nodes)) {
        return true;
    }
    const count = nodes.length;
    const inWrap = parent.classList.contains("bpx-player-video-wrap");
    for (let i = 0; i < count; i++) {
        const node = nodes[i];
        if (!(node instanceof Element)) {
            continue;
        }
        // 预览视频不是主播放器。移除的 video 已经没有父节点，需检查变更发生的容器。
        if (node instanceof HTMLVideoElement && inWrap) {
            return true;
        }
        if (node instanceof HTMLAnchorElement) {
            continue;
        }
        if (node.matches(playerSelector)) {
            return true;
        }
        if (node.firstElementChild && !node.matches(extensionUI) && node.querySelector(playerSelector)) {
            return true;
        }
    }
    return false;
}

export function watchPlayer(check: () => void, signal: AbortSignal) {
    const lists = document.getElementsByClassName("video-pod__list multip");
    let paths: WeakSet<Element> | undefined;
    let list: Element | undefined;
    // undefined 表示待校验，null 表示已校验但结构不可信。
    let cached: ReturnType<typeof validateList> | undefined;

    function rememberPath(node: Element | null | undefined) {
        if (!paths) {
            return;
        }
        while (node && !paths.has(node)) {
            paths.add(node);
            node = node.parentElement;
        }
    }

    function updateSelection(records: MutationRecord[]) {
        let changed = false;
        for (const record of records) {
            const target = record.target;
            if (!(target instanceof Element)) {
                continue;
            }
            if (record.type === "childList") {
                if (!containsItem(record.addedNodes) && !containsItem(record.removedNodes)) {
                    continue;
                }
            } else if (record.attributeName === "class") {
                const old = record.oldValue ?? "";
                const isItem = target.classList.contains("video-pod__item");
                if (isItem === /(?:^|\s)video-pod__item(?:\s|$)/.test(old)) {
                    const active = target.classList.contains("active");
                    if (!isItem || active === /(?:^|\s)active(?:\s|$)/.test(old)) {
                        continue;
                    }
                    if (active) {
                        cached?.active.add(target);
                    } else {
                        cached?.active.delete(target);
                    }
                    changed = true;
                    continue;
                }
            } else if (
                !record.attributeName ||
                !target.classList.contains("video-pod__item") ||
                target.getAttribute(record.attributeName) === record.oldValue
            ) {
                continue;
            }
            cached = undefined;
            return true;
        }
        return changed;
    }

    const selection = new MutationObserver((records) => {
        if (updateSelection(records)) {
            check();
        }
    });

    const podObserver = new MutationObserver((records) => {
        for (let i = 0; i < records.length; i++) {
            const record = records[i]!;
            const target = record.target;
            if (
                target instanceof Element &&
                (!target.classList.contains("video-pod__list") ||
                    target.classList.contains("multip") !== /(?:^|\s)multip(?:\s|$)/.test(record.oldValue ?? ""))
            ) {
                mount();
                check();
                return;
            }
        }
    });

    function observeList() {
        const next = lists.length === 1 ? lists[0] : undefined;
        if (next === list) {
            return;
        }
        selection.disconnect();
        list = next;
        cached = undefined;
        if (list) {
            // 同步读取可能先于结构观察器发现新选集。
            rememberPath(list);
            selection.observe(list, {
                subtree: true,
                childList: true,
                attributeOldValue: true,
                attributeFilter: ["class", "data-key", "aria-posinset", "aria-setsize"],
            });
        }
    }

    function readIdentity(href = location.href) {
        const identity = pageIdentity(href);
        observeList();
        if (!identity || lists.length > 1) {
            return null;
        }
        let partTitle = null;
        if (list) {
            // 同一任务内 pushState 或媒体事件可能早于观察器回调。
            updateSelection(selection.takeRecords());
            if (cached === undefined) {
                cached = validateList(list);
            }
            const selected = cached?.items[identity.p - 1];
            if (!selected || !cached || cached.active.size !== 1 || !cached.active.has(selected)) {
                return null;
            }
            partTitle = selected.querySelector(".title")?.textContent?.trim() || null;
        }
        return { bvid: identity.bvid, p: identity.p, partTitle, title: document.title.trim() || null };
    }

    const client: RootObserverClient = {
        bodyChildList: true,
        fullBody: false,
        onMutations(records) {
            let lastIgnored: Element | undefined;
            let lastAllowed: Element | undefined;
            for (let r = 0; r < records.length; r++) {
                const record = records[r]!;
                if (record.type !== "childList") {
                    continue;
                }
                const target = record.target;
                if (!(target instanceof Element) || target.classList.contains(timeClass)) {
                    continue;
                }
                const removedNodes = record.removedNodes;
                const removedCount = removedNodes.length;
                if (removedCount > 1 || (removedCount === 1 && removedNodes[0] instanceof Element)) {
                    if (paths) {
                        // 删除节点只有在父容器本身位于主视频/选集的祖先路径上时才可能影响结构。
                        if (paths.has(target)) {
                            for (let i = 0; i < removedCount; i++) {
                                const node = removedNodes[i];
                                if (node instanceof Element && paths.has(node)) {
                                    mount();
                                    check();
                                    return;
                                }
                            }
                        }
                    } else if (containsPlayer(removedNodes, target)) {
                        mount();
                        check();
                        return;
                    }
                }
                const addedNodes = record.addedNodes;
                const addedCount = addedNodes.length;
                if (addedCount > 1 || (addedCount === 1 && addedNodes[0] instanceof Element)) {
                    if (target === lastIgnored) {
                        continue;
                    }
                    if (target !== lastAllowed) {
                        if (target.closest(playerNoise)) {
                            lastIgnored = target;
                            continue;
                        }
                        lastAllowed = target;
                    }
                    if (containsPlayer(addedNodes, target)) {
                        mount();
                        check();
                        return;
                    }
                }
            }
        },
    };

    function mount(initial = false) {
        podObserver.disconnect();
        const roots = appRoots();
        const pods = document.getElementsByClassName("video-pod__list");
        const videos = document.querySelectorAll<HTMLVideoElement>(mainVideo);
        const video = videos.length === 1 ? videos[0] : undefined;
        // 只为唯一主视频记录路径。新增子树及主视频尚未确定时仍需完整发现。
        paths = video ? new WeakSet() : undefined;
        if (video) {
            rememberPath(video);
        }
        observeList();
        const inside = (node: Element) => {
            for (let i = 0; i < roots.length; i++) {
                if (roots[i]!.contains(node)) {
                    return true;
                }
            }
            return false;
        };
        // 主播放器未挂载或分散在应用外时保留全页发现能力。
        const nextFullBody =
            roots[0] === document.body || !videos.length || !Array.from(videos).every(inside) || !Array.from(pods).every(inside);
        if (initial) {
            client.fullBody = nextFullBody;
            subscribeRoots(client, signal);
        } else {
            client.fullBody = nextFullBody;
            reconfigureRoots();
        }
        for (const pod of pods) {
            rememberPath(pod);
            podObserver.observe(pod, { attributeFilter: ["class"], attributeOldValue: true });
        }
    }
    mount(true);
    signal.addEventListener(
        "abort",
        () => {
            podObserver.disconnect();
            selection.disconnect();
        },
        { once: true }
    );
    return readIdentity;
}
