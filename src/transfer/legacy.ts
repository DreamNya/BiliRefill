import { parseIdentity } from "../shared/identity";
import type { StoredRecord } from "../shared/history";

function localTime(value: unknown) {
    if (typeof value !== "string") {
        return null;
    }
    const match = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)$/.exec(value);
    if (!match) {
        return null;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const date = new Date(year, month - 1, day, hour, minute, second);
    // Date 会把 2 月 30 日等非法输入自动滚到下月，逐项回读再接收。
    if (
        date.getTime() < 0 ||
        date.getFullYear() !== year ||
        date.getMonth() + 1 !== month ||
        date.getDate() !== day ||
        date.getHours() !== hour ||
        date.getMinutes() !== minute ||
        date.getSeconds() !== second
    ) {
        return null;
    }
    return date.getTime();
}

function position(value: unknown) {
    if (typeof value !== "string" || !/^(?:\d+:[0-5]\d:[0-5]\d|\d+:[0-5]\d)$/.test(value)) {
        return null;
    }
    const seconds = value.split(":").reduce((total, field) => total * 60 + Number(field), 0);
    return Number.isSafeInteger(seconds) ? seconds : null;
}

export function legacyIdentity(key: string) {
    const match = /^(bv[a-z0-9]{10})(?:\?p=([1-9]\d*))?$/i.exec(key);
    return match && parseIdentity("/video/" + match[1], match[2] ? [match[2]] : []);
}

// 油猴脚本只保存播放位置和取整后的百分比，仅在导入脚本存储时估算时长。
function normalizeLegacyDuration(record: StoredRecord): StoredRecord {
    if (record.status !== "watched" || record.durationSec !== null || !record.positionSec || !record.legacyPercent) {
        return record;
    }
    const durationSec =
        record.legacyPercent === 100 ? record.positionSec : Math.round((record.positionSec * 100) / record.legacyPercent);
    if (!Number.isSafeInteger(durationSec) || durationSec < record.positionSec) {
        return record;
    }
    return { ...record, durationSec, durationSource: "estimated" };
}

export function convertLegacy(key: string, raw: unknown): { record: StoredRecord; warning?: string } {
    const identity = legacyIdentity(key);
    if (!identity) {
        throw new Error("无法识别的旧键或分 P");
    }
    let value = raw;
    if (typeof value === "string") {
        try {
            value = JSON.parse(value.startsWith("o[") ? value.slice(1) : value);
        } catch {
            throw new Error("无法解析旧数组");
        }
    }
    if (!Array.isArray(value) || value.length !== 5) {
        throw new Error("需要五项旧记录");
    }
    const [status, time, percent, legacyTime, title] = value;
    const updatedAt = localTime(legacyTime);
    if (updatedAt === null || (title !== null && typeof title !== "string")) {
        throw new Error("本地日期或标题无效");
    }
    const { bvid, p } = identity;
    const base = { bvid, p, title, partTitle: null, durationSec: null, cid: null, updatedAt, legacyTime, revision: 1 };
    if (status === "已访问" && time == null && percent == null) {
        return { record: { ...base, status: "visited", positionSec: null } };
    }
    if (status !== "已观看") {
        throw new Error("状态或访问空位无效");
    }
    const positionSec = position(time);
    if (positionSec === null) {
        throw new Error("缺少有效播放位置");
    }
    const record: StoredRecord = { ...base, status: "watched", positionSec };
    if (percent != null) {
        const number = typeof percent === "string" && /^\d+(?:\.\d+)?%$/.test(percent) ? Number(percent.slice(0, -1)) : NaN;
        if (!(number >= 0 && number <= 100)) {
            return { record, warning: "已忽略异常百分比，保留有效位置" };
        }
        record.legacyPercent = number;
    }
    return { record: normalizeLegacyDuration(record) };
}
