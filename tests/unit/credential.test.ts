import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase, resultOf } from "../../src/background/database";
import { hasPassword, markUnlockError, password, read, save, saveConfiguration } from "../../src/backup/state";
import { encryptPassword, decryptPassword, unlockError } from "../../src/backup/credential";

const settings = {
    address: "https://nas.test/dav/",
    user: "用户名",
    device: "PC",
    secretKey: "config-id",
    remember: true,
    intervalDays: 1,
    keepCount: 7,
};
const secret = "\uFEFF测试:凭据 🔐";
const raw = createDatabase("bilirefill-webdav", "state");

test("WebDAV 每次加密生成独立密钥和 IV，拒绝导出、跨配置解密和篡改", async () => {
    const first = await encryptPassword(settings, secret);
    const second = await encryptPassword(settings, secret);
    assert.equal(first.key.extractable, false);
    await assert.rejects(crypto.subtle.exportKey("raw", first.key));
    assert.equal(first.iv.length, 12);
    assert.notDeepEqual(first.iv, second.iv);
    assert.notDeepEqual(first.ciphertext, second.ciphertext);
    assert.equal(await decryptPassword({ ...settings, intervalDays: 0, keepCount: 0 }, first), secret);
    for (const field of ["address", "user", "secretKey", "device"] as const) {
        await assert.rejects(decryptPassword({ ...settings, [field]: settings[field] + "x" }, first), /请重新输入/);
    }
    await assert.rejects(decryptPassword(settings, { ...first, key: second.key }), /请重新输入/);
    await assert.rejects(decryptPassword(settings, { ...first, iv: second.iv }), /请重新输入/);
    await assert.rejects(decryptPassword(settings, undefined), /请重新输入/);
    const bytes = new Uint8Array(first.ciphertext);
    bytes[0] = bytes[0]! ^ 1;
    await assert.rejects(decryptPassword(settings, first), /请重新输入/);
});

test("WebDAV 读取配置忽略明文密码，不加密也不写回数据库", async (t) => {
    const stored = { ...settings, remember: undefined, password: secret };
    await raw("readwrite", async (store) => {
        await resultOf(store.clear());
        await resultOf(store.put(stored, "settings"));
    });
    const encrypt = t.mock.method(crypto.subtle, "encrypt");
    const s = await read("settings");
    assert.ok(s && !("password" in s));
    assert.equal(encrypt.mock.callCount(), 0);
    assert.equal(await read("credential"), undefined);
    assert.deepEqual(await raw("readonly", (store) => resultOf(store.get("settings"))), stored);
});

test("WebDAV 加密凭据只在连接时解密，拒绝明文写入并在断开时清除", async (t) => {
    await saveConfiguration({ settings }, secret);
    const decrypt = t.mock.method(crypto.subtle, "decrypt");
    const s = await read("settings");
    assert.deepEqual(s, settings);
    assert.equal(await hasPassword(s!), true);
    assert.equal(decrypt.mock.callCount(), 0);
    assert.equal(await password(s!), secret);
    assert.equal(decrypt.mock.callCount(), 1);
    const unsafe = { ...settings, password: secret };
    await assert.rejects(save({ settings: unsafe }), /禁止写入/);
    await save({ settings: undefined });
    assert.equal(await read("credential"), undefined);
    assert.equal(await hasPassword(s!), false);
    await assert.rejects(password(s!), /请重新输入/);
});

test("WebDAV 加密失败不覆盖有效凭据", async (t) => {
    await saveConfiguration({ settings }, secret);
    t.mock.method(crypto.subtle, "encrypt", async () => {
        throw new Error("失败");
    });
    await assert.rejects(saveConfiguration({ settings: { ...settings, secretKey: "another" } }, "new"), /无法加密/);
    assert.equal(await password((await read("settings"))!), secret);
});

test("WebDAV 切换为会话保存时事务失败，回收临时密码并保留原加密凭据", async (t) => {
    await saveConfiguration({ settings }, secret);
    const previous = globalThis.chrome;
    const session: Record<string, string> = {};
    Object.assign(globalThis, {
        chrome: {
            storage: {
                session: {
                    set: async (values: Record<string, string>) => Object.assign(session, values),
                    remove: async (key: string) => {
                        delete session[key];
                    },
                },
            },
        },
    });
    t.after(() => {
        Object.assign(globalThis, { chrome: previous });
    });
    // 不可克隆的值使 IDB 写入失败，验证事务不会只删除原凭据。
    const invalid = { ...settings, secretKey: "new-session", remember: false, invalid: () => {} };
    await assert.rejects(saveConfiguration({ settings: invalid }, "temporary"), { name: "DataCloneError" });
    assert.deepEqual(session, {});
    assert.equal(await password((await read("settings"))!), secret);
});

test("WebDAV 清理临时密码同步抛错或异步失败均保留原始写入错误", async (t) => {
    const previous = globalThis.chrome;
    t.after(() => {
        Object.assign(globalThis, { chrome: previous });
    });
    const invalid = { ...settings, remember: false, invalid: () => {} };
    for (const sync of [true, false]) {
        const remove = t.mock.fn(() => {
            const error = new Error("清理失败");
            if (sync) {
                throw error;
            }
            return Promise.reject(error);
        });
        Object.assign(globalThis, { chrome: { storage: { session: { set: async () => {}, remove } } } });
        await assert.rejects(saveConfiguration({ settings: invalid }, "temporary"), { name: "DataCloneError" });
        assert.equal(remove.mock.callCount(), 1);
    }
});

test("WebDAV 列表解密失败仅标记当前配置，不覆盖新配置或恢复已断开的配置", async () => {
    const current = { ...settings, secretKey: "changed", lastSuccess: 123, readOnly: true };
    await saveConfiguration({ settings: current }, secret);
    await markUnlockError(settings.secretKey);
    assert.deepEqual(await read("settings"), current);
    await markUnlockError(current.secretKey);
    assert.deepEqual(await read("settings"), { ...current, error: unlockError });
    await save({ settings: undefined });
    await markUnlockError(current.secretKey);
    assert.equal(await read("settings"), undefined);
});
