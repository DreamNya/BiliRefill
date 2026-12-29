import { checkDefaultRate, commitCreators, defaultRate, inspectCreator, type CreatorWrite } from "./creators";
import { creatorTransaction } from "../background/creator-preferences";
import { isPreference, type Preference } from "../shared/creator-preferences";
import { buildBackup, check, readExtensionSettings } from "../backup/snapshot";
import { sameSettings, type ExtensionSettings } from "../shared/extension-settings";
// 此模块只打包进独立扩展页。复用后台的事务和解码规则，不注册整库消息。
import { transaction, resultOf } from "../background/database";
import { decode, scanHistory } from "../background/repository";
import { notifyImport } from "../background/changes";
import { isDeleted, mergeDraft, type HistoryRecord, type StoredRecord } from "../shared/history";
import { isPartKey, keyId, type PartKey } from "../shared/identity";
import { batchLimit, HistoryError } from "../shared/protocol";
import { isVisibleRow, samePreference, sameRecord, type Candidate, type Issue, type Source } from "./format";
import { legacyIdentity } from "./legacy";

export function exportBackup(limit?: number) {
    return buildBackup("manual", limit);
}

type Write = { candidate: Candidate; next: StoredRecord; expected: number };
type Decision = Write | "skip" | "ignore" | Issue;
function conflict({ key, raw }: Candidate, reason: string, current?: StoredRecord): Issue {
    return { kind: "conflict", key, raw, reason, current };
}

function durationUpgrade(current: StoredRecord, next: StoredRecord) {
    if (
        current.status === "deleted" ||
        next.status === "deleted" ||
        (current.durationSec !== null && !current.durationSource) ||
        next.durationSec === null ||
        next.durationSource ||
        (current.positionSec !== null && next.durationSec < Math.floor(current.positionSec))
    ) {
        return false;
    }
    const upgraded: StoredRecord = { ...current, durationSec: next.durationSec };
    delete upgraded.durationSource;
    return sameRecord(next, upgraded);
}

function decide(candidate: Candidate, current?: StoredRecord): Decision {
    const row = candidate.record;
    if (!current) {
        return { candidate, next: row, expected: 0 };
    }
    // 保留本机状态，不把涉及删除的分 P 计入跳过或冲突。
    if (current.status === "deleted" || row.status === "deleted") {
        return "ignore";
    }
    if (sameRecord(row, current)) {
        return "skip";
    }
    const merged = mergeDraft(row, current);
    if (merged === "CID_CONFLICT") {
        return conflict(candidate, "同一分 P 的 cid 不一致", current);
    }
    if (merged === "CONFLICT") {
        return row.updatedAt < current.updatedAt ? "skip" : conflict(candidate, "不能用已访问覆盖已观看", current);
    }
    const next = { ...merged, revision: current.revision + 1 };
    if (sameRecord(next, current)) {
        return "skip";
    }
    // 跨设备仅回填实测时长时允许更新时间相同，其他内容差异仍按冲突处理。
    const sameTimeConflict = row.updatedAt === current.updatedAt && !durationUpgrade(current, next);
    if (sameTimeConflict || current.revision >= Number.MAX_SAFE_INTEGER - 1) {
        return conflict(candidate, "时间相同但内容不同，或本机版本无法递增", current);
    }
    return { candidate, next, expected: current.revision };
}

async function inspect(store: IDBObjectStore, candidate: Candidate): Promise<Decision> {
    const { bvid, p } = candidate.record;
    const raw: unknown = await resultOf(store.get([bvid, p]));
    try {
        return decide(candidate, raw === undefined ? undefined : decode(raw).record);
    } catch (error) {
        if (error instanceof HistoryError && error.code === "INVALID_RECORD") {
            if (isDeleted(raw) || candidate.record.status === "deleted") {
                return "ignore";
            }
            return conflict(candidate, "本机记录损坏，未覆盖");
        }
        throw error;
    }
}

export type Plan = {
    writes: Write[];
    creators: CreatorWrite[];
    settings?: { before: ExtensionSettings; next: Partial<ExtensionSettings> };
    // 游标按实际写入队列推进，界面上的条数和抽样只覆盖可见数据。
    cursor: number;
    readonly pending: boolean;
    readonly size: number;
    rate?: number;
    hasHistory: boolean;
    upSamples: Preference[];
    issues: Issue[];
    added: number;
    updated: number;
    skipped: number;
    committed: number;
    processed: number;
    samples: HistoryRecord[];
};

