export type CaptureReason = "checkpoint" | "ended";

export function durationOf({ duration }: Pick<HTMLMediaElement, "duration">) {
    return Number.isFinite(duration) && duration > 0 ? duration : null;
}

export function resumePosition(video: HTMLVideoElement, position: number, durationSec: number | null) {
    if (video.readyState < HTMLMediaElement.HAVE_METADATA || position < 0) {
        return null;
    }
    const target = Math.min(position, durationSec ?? position);
    const ranges = video.seekable;
    for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= target && target <= ranges.end(i)) {
            return target;
        }
    }
    return null;
}

// 不接受换源、连播期间的归零。
export function positionOf(
    media: Pick<HTMLMediaElement, "currentTime" | "seeking">,
    reason: CaptureReason,
    durationSec: number | null
) {
    const time = media.currentTime;
    if (media.seeking || !Number.isFinite(time) || time < 0) {
        return null;
    }
    const positionSec = reason === "ended" ? (durationSec ?? time) : Math.min(time, durationSec ?? time);
    return positionSec === 0 ? null : positionSec;
}
