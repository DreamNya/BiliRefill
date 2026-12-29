import { schemeKey, schemeNames } from "../shared/color-scheme";
import { panelPositionKey, progressKey, themeKey } from "../shared/extension-settings";
import type { Source } from "./format";
import type { Plan } from "./store";

const themeNames = { classic: "经典黑", strawberry: "莓莓气泡", "sky-soda": "晴空苏打" } as const;

export function filterSource(full: Source, included: readonly string[]): Source {
    const source: Source = { ...full };
    if (!included.includes("history")) {
        source.hasHistory = false;
        source.rows = [];
        source.issues = [];
        source.duplicates = 0;
    }
    if (!included.includes("up")) {
        source.up = undefined;
    }
    if (!included.includes("settings")) {
        source.settings = undefined;
    }
    return source;
}

export function checkpointKey(id: string, included: readonly string[]) {
    return "bilirefill:transfer:" + id + ":" + included.join("+");
}

export function parseCheckpoint(raw: string | null) {
    return /^visible:(\d+)$/.exec(raw ?? "")?.[1];
}

export function describeSource(source: Source, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
    const zone = source.name === "旧脚本" ? " · " + timeZone : "";
    const info = [source.name + zone];
    let parts = 0;
    if (source.hasHistory) {
        const videos = new Set<string>();
        let estimated = 0;
        for (const { record } of source.rows) {
            if (record.status !== "deleted") {
                videos.add(record.bvid);
                parts++;
                if (record.durationSource === "estimated") {
                    estimated++;
                }
            }
        }
        info.push(videos.size + " 个视频 / " + parts + " 条有效分 P 记录");
        if (estimated) {
            info.push("其中 " + estimated + " 条时长为估算值");
        }
    }
    if (source.up) {
        info.push(source.up.rows.length + " 条有效 UP 主偏好");
    }
    if (source.skippedSettings) {
        info.push("已跳过 " + source.skippedSettings + " 项未知或无效设置");
    }
    return { info, totalRows: parts + (source.up?.rows.length ?? 0) };
}

export function describeSettings(settings: NonNullable<Source["settings"]>, change?: Plan["settings"]) {
    const options: string[] = [];
    if (settings[progressKey] !== undefined) {
        options.push("封面进度条" + (settings[progressKey] ? "开启" : "关闭"));
    }
    if (settings[themeKey] !== undefined) {
        options.push(themeNames[settings[themeKey]]);
    }
    if (settings[schemeKey] !== undefined) {
        options.push("界面主题 " + schemeNames[settings[schemeKey]]);
    }
    if (settings[panelPositionKey] !== undefined) {
        options.push(settings[panelPositionKey] ? "自定义面板位置" : "默认面板位置");
    }
    if (settings.rememberCreator !== undefined) {
        options.push("UP 主记忆" + (settings.rememberCreator ? "开启" : "关闭"));
    }
    if (settings.defaultPlaybackRate !== undefined) {
        options.push("默认倍速 " + settings.defaultPlaybackRate + "×");
    }
    if (settings.rememberAISubtitle !== undefined) {
        options.push("AI 中文字幕记忆" + (settings.rememberAISubtitle ? "开启" : "关闭"));
    }
    const rateChanged =
        change &&
        settings.defaultPlaybackRate !== undefined &&
        change.before.defaultPlaybackRate !== settings.defaultPlaybackRate;
    return {
        summary: change ? "扩展设置（计 1 条更新）" : "扩展设置与本机一致",
        rule:
            "仅恢复以下设置，其余本机设置和 WebDAV 配置保持不变。" +
            options.join(" · ") +
            (rateChanged ? "。与新默认倍速相同的 UP 主倍速将自动清除。" : ""),
    };
}

export function formatSamples(plan: Plan) {
    const samples: string[] = [];
    for (const { next } of plan.writes) {
        if (next.status === "deleted") {
            continue;
        }
        const progress = next.status === "visited" ? "已访问" : next.positionSec + " 秒";
        samples.push(
            [next.bvid + " P" + next.p, next.title ?? "无标题", progress, new Date(next.updatedAt).toLocaleString()].join(" · ")
        );
        if (samples.length === (plan.creators.length ? 3 : 5)) {
            break;
        }
    }
    for (const { next } of plan.creators.slice(0, 5 - samples.length)) {
        samples.push(
            [
                next.name + " (UID " + next.mid + ")",
                next.playbackRate === undefined ? "默认倍速" : next.playbackRate + "×",
                next.aiSubtitle ? "AI 中文字幕开启" : "AI 中文字幕关闭",
            ].join(" · ")
        );
    }
    return samples;
}

export function describePreviewMessage(plan: Plan, checkpoint?: string) {
    const resume = checkpoint ? "上次已提交 " + checkpoint + " 条，已重新核对全文件。" : "";
    return (
        resume +
        "预检完成，待写入 " +
        plan.size +
        " 条。" +
        (!plan.size && plan.pending ? "确认导入可防止已删除的记录在以后导入时重新出现。" : "") +
        (plan.issues.length ? "请核对 " + plan.issues.length + " 项报告。" : "")
    );
}
