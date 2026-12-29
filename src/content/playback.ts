import type { HistoryDraft, HistoryRecord } from "../shared/history";
import type { PartData, Reply } from "../shared/protocol";
import type { HistoryClient } from "./history-client";
import { durationOf, positionOf, resumePosition, type CaptureReason } from "./progress";
import { HistoryView } from "./views";

type VideoInfo = Pick<HistoryDraft, "bvid" | "p" | "title" | "partTitle"> & { cid: number };
const sampleMs = 1_000;
const saveMs = 60_000;

export class Playback {
    private readonly lifetime = new AbortController();
    private readonly view: HistoryView;
    private observation?: ReturnType<HistoryClient["observePart"]>;
    private closing = false;
    private binding?: AbortController;
    private video?: HTMLVideoElement;
    private duration: number | null = null;
    private timer?: number;
    private elapsedMs = 0;
    private lastTickAt = 0;
    private sampledPosition = 0;
    private sampledAt?: number;
    private played = false;
    private entry: HistoryRecord | null = null;
    private revision = -1;
    private latest: HistoryDraft | null = null;
    private submitted: HistoryDraft | null = null;
    private stopped = false;
    private removing = false;

    constructor(
        private readonly client: HistoryClient,
        private readonly info: VideoInfo,
        private readonly current: (verify?: boolean) => boolean
    ) {
        const { signal } = this.lifetime;
        this.view = new HistoryView(
            () => void this.resume(),
            () => void this.remove(),
            signal
        );
        this.observation = client.observePart(
            info,
            (reply) => this.receive(reply),
            (revision) => {
                if (revision > this.revision) {
                    this.stop();
                }
            }
        );
        signal.addEventListener("abort", () => this.unsubscribe(), { once: true });
    }

    private unsubscribe() {
        this.observation?.();
        this.observation = undefined;
    }

    private receive(reply: Reply<PartData>) {
        if (this.stopped || this.lifetime.signal.aborted) {
            return;
        }
        if (this.closing) {
            // SPA 已切走，只为最后一份快照等首次读取。不得恢复界面或覆盖删除和较新的进度。
            if (reply.ok && this.latest) {
                const { revision, record } = reply.data;
                if (!revision || (record && record.updatedAt < this.latest.updatedAt)) {
                    this.revision = revision;
                    this.flush();
                }
            }
            this.lifetime.abort();
            return;
        }
        if (!reply.ok) {
            this.report(reply.error.message);
            return;
        }
        const { record, revision } = reply.data;
        if (revision <= this.revision) {
            return;
        }
        const initial = this.revision < 0;
        this.revision = revision;
        if (record && (this.sampledAt === undefined || this.sampledAt <= record.updatedAt)) {
            this.sampledAt = undefined;
            // 首次查询也可能已补读到另一窗口的新进度。暂停期间不能在离页时重新采集旧位置。
            if (this.video?.paused) {
                this.played = false;
            }
        }
        if (record && record.cid !== null && record.cid !== this.info.cid) {
            this.stop();
            this.report("分 P 的 cid 已变化，已停止续播和记录");
            return;
        }
        if (initial) {
            // 续播目标只在进入该分 P 时确定，后续本地写入和远端更新都不移动目标。
            this.entry = record;
            if (this.latest && (record ? this.latest.updatedAt <= record.updatedAt : revision > 0)) {
                this.submitted = this.latest;
            }
            this.view.message("");
            if (record) {
                this.view.show(record);
            }
            if (this.video) {
                this.initialize();
            } else {
                this.flush();
            }
        } else if (!record) {
            this.stop();
        } else if (this.latest && this.latest.updatedAt <= record.updatedAt) {
            this.submitted = this.latest;
        }
    }

    private initialize() {
        if (this.revision < 0 || !this.video || this.stopped) {
            return;
        }
        if (this.entry && this.binding) {
            this.view.positionPanel(this.video, this.binding.signal);
        }
        if (!this.entry && !this.latest) {
            this.latest = {
                ...this.info,
                status: "visited",
                positionSec: null,
                durationSec: this.duration,
                // 首读晚于播放采样时，访问记录不能比待提交的进度更新。
                updatedAt: this.sampledAt ?? Date.now(),
            };
        }
        this.flush();
    }

