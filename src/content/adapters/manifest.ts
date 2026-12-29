import { isObject, isPartKey, positive } from "../../shared/identity";
import { replyManifest, requestManifest } from "../manifest-events";

// 页面也能派发事件。只接受本次同步请求内的唯一字符串应答，再由导航核对地址和媒体源。
export function readManifest(includeCreator = false) {
    let payload: string | undefined;
    function receive(event: Event) {
        const data: unknown = event instanceof CustomEvent ? event.detail : null;
        payload = payload === undefined && typeof data === "string" && data.length <= (includeCreator ? 1024 : 128) ? data : "";
    }
    document.addEventListener(replyManifest, receive);
    try {
        document.dispatchEvent(new CustomEvent(requestManifest, { detail: includeCreator }));
    } finally {
        document.removeEventListener(replyManifest, receive);
    }
    if (!payload) {
        return null;
    }
    try {
        const data: unknown = JSON.parse(payload);
        if (isPartKey(data) && positive(data.cid)) {
            const owner = data.creator;
            const creator =
                includeCreator &&
                isObject(owner) &&
                positive(owner.mid) &&
                typeof owner.name === "string" &&
                owner.name.length <= 128
                    ? { mid: owner.mid, name: owner.name }
                    : undefined;
            return { bvid: data.bvid, cid: data.cid, p: data.p, creator };
        }
    } catch {
        // 格式不符的应答不能作为身份。
    }
    return null;
}