// 两种清单下载前都按分 P 复查，只读清单涉及的键。
async function withoutDeleted<T>(items: T[], identify: (item: T) => PartKey | null) {
    const parts = new Map<string, PartKey>();
    const keys = items.map((item) => {
        const part = identify(item);
        if (part) {
            const id = keyId(part);
            parts.set(id, part);
            return id;
        }
        return "";
    });
    if (!parts.size) {
        return items;
    }
    const deleted = new Set<string>();
    const rows = Array.from(parts.values());
    await transaction("readonly", async (store) => {
        for (let i = 0; i < rows.length; i += batchLimit) {
            await Promise.all(
                rows.slice(i, i + batchLimit).map(async (part) => {
                    if (isDeleted(await resultOf(store.get([part.bvid, part.p])))) {
                        deleted.add(keyId(part));
                    }
                })
            );
        }
    });
    return items.filter((_, index) => !deleted.has(keys[index]!));
}

export function visibleDamage(damaged: string[]) {
    return withoutDeleted(damaged, (key) => {
        if (!key.startsWith("[")) {
            return null;
        }
        const [bvid, p] = JSON.parse(key) as unknown[];
        const part = { bvid, p };
        return isPartKey(part) ? part : null;
    });
}

// 文件内冲突、损坏项和旧脚本警告可能绕过逐条预检。
export async function refreshIssues(plan: Plan) {
    plan.issues = plan.issues.filter(({ raw, current }) => !isDeleted(raw) && !isDeleted(current));
    if (plan.hasHistory && plan.issues.length) {
        plan.issues = await withoutDeleted(
            plan.issues,
            (issue) => legacyIdentity(issue.key) ?? (isPartKey(issue.raw) ? issue.raw : null)
        );
    }
}

function matchesSettings(current: ExtensionSettings, patch: Partial<ExtensionSettings>) {
    return sameSettings(current, { ...current, ...patch });
}

// 重新选择文件时完整复查。上次提交的记录会变为跳过，数据库有变化也不会因旧进度漏写。
export async function preview(source: Source, progress: (n: number) => void = () => {}): Promise<Plan> {
    const plan: Plan = {
        writes: [],
        creators: [],
        cursor: 0,
        get pending() {
            return this.cursor < this.writes.length + this.creators.length + (this.settings ? 1 : 0);
        },
        get size() {
            return this.added + this.updated;
        },
        hasHistory: source.hasHistory,
        upSamples: [],
        issues: [...source.issues, ...(source.up?.issues ?? [])],
        added: 0,
        updated: 0,
        skipped: source.duplicates + (source.up?.duplicates ?? 0),
        committed: 0,
        processed: 0,
        samples: [],
    };
    await refreshIssues(plan);
    const before = source.settings && (await readExtensionSettings());
    if (source.settings && before && !matchesSettings(before, source.settings)) {
        plan.settings = { before, next: source.settings };
        plan.updated++;
    }
    let processed = 0;
    async function inspectBatches<T extends Candidate | Preference, W extends Write | CreatorWrite>(
        rows: T[],
        writes: W[],
        inspectBatch: (batch: T[]) => Promise<(W | Issue | "skip" | "ignore")[]>
    ) {
        for (let i = 0; i < rows.length; i += batchLimit) {
            const batch = rows.slice(i, i + batchLimit);
            for (const [index, decision] of (await inspectBatch(batch)).entries()) {
                const visible = isVisibleRow(batch[index]!);
                if (visible) {
                    processed++;
                }
                if (decision === "ignore") {
                    continue;
                }
                if (decision === "skip") {
                    if (visible) {
                        plan.skipped++;
                    }
                } else if ("kind" in decision) {
                    plan.issues.push(decision);
                } else {
                    writes.push(decision);
                    if (!visible) {
                        continue;
                    }
                    // 新建历史的预期版本为 0，新建 UP 主没有预期记录。
                    if (decision.expected) {
                        plan.updated++;
                    } else {
                        plan.added++;
                    }
                }
            }
            progress(processed);
        }
    }
    await inspectBatches(source.rows, plan.writes, (batch) =>
        transaction("readonly", (store) => Promise.all(batch.map((item) => inspect(store, item))))
    );
    if (source.up?.rows.length) {
        plan.rate = before?.defaultPlaybackRate ?? (await defaultRate());
        // 预检时按恢复后的默认倍速去重，避免丢掉恰好与旧默认值相同的 UP 主倍速。
        const rate = source.settings?.defaultPlaybackRate ?? plan.rate;
        await inspectBatches(source.up.rows, plan.creators, (batch) =>
            creatorTransaction("readonly", (store) => Promise.all(batch.map((row) => inspectCreator(store, row, rate))))
        );
    }
    return plan;
}

