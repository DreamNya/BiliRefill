import { parseIdentity, type SummaryKey, type VideoIdentity } from "../../shared/identity";

function videoUrl(href: string, base?: string) {
    try {
        const url = new URL(href, base);
        return url.origin === "https://www.bilibili.com" ? url : null;
    } catch {
        return null;
    }
}

export function parseVideoLink(href: string, base?: string, cid: unknown = null): VideoIdentity | null {
    const url = videoUrl(href, base);
    return url && parseIdentity(url.pathname, url.searchParams.getAll("p"), cid);
}

// location.href 是绝对地址。导航预检和选集核对共用最近一次解析，选集状态仍需实时验证。
let lastPage: { href: string; identity: VideoIdentity | null } | undefined;
export function pageIdentity(href: string) {
    if (lastPage?.href !== href) {
        lastPage = { href, identity: parseVideoLink(href) };
    }
    return lastPage.identity;
}

// 列表地址仅用于展示。缺少 BV 时不能借用当前播放页的身份。
export function parseCardLink(href: string, base: string): SummaryKey | null {
    if (!/bv/i.test(href) || /^\s*[?#]/.test(href)) {
        return null;
    }
    const url = videoUrl(href, base);
    if (!url) {
        return null;
    }
    let path = url.pathname;
    if (/^\/(?:list\/[^/]+|watchlater(?:\/play)?|medialist\/play\/[^/]+)\/?$/.test(path)) {
        const ids = url.searchParams.getAll("bvid");
        if (ids.length !== 1 || !/^BV[a-z0-9]{10}$/i.test(ids[0] ?? "")) {
            return null;
        }
        path = "/video/" + ids[0];
    }
    const video = parseIdentity(path, url.searchParams.getAll("p"));
    if (!video) {
        return null;
    }
    return video.explicitPart ? { bvid: video.bvid, p: video.p } : { bvid: video.bvid };
}
