import { isTimestamp } from "./history";
import { isObject, positive } from "./identity";

export const defaultRates = [0.5, 0.75, 1, 1.25, 1.5, 2];
export const creatorDefaults = { rememberCreator: false, defaultPlaybackRate: 1, rememberAISubtitle: false };
export type CreatorSettings = typeof creatorDefaults;

export function creatorSettings(values: Record<string, unknown>): CreatorSettings {
    const rate = values.defaultPlaybackRate;
    return {
        rememberCreator: values.rememberCreator === true,
        defaultPlaybackRate: typeof rate === "number" && defaultRates.includes(rate) ? rate : 1,
        rememberAISubtitle: values.rememberAISubtitle === true,
    };
}

export type Creator = { mid: number; name: string };
export type Preference = Creator & { playbackRate?: number; aiSubtitle?: true; updatedAt: number };
export type PreferenceChange = { playbackRate: number } | { aiSubtitle: boolean };
export type CreatorMessage =
    { type: "GET_CREATOR"; mid: number } | ({ type: "UPDATE_CREATOR"; change: PreferenceChange } & Creator);

function isRate(value: unknown): value is number {
    return typeof value === "number" && value >= 0.0625 && value <= 16;
}

export function isPreference(value: unknown): value is Preference {
    return (
        isObject(value) &&
        positive(value.mid) &&
        typeof value.name === "string" &&
        value.name.length <= 128 &&
        isTimestamp(value.updatedAt) &&
        ("playbackRate" in value || "aiSubtitle" in value) &&
        (!("playbackRate" in value) || isRate(value.playbackRate)) &&
        (!("aiSubtitle" in value) || value.aiSubtitle === true) &&
        Object.keys(value).every((key) => ["mid", "name", "updatedAt", "playbackRate", "aiSubtitle"].includes(key))
    );
}

export function isCreatorMessage(value: unknown): value is CreatorMessage {
    if (!isObject(value) || !positive(value.mid)) {
        return false;
    }
    if (value.type === "GET_CREATOR") {
        return true;
    }
    const patch = value.change;
    if (
        value.type !== "UPDATE_CREATOR" ||
        typeof value.name !== "string" ||
        value.name.length > 128 ||
        !isObject(patch) ||
        Object.keys(patch).length !== 1
    ) {
        return false;
    }
    // 默认档位与用户可选的播放器档位分开，兼容播放器提供的其他持久倍速。
    return typeof patch.aiSubtitle === "boolean" || isRate(patch.playbackRate);
}
