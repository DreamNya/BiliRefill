import {
    creatorDefaults,
    type CreatorSettings,
    type Creator,
    type CreatorMessage,
    type Preference,
    type PreferenceChange,
} from "../shared/creator-preferences";
import { keyId } from "../shared/identity";
import { pageIdentity } from "./adapters/video-link";
import { readManifest } from "./adapters/manifest";
import { watchRate, watchSubtitles } from "./adapters/player-preferences";
import { watchCreatorSettings } from "./creator-settings";

function report(error: unknown) {
    console.warn("[BiliRefill] UP 主偏好暂时不可用", error);
}

async function request(message: CreatorMessage): Promise<Preference | null> {
    const reply = await chrome.runtime.sendMessage(message);
    if (!reply?.ok) {
        throw new Error(reply?.error?.message ?? "后台通信失败");
    }
    return reply.data;
}

type Media = { video: HTMLVideoElement; id: string; source: string; cid: number; creator?: Creator };
function currentPage({ video, id, source }: Media) {
    const page = pageIdentity(location.href);
    return video.isConnected && video.currentSrc === source && !!page && keyId(page) === id;
}

async function attach(media: Media, root: Element, creator: Creator, settings: CreatorSettings, ownerSignal: AbortSignal) {
    const { video } = media;

    const valid = () => !ownerSignal.aborted && currentPage(media);
    const save = (change: PreferenceChange) => {
        // 播放器可能先于 URL 和媒体节点切换。仅在确认手动操作时再次核对清单。
        const manifest = readManifest();
        if (manifest?.cid === media.cid && keyId(manifest) === media.id && valid()) {
            void request({ type: "UPDATE_CREATOR", ...creator, change }).catch(report);
        }
    };
    const applyRate = watchRate(video, root, save, ownerSignal);
    const applySubtitle = settings.rememberAISubtitle ? watchSubtitles(root, save, ownerSignal, valid) : undefined;
    const row = await request({ type: "GET_CREATOR", mid: creator.mid });
    if (!valid()) {
        return;
    }
    const rate = row?.playbackRate ?? settings.defaultPlaybackRate;
    applyRate(rate);
    if (video.paused || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        video.addEventListener(
            "playing",
            () => {
                if (valid()) {
                    applyRate(rate);
                }
            },
            { once: true, signal: ownerSignal }
        );
    }
    applySubtitle?.(row?.aiSubtitle === true);
}

// 与观看记录共用已确认的媒体身份。删除历史、续播或历史读取失败均不改变偏好。
export class CreatorPreferences {
    private settings = creatorDefaults;
    private media?: Media;
    private binding?: AbortController;

    get enabled() {
        return this.settings.rememberCreator;
    }

    constructor(signal: AbortSignal) {
        signal.addEventListener("abort", () => this.suspend(), { once: true });
        void watchCreatorSettings(signal, (settings) => this.configure(settings)).catch(report);
    }

    private configure(settings: CreatorSettings) {
        this.settings = settings;
        this.start();
    }

    suspend() {
        this.binding?.abort();
        this.binding = undefined;
        this.media = undefined;
    }

    bind(video: HTMLVideoElement, id: string, cid: number, creator?: Creator) {
        if (
            this.media?.video === video &&
            this.media.id === id &&
            this.media.cid === cid &&
            this.media.source === video.currentSrc
        ) {
            return;
        }
        this.media = { video, id, cid, creator, source: video.currentSrc };
        this.start();
    }

    private start() {
        this.binding?.abort();
        const media = this.media;
        const settings = this.settings;
        if (!settings.rememberCreator || !media) {
            return;
        }
        const { video } = media;
        const root = video.closest(".bpx-docker-major");
        if (!root) {
            return;
        }
        this.binding = new AbortController();
        const { signal } = this.binding;
        // 播放器与详情可能先后就绪。仅在作者缺失时限次补查，每次重验同一 BV、分 P、CID 和媒体源。
        const delays = [80, 250, 750, 2000, 5000];
        let timer: number | undefined;
        const check = (attempt: number) => {
            if (signal.aborted || !currentPage(media)) {
                return;
            }
            if (!media.creator) {
                const manifest = readManifest(true);
                if (signal.aborted || !currentPage(media)) {
                    return;
                }
                if (manifest?.cid === media.cid && keyId(manifest) === media.id) {
                    media.creator = manifest.creator;
                }
            }
            if (media.creator) {
                void attach(media, root, media.creator, settings, signal).catch(report);
                return;
            }
            const delay = delays[attempt];
            if (delay !== undefined) {
                timer = window.setTimeout(() => check(attempt + 1), delay);
            }
        };
        signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
        check(0);
    }
}