async function commit(batch: Write[]) {
    return transaction("readwrite", async (store) => {
        const decisions = await Promise.all(batch.map(({ candidate }) => inspect(store, candidate)));
        const saved: StoredRecord[] = [];
        const issues: Issue[] = [];
        let skipped = 0;
        for (const [index, decision] of decisions.entries()) {
            const write = batch[index]!;
            if (decision === "ignore") {
                continue;
            }
            if (decision === "skip") {
                if (isVisibleRow(write.candidate)) {
                    skipped++;
                }
            } else if ("kind" in decision) {
                issues.push(decision);
            } else if (write.expected !== decision.expected || !sameRecord(write.next, decision.next)) {
                issues.push(conflict(write.candidate, "预检后本机版本已改变，请重新预检"));
            } else {
                saved.push(decision.next);
            }
        }
        // 后续 put 可能同步抛错，仍须接住前面已提交请求的 abort 拒绝。
        await Promise.all(saved.map(async (row) => resultOf(store.put(row))));
        return { saved, issues, skipped };
    });
}

export async function applyPlan(plan: Plan, signal: AbortSignal, onCommit: () => void) {
    let imported: StoredRecord[] | undefined;
    let importedOverflow = false;
    // 即使所有偏好都因旧默认值被跳过，也必须在首批历史提交前及恢复导入时复核。
    try {
        while (plan.pending && !signal.aborted) {
            if (plan.settings) {
                check(sameSettings(await readExtensionSettings(), plan.settings.before), "扩展设置已更改，请重新预检。");
            } else if (plan.rate !== undefined) {
                await checkDefaultRate(plan.rate);
            }
            if (signal.aborted) {
                return;
            }
            if (plan.cursor < plan.writes.length) {
                const batch = plan.writes.slice(plan.cursor, plan.cursor + batchLimit);
                const { saved, issues, skipped } = await commit(batch);
                plan.cursor += batch.length;
                plan.processed += batch.filter(({ candidate }) => isVisibleRow(candidate)).length;
                const visible = saved.filter((row) => row.status !== "deleted");
                plan.committed += visible.length;
                plan.skipped += skipped;
                plan.issues.push(...issues);
                plan.samples.push(...visible.slice(0, 5 - plan.samples.length));
                if (saved.length && !importedOverflow) {
                    if (!imported) {
                        imported = saved;
                    } else if (imported.length + saved.length <= batchLimit) {
                        imported.push(...saved);
                    } else {
                        imported = undefined;
                        importedOverflow = true;
                    }
                }
            } else if (plan.cursor < plan.writes.length + plan.creators.length) {
                const offset = plan.cursor - plan.writes.length;
                const batch = plan.creators.slice(offset, offset + batchLimit);
                const { saved, issues } = await commitCreators(batch);
                plan.cursor += batch.length;
                plan.processed += batch.length;
                plan.committed += saved.length;
                plan.issues.push(...issues);
                plan.upSamples.push(...saved.slice(0, 5 - plan.upSamples.length));
            } else {
                // 默认倍速改变会触发后台清理，把设置放在 UP 主偏好之后写入。
                await chrome.storage.local.set(plan.settings!.next);
                plan.cursor++;
                plan.processed++;
                plan.committed++;
            }
            onCommit();
        }
    } finally {
        if (importedOverflow) {
            await notifyImport([], true);
        } else if (imported?.length) {
            await notifyImport(imported);
        }
    }
    await refreshIssues(plan);
}

export async function verify(plan: Plan) {
    const samples = plan.samples;
    const result = plan.hasHistory
        ? await transaction("readonly", async (store) => {
              const { valid: count } = await scanHistory(store);
              const checked = await Promise.all(
                  samples.map(async (sample) => {
                      const raw: unknown = await resultOf(store.get([sample.bvid, sample.p]));
                      return raw !== undefined && sameRecord(decode(raw).record, sample);
                  })
              );
              return { count, matched: checked.filter(Boolean).length };
          })
        : { count: 0, matched: 0 };
    if (plan.rate !== undefined) {
        await creatorTransaction("readonly", async (store) => {
            result.count += await resultOf(store.count());
            for (const row of plan.upSamples) {
                const actual: unknown = await resultOf(store.get(row.mid));
                if (isPreference(actual) && samePreference(row, actual)) {
                    result.matched++;
                }
            }
        });
    }
    if (plan.settings) {
        result.count++;
        if (matchesSettings(await readExtensionSettings(), plan.settings.next)) {
            result.matched++;
        }
    }
    return result;
}
