import { historyDatabaseName } from "../background/database";
import { settingsPermission } from "../firefox";
import { backupHeader, check, day, snapshot } from "./snapshot";
import { DavLimitError } from "./dav";
import { alarmName, connect, exclusive, read, readEntries, save, schedule, type Settings } from "./state";
import { deviceFiles, manifest, upload, prune, validManifest, type Pending } from "./storage";

// 本机断点只续传来自当前历史库、使用当前备份格式的快照。
const payload = [backupHeader.format, backupHeader.version, historyDatabaseName].join(":");

export function due(intervalDays: number, lastSuccess?: number) {
    return intervalDays > 0 && (lastSuccess === undefined || Date.now() - lastSuccess > intervalDays * day);
}

export async function runBackup(configuration?: string): Promise<string | undefined> {
    const manual = configuration !== undefined;
    if (!manual) {
        // 自动检查在锁外做只读预判，避免尚未到期时因等待闹钟查询短暂阻塞手动备份。
        const { settings, pending: job } = await readEntries("settings", "pending");
        if (!settings) {
            return;
        }
        const enabled = !settings.readOnly && settings.intervalDays > 0;
        const alarm = await chrome.alarms.get(alarmName);
        const alarmSynced = enabled ? alarm?.periodInMinutes === 60 : !alarm;
        if (alarmSynced && (!enabled || (!job && !due(settings.intervalDays, settings.lastSuccess)))) {
            return;
        }
    }
    return exclusive(async () => {
        const { settings, pending: job } = await readEntries("settings", "pending");
        check(!manual || settings?.secretKey === configuration, "服务器配置已改变，请刷新");
        if (!settings) {
            return;
        }
        if (settings.readOnly) {
            check(!manual, "当前设备目录只读，请先在 WebDAV 管理页允许写入");
            await schedule(false);
            return;
        }
        if (!manual) {
            const enabled = settings.intervalDays > 0;
            await schedule(enabled);
            if (!enabled) {
                return;
            }
        }
        if (!manual && !job && !due(settings.intervalDays, settings.lastSuccess)) {
            return;
        }
        const timer = globalThis.setInterval(() => {
            void chrome.runtime.getPlatformInfo().catch(() => undefined);
        }, 20000);
        try {
            return await publish(settings, job);
        } catch (e) {
            const error = e instanceof Error ? e.message : "备份失败";
            const current = await read("settings");
            if (current) {
                await save({ settings: { ...current, error } });
            }
            throw e;
        } finally {
            globalThis.clearInterval(timer);
        }
    });
}

async function publish(settings: Settings, job: Pending | undefined) {
    const dav = await connect(settings, false);
    if (__FIREFOX__ && job && job.includeSettings !== (await chrome.permissions.contains(settingsPermission()))) {
        job = undefined;
    }
    // 不续传无法验证格式的断点，按当前数据重新生成快照。
    if (job && (job.payload !== payload || !validManifest(job.meta))) {
        job = undefined;
    }
    const resume = !!job;
    let file: Blob;
    if (job) {
        const frozen = await read("snapshot");
        check(frozen, "找不到暂存文件，请断开配置后重新备份");
        file = frozen;
    } else {
        const data = await snapshot();
        if (!data) {
            await save({ settings: { ...settings, error: undefined }, pending: undefined, snapshot: undefined });
            return "暂无观看历史、UP 主偏好或自定义设置，未生成备份";
        }
        file = data.file;
        job = { payload, meta: await manifest(file, data.createdAt, data.records), next: 0 };
        if (__FIREFOX__) {
            job.includeSettings = data.includeSettings;
        }
    }
    if (__FIREFOX__) {
        dav.includeSettings = job.includeSettings;
    }
    const meta = job.meta;
    const firstUpload = !settings.lastSuccess && settings.readOnly === undefined;
    if (firstUpload) {
        // 保存空目录后或断点续传前，其他设备可能已经写入。只认领本任务的文件。
        const files = await deviceFiles(dav);
        if ([...files.keys()].some((name) => !name.startsWith(meta.id + "."))) {
            await save({ settings: { ...settings, readOnly: true, error: undefined } });
            await schedule(false);
            return "目录已有文件，已切换为只读。如需本机写入请点击「允许写入此目录」并确认；如需恢复请先下载旧备份";
        }
    }
    if (!resume) {
        // 必须先一起落盘，再发出第一个写请求。
        await save({ pending: job, snapshot: file });
    }
    // 保留 Firefox 快照的设置授权标记，同时使 Chromium 产物与原包逐字节一致。
    // prettier-ignore
    await upload(dav, job, file, resume, (next) => save({ pending: __FIREFOX__ ? { ...job, next } : { payload, meta, next } }), settings.keepCount === 1);
    const completed = { ...settings, lastSuccess: Date.now(), error: undefined };
    await save({ settings: completed, pending: undefined, snapshot: undefined });
    try {
        // 首次写入空目录无旧版可清理，不能误删检查后才出现的其他设备文件。
        if (!firstUpload) {
            await prune(dav, settings.keepCount, meta);
        }
    } catch (e) {
        const error =
            e instanceof DavLimitError ? "备份成功，目录超限，已停止清理旧版本" : "备份成功，清理旧版本失败，下次备份后重试";
        await save({ settings: { ...completed, error } });
        return error;
    }
    return resume ? "已完成上次中断的备份" : "备份成功";
}
