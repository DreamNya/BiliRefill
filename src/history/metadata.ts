import { isObject, isSummaryKey, positive } from "../shared/identity";
import { cached, fresh, missingTTL, saveBatch } from "./cache";
import { rateLimited, request, reserveBatch } from "./network";

export type Video = {
    bvid: string;
    title: string;
    ownerName: string;
    ownerMid: number | null;
    pic: string;
    videos: number | null;
    duration: number | null;
    fetchedAt: number;
};

const endpoint = "https://api.bilibili.com/x/article/cards?ids=";
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const number = (value: unknown) => (positive(value) ? value : null);

export function coverURL(pic: unknown) {
    const value = text(pic);
    if (
        !/^(?:https?:)?\/\/i\d+\.hdslb\.com\/bfs\/(?:archive|ugc|new_dyn)\/[a-z\d_/-]+\.(?:jpe?g|png|webp)(?:@[^/?#]*)?$/i.test(
            value
        )
    ) {
        return "";
    }
    return value.replace(/^(?:https?:)?\/\//i, "https://").split("@")[0] + "@480w_270h_1c.webp";
}

export function parseCards(data: unknown, ids: string[]) {
    const videos = new Map<string, Video>();
    const missing = new Set(ids);
    if (!isObject(data)) {
        if (Array.isArray(data) && data.length === 0) {
            return { videos, missing };
        }
        throw new Error("视频资料格式无效");
    }
    for (const value of Object.values(data)) {
        if (!isObject(value) || typeof value.bvid !== "string" || !ids.includes(value.bvid)) {
            continue;
        }
        // 返回了 BV 但字段不可用时只做短暂冷却。
        missing.delete(value.bvid);
        const owner = isObject(value.owner) ? value.owner : {};
        const title = text(value.title);
        const pic = coverURL(value.pic);
        const ownerName = text(owner.name);
        if (!title && !pic && !ownerName) {
            continue;
        }
        videos.set(value.bvid, {
            bvid: value.bvid,
            title,
            pic,
            ownerName,
            ownerMid: number(owner.mid),
            videos: number(value.videos),
            duration: number(value.duration),
            fetchedAt: Date.now(),
        });
    }
    return { videos, missing };
}

type MissingVideo = { bvid: string; missing: true; fetchedAt: number };

export async function cachedVideo(bvid: string): Promise<Video | MissingVideo | undefined> {
    const response = await cached("metadata", endpoint + bvid);
    if (!response) {
        return;
    }
    const data: unknown = await response.json().catch(() => null);
    if (!isObject(data) || data.bvid !== bvid || typeof data.fetchedAt !== "number") {
        return;
    }
    if (!fresh(data.fetchedAt, Date.now(), data.missing === true ? missingTTL : undefined)) {
        return;
    }
    if (data.missing === true) {
        return { bvid, missing: true, fetchedAt: data.fetchedAt };
    }
    return {
        bvid,
        title: text(data.title),
        pic: coverURL(data.pic),
        ownerName: text(data.ownerName),
        ownerMid: number(data.ownerMid),
        videos: number(data.videos),
        duration: number(data.duration),
        fetchedAt: data.fetchedAt,
    };
}

export async function fetchCards(ids: string[], signal: AbortSignal, epoch: string | null) {
    if (!ids.length || ids.length > 10 || !ids.every((bvid) => isSummaryKey({ bvid }))) {
        throw new Error("无效的视频资料请求");
    }
    // 提前预留冷却，关闭标签页时即使 finally 未执行也不会立即补发。
    reserveBatch();
    let result: ReturnType<typeof parseCards>;
    try {
        const response = await request(endpoint + ids.join(","), signal);
        const json: unknown = await response.json();
        if (!isObject(json)) {
            throw new Error("视频资料格式无效");
        }
        if ([-412, -352, -799, -509, 412, 429].includes(Number(json.code))) {
            rateLimited(response);
        }
        if (json.code !== 0) {
            throw new Error("未能获取视频资料");
        }
        result = parseCards(json.data, ids);
    } finally {
        reserveBatch();
    }
    const entries: (Video | MissingVideo)[] = [...result.videos.values()];
    for (const bvid of result.missing) {
        entries.push({ bvid, missing: true, fetchedAt: Date.now() });
    }
    await saveBatch(
        "metadata",
        entries.map((video) => ({
            key: endpoint + video.bvid,
            missing: "missing" in video,
            body: new Blob([JSON.stringify(video)], { type: "application/json" }),
        })),
        epoch,
        signal
    );
    return result;
}
