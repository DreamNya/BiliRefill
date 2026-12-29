import { replyManifest, requestManifest } from "./manifest-events";

type Player = { getManifest?(): { bvid: unknown; aid?: unknown; cid: unknown; p: unknown } | undefined };

type VideoData = { bvid?: unknown; aid?: unknown; owner?: { mid?: unknown; name?: unknown } };
type App = Element & { __vue__?: { $store?: { state?: { videoData?: VideoData } } } };

function readCreator(bvid: string, aid: unknown) {
    try {
        // SPA 切换后初始状态可能停留在旧 BV。只从同一份视频详情中读取 BV 和作者。
        const app = document.getElementById("app") as App | null;
        const data =
            app?.__vue__?.$store?.state?.videoData ??
            (window as Window & { __INITIAL_STATE__?: { videoData?: VideoData } }).__INITIAL_STATE__?.videoData;
        if (data?.bvid !== bvid || (aid !== undefined && data.aid !== undefined && data.aid !== aid)) {
            return;
        }
        const { mid, name } = data.owner ?? {};
        if (typeof mid === "number" && typeof name === "string") {
            return { mid, name: name.trim().slice(0, 128) };
        }
    } catch {
        // 作者数据暂不可用时仍返回播放器身份，不能阻塞观看历史。
    }
    return undefined;
}

// 唯一运行在 MAIN 的入口。不传递播放器对象、播放地址或其他页面数据。
document.addEventListener(requestManifest, (event) => {
    try {
        const manifest = (window as Window & { player?: Player }).player?.getManifest?.();
        if (!manifest) {
            return;
        }
        const { bvid, cid, p } = manifest;
        if (typeof bvid === "string" && typeof cid === "number" && typeof p === "number") {
            const creator = event instanceof CustomEvent && event.detail === true ? readCreator(bvid, manifest.aid) : undefined;
            document.dispatchEvent(new CustomEvent(replyManifest, { detail: JSON.stringify({ bvid, cid, p, creator }) }));
        }
    } catch {
        // 播放器尚未就绪或正在销毁，交由隔离环境稍后重试。
    }
});
