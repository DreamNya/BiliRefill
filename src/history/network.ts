import { mediaPermission } from "../firefox";

export const hosts = { origins: ["https://api.bilibili.com/*", "https://*.hdslb.com/*"] };
const nextKey = "bilirefill:cards-next";
export const blockedKey = "bilirefill:network-paused";
const interval = 3000;
export const onlineKey = "bilirefill:firefox-online";

export async function canLoadMedia() {
    if (localStorage.getItem(onlineKey) !== "1") {
        return false;
    }
    const granted = await chrome.permissions.contains(mediaPermission(hosts)).catch(() => false);
    return granted && localStorage.getItem(onlineKey) === "1";
}

export function nextBatch() {
    return Number(localStorage.getItem(nextKey)) || 0;
}

export function reserveBatch() {
    localStorage.setItem(nextKey, String(Date.now() + interval));
}

export function pausedUntil() {
    return Number(localStorage.getItem(blockedKey)) || 0;
}

export function retryTime(header: string | null, now = Date.now()) {
    if (header) {
        const date = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
        if (Number.isFinite(date) && date > now) {
            return date;
        }
    }
    return now + 60000;
}

export function rateLimited(response: Response): never {
    const until = retryTime(response.headers.get("Retry-After"));
    localStorage.setItem(blockedKey, String(Math.max(until, pausedUntil())));
    throw new Error("请求受限");
}

export async function request(url: string, signal: AbortSignal) {
    if (__FIREFOX__ && !(await canLoadMedia())) {
        throw new Error("未授权联网加载资料和封面");
    }
    const response = await fetch(url, {
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (response.status === 429 || response.status === 412 || (response.headers.has("Retry-After") && !response.ok)) {
        rateLimited(response);
    }
    if (!response.ok) {
        throw new Error("请求失败");
    }
    return response;
}
