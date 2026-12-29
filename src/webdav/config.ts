import { endpoint, originFor } from "../backup/dav";
import { check, day } from "../backup/snapshot";
import type { Settings } from "../backup/state";
import type { Pending } from "../backup/storage";

export type SaveForm = {
    address: string;
    user: string;
    device: string;
    password: string;
    remember: boolean;
    intervalDays: number;
    keepCount: number;
};

export function validatePolicy(intervalDays: number, keepCount: number, now = Date.now()) {
    check(Number.isSafeInteger(intervalDays) && intervalDays >= 0, "自动备份间隔须为非负整数");
    check(Number.isFinite(new Date(now + intervalDays * day).getTime()), "自动备份间隔过大");
    check(Number.isSafeInteger(keepCount) && keepCount >= 0, "保留备份数量须为非负整数");
}

export function isDisableOnly(form: SaveForm, saved: Settings | undefined | null) {
    return !!(
        saved &&
        saved.intervalDays > 0 &&
        form.intervalDays === 0 &&
        !form.password &&
        form.remember === !!saved.remember &&
        form.address === saved.address &&
        form.user === saved.user &&
        form.device === saved.device
    );
}

export function planSettingsSave(
    old: Settings | undefined,
    input: {
        address: string;
        user: string;
        device: string;
        remember: boolean;
        intervalDays: number;
        keepCount: number;
        secretKey: string;
    },
    pending: Pending | undefined
) {
    check(!old || old.device === input.device, "更换设备请先断开配置");
    const same = !!(old && old.address === input.address && old.user === input.user);
    const settings: Settings = {
        address: input.address,
        user: input.user,
        device: input.device,
        secretKey: input.secretKey,
        remember: input.remember,
        intervalDays: input.intervalDays,
        keepCount: input.keepCount,
        lastSuccess: same ? old.lastSuccess : undefined,
    };
    const changes = same ? { settings } : { settings, snapshot: undefined, pending: undefined };
    return { needsConfirm: !!old && !same && !!pending, changes };
}

export function removableOrigin(oldAddress: string | undefined, nextAddress?: string) {
    if (!oldAddress) {
        return undefined;
    }
    const oldUrl = endpoint(oldAddress);
    if (oldUrl.hostname === "api.bilibili.com" || /(^|\.)hdslb\.com$/.test(oldUrl.hostname)) {
        return undefined;
    }
    const oldOrigin = originFor(oldUrl);
    if (nextAddress && originFor(endpoint(nextAddress)) === oldOrigin) {
        return undefined;
    }
    return oldOrigin;
}
