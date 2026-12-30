import { createDatabase, resultOf } from "../background/database";
import { checkServer } from "../firefox";
import { check } from "./snapshot";
import { Dav, endpoint, originFor, validDevice } from "./dav";
import { decryptPassword, encryptPassword, unlockError, type Credential } from "./credential";
import type { Pending } from "./storage";

export const defaultPolicy = { intervalDays: 0, keepCount: 7 };
export type Settings = typeof defaultPolicy & {
    address: string;
    user: string;
    device: string;
    secretKey: string;
    remember?: boolean;
    // 首次成功前，未设置表示首次上传仍需检查目录，false 表示用户已明确允许接管。
    readOnly?: boolean;
    lastSuccess?: number;
    error?: string;
};
type Entries = { settings: Settings; credential: Credential; pending: Pending; snapshot: Blob };
type Changes = { [K in keyof Entries]?: Entries[K] | undefined };

const stateTransaction = createDatabase("bilirefill-webdav", "state");

function normalizeSettings(value: unknown): Settings | undefined {
    if (!value || typeof value !== "object") {
        return undefined;
    }
    const settings = value as Settings;
    if (
        !validDevice(settings.device) ||
        !Number.isSafeInteger(settings.intervalDays) ||
        settings.intervalDays < 0 ||
        !Number.isSafeInteger(settings.keepCount) ||
        settings.keepCount < 0
    ) {
        return undefined;
    }
    // 仅读取配置，忽略明文密码字段，避免后续状态更新将其写回。
    if ("password" in settings) {
        delete settings.password;
    }
    return settings;
}

export async function read<K extends keyof Entries>(key: K): Promise<Entries[K] | undefined> {
    return (await readEntries(key))[key];
}

export function readEntries<const K extends readonly (keyof Entries)[]>(
    ...keys: K
): Promise<{ [P in K[number]]: Entries[P] | undefined }> {
    return stateTransaction("readonly", async (store) => {
        const values = await Promise.all(keys.map((key) => resultOf(store.get(key))));
        const entries = {} as { [P in K[number]]: Entries[P] | undefined };
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i]!;
            const value: unknown = values[i];
            entries[key as K[number]] = (key === "settings" ? normalizeSettings(value) : value) as Entries[K[number]] | undefined;
        }
        return entries;
    });
}

export async function save(changes: Changes) {
    if ("settings" in changes) {
        check(!changes.settings || !("password" in changes.settings), "禁止写入明文应用密码");
        if (!changes.settings?.remember) {
            changes = { ...changes, credential: undefined };
        }
    }
    await stateTransaction("readwrite", async (store) => {
        await Promise.all(
            Object.entries(changes).map(async ([name, value]) =>
                value === undefined ? resultOf(store.delete(name)) : resultOf(store.put(value, name))
            )
        );
    });
    notifyState();
}

export async function markUnlockError(configuration: string) {
    // 列表请求不持有备份锁，在同一事务里核对配置并仅更新当前配置的错误。
    const changed = await stateTransaction("readwrite", async (store) => {
        const current = normalizeSettings(await resultOf(store.get("settings")));
        if (!current?.remember || current.secretKey !== configuration || current.error === unlockError) {
            return false;
        }
        await resultOf(store.put({ ...current, error: unlockError }, "settings"));
        return true;
    });
    if (changed) {
        notifyState();
    }
}

// 写入已提交，页面通知失败不能导致任务重试。
function notifyState() {
    try {
        const channel = new BroadcastChannel("bilirefill-state");
        channel.postMessage("refresh");
        channel.close();
    } catch {
        /* 页面获得焦点时会重读 */
    }
}
export async function saveConfiguration(changes: Changes & { settings: Settings }, pass: string) {
    const s = changes.settings;
    if (s.remember) {
        const credential = await encryptPassword(s, pass);
        await save({ ...changes, credential });
    } else {
        await chrome.storage.session.set({ [s.secretKey]: pass });
        try {
            await save(changes);
        } catch (error) {
            try {
                await chrome.storage.session.remove(s.secretKey);
            } catch {
                // 会话清理失败不能掩盖原始写入错误。
            }
            throw error;
        }
    }
}

export async function hasPassword(s: Settings) {
    if (!s.remember) {
        return !!(await password(s));
    }
    // 展示状态只查询记录是否存在，不读取密钥，也不解密。
    return (
        s.error !== unlockError &&
        (await stateTransaction("readonly", (store) => resultOf(store.getKey("credential")))) !== undefined
    );
}

export async function password(s: Settings) {
    if (s.remember) {
        return decryptPassword(s, await read("credential"));
    }
    const value: unknown = (await chrome.storage.session.get(s.secretKey))[s.secretKey];
    return typeof value === "string" ? value : "";
}
export async function connect(s: Settings, foreground = false) {
    const pass = await password(s);
    check(pass, "浏览器已重启，请输入应用密码解锁");
    if (__FIREFOX__) {
        await checkServer(originFor(endpoint(s.address)), !foreground, false);
    } else {
        check(await chrome.permissions.contains({ origins: [originFor(endpoint(s.address))] }), "请重新授予服务器访问权限");
    }

    return new Dav(s.address, s.user, pass, s.device, foreground ? 120000 : 20000);
}
export function exclusive<T>(work: () => Promise<T>) {
    return navigator.locks.request("bilirefill-publish", { ifAvailable: true }, async (lock) => {
        check(lock, "另一个页面正在备份、删除或修改配置，请稍后重试");
        return work();
    });
}
export function watchState(update: () => void) {
    const channel = new BroadcastChannel("bilirefill-state");
    let timer: number | undefined;
    channel.onmessage = () => {
        globalThis.clearTimeout(timer);
        timer = globalThis.setTimeout(update, 35) as unknown as number;
    };
    globalThis.addEventListener("focus", update);
    globalThis.addEventListener("pageshow", update);
}
export const alarmName = "bilirefill-webdav";

export async function schedule(enabled: boolean) {
    if (!enabled) {
        await chrome.alarms.clear(alarmName);
    } else if ((await chrome.alarms.get(alarmName))?.periodInMinutes !== 60) {
        await chrome.alarms.create(alarmName, { periodInMinutes: 60 });
    }
}
