import type { CreatorPreferences } from "./creator-preferences";
import { keyId } from "../shared/identity";
import { readManifest } from "./adapters/manifest";
import { findPlayer, watchPlayer } from "./adapters/player";
import { pageIdentity } from "./adapters/video-link";
import type { HistoryClient } from "./history-client";
import { Playback } from "./playback";

const retryDelays = [80, 250, 750, 2000];

export function startNavigation(client: HistoryClient, signal: AbortSignal, preferences?: CreatorPreferences) {
    let session: Playback | undefined;
    let sessionId: string | undefined;
    let generation = 0;
    let player: HTMLVideoElement | null = null;
    let mediaEvents: AbortController | undefined;
    let source = "";
    let freshSource = false;
    let loading = false;
    let href = "";
    let queued = false;
    let retry: number | undefined;
    let attempts = 0;

    function resetRetry() {
        window.clearTimeout(retry);
        retry = undefined;
        attempts = 0;
    }

    // 地址和主播放器的更新没有固定顺序。只在尚未确认时短暂补查，每次都重新发现当前媒体。
    function retryManifest() {
        const delay = retryDelays[attempts];
        if (retry === undefined && delay !== undefined && !signal.aborted) {
            attempts++;
            retry = window.setTimeout(() => {
                retry = undefined;
                check();
            }, delay);
        }
    }

    function suspendPrevious() {
        // 地址或选集先变时，旧视频可能仍在播放。刚换过源但身份尚未确认时不能补采。
        preferences?.suspend();
        session?.suspend(freshSource ? undefined : source);
    }

    function watchMedia(video: HTMLVideoElement) {
        mediaEvents = new AbortController();
        const options = { signal: mediaEvents.signal };
        video.addEventListener(
            "emptied",
            () => {
                // 此时 currentTime 可能已归零，不能把新源的时间记给旧视频。
                resetRetry();
                preferences?.suspend();
                session?.suspend();
                freshSource = true;
                loading = true;
            },
            options
        );
        video.addEventListener(
            "loadedmetadata",
            () => {
                resetRetry();
                // 同一节点重新加载相同地址也必须核对身份，不能只比较 currentSrc。
                if (session?.boundTo(video)) {
                    preferences?.suspend();
                    session.suspend();
                    freshSource = true;
                }
                loading = false;
                check();
            },
            options
        );
        video.addEventListener(
            "playing",
            () => {
                if (!client.checkContext()) {
                    return;
                }
                if (
                    queued ||
                    loading ||
                    freshSource ||
                    !session?.boundTo(video) ||
                    !video.isConnected ||
                    href !== location.href ||
                    source !== video.currentSrc
                ) {
                    loading = false;
                    reconcile();
                }
                if (session?.boundTo(video)) {
                    session.playing();
                }
            },
            options
        );
    }

    function updateMedia(video: HTMLVideoElement | null, currentSource: string) {
        if (video === player && currentSource === source) {
            return;
        }
        resetRetry();
        if (video !== player) {
            suspendPrevious();
            mediaEvents?.abort();
            player = video;
            loading = false;
            if (video) {
                watchMedia(video);
            }
        } else {
            // 不从已换源的节点补读旧时间，只提交最后一次身份明确时的采样。
            preferences?.suspend();
            session?.suspend();
        }
        source = currentSource;
        freshSource = true;
    }

    function reconcile() {
        queued = false;
        const video = findPlayer();
        const currentSource = video?.currentSrc ?? "";
        updateMedia(video, currentSource);
        if (!video) {
            return;
        }
        const currentHref = location.href;
        href = currentHref;
        const info = readIdentity(currentHref);
        if (!info || loading || video.readyState < HTMLMediaElement.HAVE_METADATA) {
            suspendPrevious();
            return;
        }
        const id = keyId(info);
        const changed = id !== sessionId;
        if (changed && !freshSource) {
            // URL 可能先于播放器改变，旧节点的事件不能交给新 P。
            suspendPrevious();
            return;
        }
        // 已确认的身份只属于当前节点和源。普通 DOM 核对、进度采样和重复 playing 均复用它。
        if (!changed && session?.boundTo(video) && (!freshSource || video.paused)) {
            return;
        }
        const manifest = readManifest(preferences?.enabled);
        // 请求会同步执行网页代码，返回时媒体或地址可能已经切换。
        if (
            signal.aborted ||
            loading ||
            video !== player ||
            !video.isConnected ||
            currentSource !== video.currentSrc ||
            currentHref !== location.href
        ) {
            return;
        }
        if (!manifest || manifest.bvid !== info.bvid || manifest.p !== info.p || (!changed && manifest.cid !== session?.cid)) {
            preferences?.suspend();
            session?.suspend();
            retryManifest();
            return;
        }
        resetRetry();
        if (changed) {
            if (!client.checkContext()) {
                return;
            }
            session?.close();
            sessionId = id;
            const token = ++generation;
            session = new Playback(client, { ...info, cid: manifest.cid }, (verify) => {
                if (token !== generation || signal.aborted) {
                    return false;
                }
                if (verify || queued || href !== location.href || !player?.isConnected || source !== player.currentSrc) {
                    reconcile();
                }
                return !loading && token === generation && sessionId === id;
            });
        }
        // 换源时若暂停中的播放器仍报告旧身份，首次 playing 前再确认一次，避免过早认定为换清晰度。
        freshSource = freshSource && !changed && video.paused;
        preferences?.bind(video, id, manifest.cid, manifest.creator);
        session?.bind(video);
    }

    function check() {
        // 切走的瞬间仍可能读到旧位置。只合并新会话的 DOM 核对，不延后旧进度保存。
        if (player && session?.boundTo(player)) {
            const currentHref = location.href;
            if (!player.isConnected) {
                suspendPrevious();
            } else if (href !== currentHref) {
                const next = pageIdentity(currentHref);
                if (!next || keyId(next) !== sessionId) {
                    suspendPrevious();
                }
            }
        }
        if (!queued && !signal.aborted) {
            queued = true;
            queueMicrotask(() => {
                if (queued && !signal.aborted) {
                    reconcile();
                }
            });
        }
    }
    watchLifecycle(
        check,
        () => {
            queued = false;
            resetRetry();
            suspendPrevious();
        },
        signal
    );
    const readIdentity = watchPlayer(check, signal);
    signal.addEventListener(
        "abort",
        () => {
            generation++;
            resetRetry();
            mediaEvents?.abort();
            session?.close();
        },
        { once: true }
    );
    reconcile();
}

export function watchLifecycle(check: () => void, leave: () => void, signal: AbortSignal) {
    if (window.navigation && "oncurrententrychange" in window.navigation) {
        window.navigation.addEventListener("currententrychange", check, { signal });
    } else {
        window.addEventListener("popstate", check, { signal });
    }
    window.addEventListener("pageshow", check, { signal });
    document.addEventListener(
        "visibilitychange",
        () => {
            if (!document.hidden) {
                check();
            }
        },
        { signal }
    );
    window.addEventListener("pagehide", leave, { signal });
}