    boundTo(video: HTMLVideoElement) {
        return !this.stopped && this.video === video;
    }

    get cid() {
        return this.info.cid;
    }

    bind(video: HTMLVideoElement) {
        if (this.stopped) {
            return;
        }
        if (this.video === video) {
            return;
        }
        this.suspend();
        this.duration = durationOf(video);
        this.video = video;
        this.view.visible = true;
        this.binding = new AbortController();
        const { signal } = this.binding;
        const source = video.currentSrc;
        video.addEventListener(
            "pause",
            () => {
                if (!video.paused || signal.aborted || this.timer === undefined) {
                    return;
                }
                this.stopTimer();
                const now = Date.now();
                // 计入最后一次采样到暂停之间的零头，恢复播放时重新设置计时起点。
                this.elapsedMs += Math.max(0, now - this.lastTickAt);
                if (this.played && video.currentSrc === source) {
                    this.sample(video, now);
                }
            },
            { signal }
        );
        video.addEventListener(
            "ended",
            () => {
                if (this.current() && !signal.aborted) {
                    this.capture(video, "ended");
                    this.finishTracking();
                }
            },
            { signal }
        );
        // 同一媒体源的时长可能从未知变为有限值。
        video.addEventListener(
            "durationchange",
            () => {
                if (video.readyState >= HTMLMediaElement.HAVE_METADATA && this.current() && !signal.aborted) {
                    this.duration = durationOf(video);
                }
            },
            { signal }
        );
        // 注入或重新绑定时，playing 可能已经发生。
        if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
            this.playing();
        }
        this.initialize();
    }

    playing() {
        const video = this.video;
        this.observation?.retry();
        if (!video || this.stopped || video.paused || video.ended || this.timer !== undefined) {
            return;
        }
        this.played = true;
        const source = video.currentSrc;
        this.lastTickAt = Date.now();
        const timer = window.setInterval(() => {
            if (this.timer !== timer || video.paused || video.ended || video.currentSrc !== source) {
                return;
            }
            const now = Date.now();
            const delta = now - this.lastTickAt;
            this.lastTickAt = now;
            this.elapsedMs += delta > 0 ? delta : sampleMs;
            this.sample(video, now);
            if (this.elapsedMs >= saveMs) {
                this.elapsedMs = 0;
                if (this.client.checkContext()) {
                    this.checkpoint();
                }
            }
        }, sampleMs);
        this.timer = timer;
    }

    private sample(video: HTMLVideoElement, now: number) {
        const position = this.readPosition(video, "checkpoint");
        // 其他窗口的更新可使缓存失效。停在同一位置时，定时采样和暂停都不能重新标记为新进度。
        if (position !== null && position !== this.sampledPosition) {
            this.sampledPosition = position;
            this.sampledAt = now;
        }
    }

    private stopTimer() {
        if (this.timer !== undefined) {
            window.clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    private stopTracking() {
        this.sampledPosition = 0;
        this.sampledAt = undefined;
        this.elapsedMs = 0;
        this.stopTimer();
    }

    private finishTracking() {
        // 归零或拖动时实时读数可能无效。沿用采样时间，避免覆盖其他窗口的新进度。
        if (this.sampledAt !== undefined && !this.stopped && !this.removing) {
            const position = Math.min(this.sampledPosition, this.duration ?? this.sampledPosition);
            this.setProgress(position, this.sampledAt);
        }
        this.flush();
        this.stopTracking();
    }

    private readPosition(video: HTMLVideoElement, reason: CaptureReason) {
        if (this.removing || video.readyState < HTMLMediaElement.HAVE_METADATA) {
            return null;
        }
        return positionOf(video, reason, this.duration);
    }

    private capture(video: HTMLVideoElement, reason: CaptureReason) {
        if (!this.played || this.stopped) {
            return;
        }
        const ended = reason === "ended" || video.ended;
        const position = this.readPosition(video, ended ? "ended" : reason);
        if (position !== null) {
            // 暂停后位置未变时由 finishTracking 沿用原采样时间；暂停后拖动仍取新位置。
            if (!ended && video.paused && position === this.sampledPosition) {
                return;
            }
            // 实时读数优先，即使同秒去重也不能回退到之前的缓存。
            this.sampledAt = undefined;
            this.setProgress(position, Date.now(), ended);
        }
    }

    private setProgress(positionSec: number, updatedAt: number, ended = false) {
        const last = this.latest;
        if (
            last?.status === "watched" &&
            last.durationSec === this.duration &&
            (last.positionSec === positionSec || (!ended && Math.floor(last.positionSec) === Math.floor(positionSec)))
        ) {
            return;
        }
        this.latest = { ...this.info, status: "watched", positionSec, durationSec: this.duration, updatedAt };
    }

    private checkpoint() {
        const video = this.video;
        const signal = this.binding?.signal;
        if (video && !this.stopped && this.current(false) && !signal?.aborted) {
            this.capture(video, "checkpoint");
        }
        this.flush();
    }

    private flush() {
        const draft = this.latest;
        if (this.revision < 0 && this.video) {
            this.observation?.retry();
        }
        if (this.stopped || this.removing || this.revision < 0 || !draft || draft === this.submitted) {
            return;
        }
        this.submitted = draft;
        void this.client.savePart(draft, this.revision).then((reply) => {
            if (this.stopped || this.lifetime.signal.aborted) {
                return;
            }
            if (reply.ok) {
                this.revision = Math.max(this.revision, reply.data.revision);
            } else if (reply.error.code !== "SUPERSEDED" && this.submitted === draft && !this.removing) {
                this.submitted = null;
                this.failure(reply.error);
            }
        });
    }

    private async remove() {
        if (this.removing || this.stopped || !this.entry || !this.current(true) || !this.video) {
            return;
        }
        this.removing = true;
        const reply = await this.client.deletePart(this.info, this.revision);
        this.removing = false;
        if (this.lifetime.signal.aborted || this.stopped) {
            return;
        }
        if (reply.ok) {
            this.stop();
        } else {
            this.failure(reply.error);
        }
    }

    private failure(error: { code: string; message: string }) {
        if (error.code === "CID_CONFLICT") {
            this.stop();
        } else if (error.code === "CONFLICT") {
            void this.observation?.refresh();
        }
        this.report(error.message);
    }

    private report(message: string) {
        console.warn("[BiliRefill]", message);
        this.view.message(message);
    }

    private async resume() {
        const video = this.video;
        const position = this.entry?.positionSec;
        const signal = this.binding?.signal;
        if (!video || this.removing || this.stopped || position == null || !this.current(true) || signal?.aborted) {
            return;
        }
        const target = resumePosition(video, position, this.duration);
        if (target === null) {
            this.view.message("上次位置暂不可跳转，请等待视频加载后重试");
            return;
        }
        try {
            this.view.message("");
            video.currentTime = target;
            // 在片尾调用 play() 可能让播放器从头重播。
            if (target !== this.duration) {
                await video.play();
            }
        } catch {
            if (!signal?.aborted) {
                this.view.message("续播失败，请在播放器中手动播放");
            }
        }
    }

    suspend(previousSource?: string) {
        // 导航正在核对身份，不能在这里再次触发导航检查。只读取仍绑定旧源的媒体。
        const video = this.video;
        if (previousSource && video?.currentSrc === previousSource) {
            this.capture(video, "checkpoint");
        }
        this.finishTracking();
        this.binding?.abort();
        this.played = false;
        this.video = undefined;
        this.view.visible = false;
    }

    private stop() {
        this.stopped = true;
        this.unsubscribe();
        this.stopTracking();
        this.binding?.abort();
        this.latest = null;
        this.entry = null;
        this.view.clear();
    }

    close() {
        this.suspend();
        if (this.revision < 0 && this.latest?.status === "watched" && !this.stopped) {
            this.closing = true;
            this.view.clear();
            this.observation?.retry();
            return;
        }
        this.lifetime.abort();
    }
}
