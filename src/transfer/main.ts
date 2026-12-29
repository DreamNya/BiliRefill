import "../content/color-scheme";
import { downloadParts } from "./parts";
import { readEntries, hasPassword, watchState } from "../backup/state";
import { volumeSuffixes } from "../backup/snapshot";
import { readFile, type Issue, type Source } from "./format";
import { applyPlan, exportBackup, preview, refreshIssues, verify, visibleDamage, type Plan } from "./store";
import {
    checkpointKey,
    describePreviewMessage,
    describeSettings,
    describeSource,
    filterSource,
    formatSamples,
    parseCheckpoint,
} from "./summary";

const backup = document.querySelector<HTMLButtonElement>("#backup")!;
const file = document.querySelector<HTMLInputElement>("#file")!;
file.accept += "," + volumeSuffixes.join(",");
const scope = document.querySelector<HTMLFieldSetElement>("#scope")!;
const choices = Array.from(scope.querySelectorAll("input"));
const panel = document.getElementById("preview")!;
const feedback = document.getElementById("feedback")!;
const apply = document.querySelector<HTMLButtonElement>("#apply")!;
const pause = document.querySelector<HTMLButtonElement>("#pause")!;
const retry = document.querySelector<HTMLButtonElement>("#retry")!;
const report = document.querySelector<HTMLButtonElement>("#report")!;
const status = document.querySelector("[role=status]")!;
const progress = document.querySelector("progress")!;
let session: { id: string; plan: Plan } | undefined;
let controller: AbortController | undefined;

