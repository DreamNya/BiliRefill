import { setTooltip } from "../content/popover";
import { fresh, freshCover } from "./cache";
import type { Video } from "./metadata";

type Visible = (cover: HTMLElement) => boolean;
type Applied = WeakMap<HTMLElement, Video>;

// 已展示且仍有效的资料不再读缓存。图片缺失时复用资料，同 BV 新露出的卡片也能一起更新。
export function collectVisible(
    container: HTMLElement,
    visible: Visible,
    applied: Applied,
    failed: ReadonlyMap<string, { until: number }>
) {
    const cards = new Map<string, HTMLElement[]>();
    const reused = new Map<string, Video>();
    const now = Date.now();
    for (const cover of container.querySelectorAll<HTMLElement>(".cover")) {
        if (!visible(cover)) {
            continue;
        }
        const id = cover.closest<HTMLElement>(".card")!.dataset.bvid!;
        const previous = applied.get(cover);
        let image = cover.querySelector("img");
        if (image?.dataset.cachedAt && !freshCover(Number(image.dataset.cachedAt), now)) {
            image.remove();
            image = null;
        }
        if (previous?.bvid === id && fresh(previous.fetchedAt, now)) {
            if (!previous.pic || image) {
                continue;
            }
            const failure = failed.get(previous.pic);
            if (!failure) {
                reused.set(id, previous);
            } else if (failure.until > now) {
                continue;
            } else {
                // 封面下载或解码失败后，冷却到期再核对资料，避免一直沿用失效地址。
                applied.delete(cover);
            }
        }
        cards.set(id, [...(cards.get(id) ?? []), cover]);
    }
    const pending = new Set(cards.keys());
    for (const id of reused.keys()) {
        pending.delete(id);
    }
    return { cards, pending, reused: [...reused.values()] };
}

export function updateCards(cards: Map<string, HTMLElement[]>, videos: Video[], visible: Visible, applied: Applied) {
    const pictures = new Map<string, HTMLElement[]>();
    // 先批量读取布局，再改动 DOM。
    const batch = videos.map((video) => ({ video, covers: cards.get(video.bvid)!.filter(visible) }));
    for (const { video, covers } of batch) {
        for (const cover of covers) {
            const previous = applied.get(cover);
            if (previous !== video) {
                fillCard(cover.closest<HTMLElement>(".card")!, video);
                applied.set(cover, video);
            }
            let image = cover.querySelector("img");
            if (image && image.dataset.coverUrl !== video.pic) {
                image.remove();
                image = null;
            }
            if (video.pic && !image) {
                pictures.set(video.pic, [...(pictures.get(video.pic) ?? []), cover]);
            }
        }
    }
    return pictures;
}

export function restoreExpired(cards: Map<string, HTMLElement[]>, applied: Applied) {
    const now = Date.now();
    for (const covers of cards.values()) {
        for (const cover of covers) {
            const previous = applied.get(cover);
            if (!previous || fresh(previous.fetchedAt, now)) {
                continue;
            }
            applied.delete(cover);
            const card = cover.closest<HTMLElement>(".card");
            const label = card?.querySelector<HTMLElement>(".title");
            if (label?.dataset.remote) {
                delete label.dataset.remote;
                if (label.dataset.local !== undefined) {
                    label.textContent = label.dataset.local;
                }
            }
            const owner = card?.querySelector(".owner");
            if (owner) {
                const fallback = document.createElement("span");
                fallback.className = "name";
                fallback.textContent = "暂无 UP 主信息";
                owner.replaceChildren(fallback);
            }
        }
    }
}

function fillCard(card: HTMLElement, video: Video) {
    if (video.title) {
        const label = card.querySelector<HTMLElement>(".title")!;
        if (!label.dataset.remote) {
            label.dataset.remote = "true";
        }
        if (label.textContent !== video.title) {
            label.textContent = video.title;
        }
    }
    if (video.ownerName) {
        const owner = card.querySelector(".owner")!;
        const previous = owner.firstElementChild;
        const href = video.ownerMid ? "https://space.bilibili.com/" + video.ownerMid : null;
        if (
            previous?.textContent === video.ownerName &&
            previous.matches(href ? "a" : "span") &&
            previous.getAttribute("href") === href
        ) {
            return;
        }
        const label = document.createElement(href ? "a" : "span");
        if (label instanceof HTMLAnchorElement) {
            label.href = href!;
            label.target = "_blank";
            label.rel = "noopener";
        }
        label.className = "name";
        label.textContent = video.ownerName;
        setTooltip(label);
        owner.replaceChildren(label);
    }
}
