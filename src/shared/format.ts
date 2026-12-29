import type { HistoryRecord, Summary } from "./history";

export function timestamp(seconds: number) {
    const units = [Math.floor(seconds / 60) % 60, Math.floor(seconds % 60)];
    if (seconds >= 3600) {
        units.unshift(Math.floor(seconds / 3600));
    }
    return units.map((v) => String(v).padStart(2, "0")).join(":");
}

export function percentage(record: HistoryRecord | Summary) {
    if (record.positionSec === null) {
        return null;
    }
    if (record.durationSec === null || record.durationSource === "estimated") {
        return record.legacyPercent ?? null;
    }
    return Math.min(100, Math.round((record.positionSec / record.durationSec) * 100));
}

export function progressText(position: number, percent: number | null) {
    return timestamp(position) + (percent === null ? "" : " · " + percent + "%");
}

export function compactProgress(position: number | null, percent: number | null) {
    return position === null ? "已访问" : percent === null ? "已观看" : percent + "%";
}

export function isFinished(record: HistoryRecord) {
    if (record.status !== "watched") {
        return false;
    }
    return record.durationSec === null || record.durationSource === "estimated"
        ? record.legacyPercent === 100
        : record.durationSec > 0 && record.positionSec >= record.durationSec;
}