function message(text: string, error = false) {
    status.textContent = text;
    status.classList.toggle("error", error);
}
function download(blob: Blob, name: string) {
    const link = document.createElement("a");
    link.download = "bilirefill-" + name + "-" + new Date().toISOString().replaceAll(":", "-") + ".json";
    link.href = URL.createObjectURL(blob);
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

function renderIssues(issues: Issue[]) {
    document.getElementById("conflicts")!.textContent = String(issues.filter((i) => i.kind === "conflict").length);
    document.getElementById("broken")!.textContent = String(issues.filter((i) => i.kind === "broken").length);
    report.hidden = !issues.length;
    list(
        "issues",
        issues.slice(0, 5).map((issue) => issue.key + " · " + issue.reason)
    );
}

function list(id: string, lines: string[]) {
    document.getElementById(id)!.replaceChildren(
        ...lines.map((text) => {
            const item = document.createElement("li");
            item.textContent = text;
            return item;
        })
    );
}

async function run(task: () => Promise<void>) {
    backup.disabled = file.disabled = scope.disabled = apply.disabled = retry.disabled = report.disabled = true;
    progress.hidden = false;
    progress.removeAttribute("value");
    try {
        const pending = task();
        feedback.scrollIntoView({ block: "nearest" });
        await pending;
    } catch (error) {
        const prefix = controller && session ? "已提交 " + session.plan.committed + " 条，可继续导入或重新预检。" : "";
        message(prefix + (error instanceof Error ? error.message : "处理失败，请重试"), true);
    } finally {
        controller = undefined;
        progress.hidden = pause.hidden = true;
        backup.disabled = file.disabled = scope.disabled = retry.disabled = report.disabled = false;
        const plan = session?.plan;
        apply.disabled = !plan?.pending;
        apply.textContent = plan?.pending && plan.cursor > 0 ? "继续导入" : "确认导入";
        if (plan) {
            renderIssues(plan.issues);
        }
        feedback.scrollIntoView({ block: "nearest" });
    }
}

backup.onclick = () =>
    run(async () => {
        panel.before(feedback);
        message("正在创建本机快照…");
        const { parts, historyCount, upCount, damaged } = await exportBackup();
        const container = document.getElementById("parts")!;
        downloadParts(parts, "backup", container, download);
        if (damaged.length) {
            const button = document.createElement("button");
            button.textContent = "下载损坏记录清单";
            let remaining = damaged;
            button.onclick = () => {
                if (backup.disabled) {
                    return;
                }
                return run(async () => {
                    remaining = await visibleDamage(remaining);
                    if (!remaining.length) {
                        button.remove();
                        message("当前没有需要核对的损坏记录。");
                        return;
                    }
                    download(new Blob([JSON.stringify({ damaged: remaining })], { type: "application/json" }), "damaged");
                    message("已生成损坏记录清单，共 " + remaining.length + " 条。");
                });
            };
            container.append(button);
        }
        message(
            "已生成备份，包含 " +
                historyCount +
                " 条观看记录和 " +
                upCount +
                " 条 UP 主偏好，另含扩展设置（不含 WebDAV）。" +
                (damaged.length ? "已跳过 " + damaged.length + " 条损坏记录，原记录未改动。请下载损坏记录清单核对。" : "") +
                (parts.length > 1 ? "请下载全部分卷。" : "请确认下载完成。"),
            !!damaged.length
        );
    });

let parsed: Awaited<ReturnType<typeof readFile>> | undefined;

async function selectFile() {
    parsed = undefined;
    scope.hidden = true;
    panel.before(feedback);
    const selected = Array.from(file.files ?? []);
    panel.hidden = true;
    session = undefined;
    if (!selected.length) {
        message("尚未选择文件");
        return;
    }
    message("正在读取文件…");
    parsed = await readFile(selected);
    const full = parsed.source;
    for (const choice of choices) {
        const available = choice.value === "history" ? full.hasHistory : choice.value === "up" ? !!full.up : !!full.settings;
        choice.checked = available;
        choice.disabled = !available;
    }
    scope.hidden = false;
    scope.scrollIntoView({ block: "start" });
    await inspect();
}

function renderPreview(name: string, volumeCount: number, source: Source, plan: Plan, info: string[]) {
    panel.hidden = false;
    document.getElementById("filename")!.textContent = name + (volumeCount > 1 ? "（" + volumeCount + " 卷）" : "");
    const settingsRule = document.getElementById("settings-rule")!;
    settingsRule.hidden = !plan.settings;
    if (source.settings) {
        const described = describeSettings(source.settings, plan.settings);
        info.push(described.summary);
        settingsRule.textContent = described.rule;
    }
    document.getElementById("source")!.textContent = info.join(" · ");
    document.getElementById("history-rule")!.hidden = !source.hasHistory;
    const rule = document.getElementById("up-rule")!;
    rule.hidden = plan.rate === undefined;
    rule.textContent =
        plan.rate === undefined
            ? ""
            : "倍速与默认值 " + (source.settings?.defaultPlaybackRate ?? plan.rate) + "× 相同时，只保留开启 AI 中文字幕的偏好。";
    for (const field of ["added", "updated", "skipped"] as const) {
        document.getElementById(field)!.textContent = String(plan[field]);
    }
    list("samples", formatSamples(plan));
}

// 同一个文件只解压、校验、去重和摘要一次。重新预检仍实时读取本机数据库。
async function inspect() {
    panel.before(feedback);
    panel.hidden = true;
    session = undefined;
    if (!parsed || !file.files?.length) {
        return;
    }
    const included = choices.filter((choice) => choice.checked).map((choice) => choice.value);
    if (!included.length) {
        message("请至少勾选一项导入内容。");
        return;
    }
    const { source: full, id } = parsed;
    const source = filterSource(full, included);
    const key = checkpointKey(id, included);
    const checkpoint = parseCheckpoint(localStorage.getItem(key));
    const { info, totalRows } = describeSource(source);
    progress.max = totalRows || 1;
    message("正在与本机数据逐条比对…");
    const plan = await preview(source, (n) => {
        progress.value = n;
    });
    session = { id: key, plan };
    renderPreview(parsed.name, file.files.length, source, plan, info);
    if (!plan.pending) {
        localStorage.removeItem(key);
    }
    message(describePreviewMessage(plan, checkpoint));
}
file.addEventListener("change", () => run(selectFile));
scope.addEventListener("change", () => run(inspect));
retry.addEventListener("click", () => run(inspect));
pause.addEventListener("click", () => {
    controller?.abort();
    pause.disabled = true;
});

apply.addEventListener("click", () =>
    run(async () => {
        if (!session) {
            return;
        }
        const { plan, id } = session;
        panel.after(feedback);
        controller = new AbortController();
        pause.hidden = pause.disabled = false;
        progress.max = plan.size || 1;
        progress.value = plan.processed;
        message("正在导入…");
        await applyPlan(plan, controller.signal, () => {
            progress.value = plan.processed;
            localStorage.setItem(id, "visible:" + plan.committed);
            if (plan.size) {
                message("已处理 " + plan.processed + " / " + plan.size + " 条，成功写入 " + plan.committed + " 条。");
            }
        });
        if (plan.pending) {
            message("已暂停，已提交 " + plan.committed + " 条。可继续导入或稍后重新选择原文件。");
            return;
        }
        localStorage.removeItem(id);
        const { count, matched } = await verify(plan);
        const sampleCount = plan.samples.length + plan.upSamples.length + (plan.settings ? 1 : 0);
        const changed = sampleCount !== matched;
        message(
            "导入完成，实际写入 " +
                plan.committed +
                " 条。所选范围本机共 " +
                count +
                " 条" +
                (sampleCount ? "，抽查一致 " + matched + " / " + sampleCount : "") +
                "。" +
                (changed ? "抽查记录发生变化，请重新预检。" : "") +
                (plan.issues.length ? "请查看待处理报告。" : ""),
            changed
        );
    })
);

report.addEventListener("click", () =>
    run(async () => {
        if (!session) {
            return;
        }
        const { plan } = session;
        const previous = plan.issues.length;
        await refreshIssues(plan);
        if (!plan.issues.length) {
            message("当前没有待处理项。");
            return;
        }
        if (previous !== plan.issues.length) {
            message("待处理报告已更新，共 " + plan.issues.length + " 项。");
        }
        download(new Blob([JSON.stringify({ issues: plan.issues }, null, 2)], { type: "application/json" }), "report");
    })
);
let configuration: string | undefined;
const now = document.querySelector<HTMLButtonElement>("#dav-now")!;
const label = document.getElementById("dav-status")!;
async function showRemote() {
    const { settings: s, pending } = await readEntries("settings", "pending");
    const unlocked = s && (await hasPassword(s));
    configuration = s?.secretKey;
    now.hidden = !unlocked || !!s?.readOnly;
    now.textContent = pending ? "继续备份" : "立即备份";
    label.textContent = !s
        ? "未配置 WebDAV 自动备份"
        : !unlocked
          ? "等待解锁"
          : s.readOnly
            ? "当前设备目录只读，可在 WebDAV 管理页下载备份"
            : s.error ||
              (pending
                  ? "备份进度 " + pending.next + " / " + pending.meta.parts + " 片"
                  : (s.intervalDays > 0 ? "每隔 " + s.intervalDays + " 天自动备份" : "自动备份已关闭") +
                    (s.lastSuccess ? " · 上次成功 " + new Date(s.lastSuccess).toLocaleString() : ""));
}
now.onclick = async () => {
    now.disabled = true;
    label.textContent = "正在备份…";
    try {
        const result = await chrome.runtime.sendMessage({ type: "WEBDAV_BACKUP", configuration });
        label.textContent = result.message;
    } catch {
        label.textContent = "请打开 WebDAV 管理页检查备份状态";
    } finally {
        now.disabled = false;
    }
};
watchState(() => void showRemote());
void showRemote();
