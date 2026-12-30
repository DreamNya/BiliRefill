import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { releaseServerData, requestServer, settingsPermission } from "../../src/firefox";
import { Dav } from "../../src/backup/dav";
import { buildBackup, snapshot, unzip } from "../../src/backup/snapshot";
import { manifest } from "../../src/backup/storage";
import { runBackup } from "../../src/backup/runner";
import { readEntries, save } from "../../src/backup/state";
import { transaction, resultOf } from "../../src/background/database";
import { nextBatch, onlineKey, request } from "../../src/history/network";
import { setupMedia } from "../../src/history/media-controls";
import { readFile } from "../../src/transfer/format";
import { draft } from "./sample";

const origin = "https://dav.example.test/*";

test("Firefox 历史页授权、撤销通知和批量请求共用开关；权限失效不消耗冷却或标记失败", async (t) => {
    const values = new Map<string, string>();
    const localStorage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
    };
    const rect = () => ({ top: 0, left: 0, bottom: 100, right: 100, width: 100, height: 100 });
    const button = { textContent: "", setAttribute() {}, onclick: async () => {} };
    const status = { textContent: "" };
    const node = Object.assign(new EventTarget(), {
        getBoundingClientRect: rect,
        querySelector: (query: string): unknown => (query === "img" ? null : node),
        closest: () => ({ dataset: { bvid: draft.bvid } }),
        querySelectorAll: () => [node],
        contains: () => true,
    });
    const document = Object.assign(new EventTarget(), {
        querySelector: (sel: string) => {
            if (sel === "#network-status") {
                return status;
            }
            return sel === "#online" ? button : sel === "dialog[open]" ? null : node;
        },
    });
    const window = Object.assign(new EventTarget(), {
        setTimeout: (fn: () => void) => setTimeout(fn, 0),
        clearTimeout,
    });
    let granted = false;
    let onRemoved: () => Promise<void> = async () => {};
    const permissions = {
        onRemoved: {
            addListener: (fn: typeof onRemoved) => {
                onRemoved = fn;
            },
        },
        onAdded: { addListener() {} },
        request: async () => (granted = true),
        remove: async () => true,
        contains: async (p: { data_collection?: string[] }) => !p.data_collection || granted,
    };
    const local = { onChanged: { addListener() {} }, get: async () => ({}) };
    let finished: () => void = () => {};
    const locks = {
        request: async (_lock: string, _opts: unknown, work: () => Promise<number>) => {
            try {
                return await work();
            } finally {
                finished();
            }
        },
    };
    const mocks = {
        localStorage,
        document,
        window,
        chrome: { permissions, storage: { local } },
        innerWidth: 800,
        innerHeight: 600,
        navigator: { onLine: true, locks },
        requestIdleCallback: () => 1,
        IntersectionObserver: class {
            observe() {}
            disconnect() {}
        },
    };
    for (const [key, value] of Object.entries(mocks)) {
        const old = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { value, configurable: true });
        t.after(() => {
            if (old) {
                Object.defineProperty(globalThis, key, old);
            } else {
                Reflect.deleteProperty(globalThis, key);
            }
        });
    }
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 500 }));
    const revert = t.mock.fn();
    const media = setupMedia(node as unknown as HTMLElement, revert);
    const scan = async () => {
        const done = new Promise<void>((resolve) => {
            finished = resolve;
        });
        media.schedule();
        await done;
        await new Promise((resolve) => setImmediate(resolve));
    };
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(status.textContent, "");
    await button.onclick();
    assert.equal(button.textContent, "关闭联网加载");
    assert.equal(localStorage.getItem(onlineKey), "1");
    // 站点权限一直存在，模拟权限通知或另一页 storage 通知未到达。
    granted = false;
    await scan();
    granted = true;
    localStorage.removeItem(onlineKey);
    await scan();
    assert.equal(nextBatch(), 0);
    assert.equal(fetch.mock.callCount(), 0);
    localStorage.setItem(onlineKey, "1");
    await scan();
    assert.equal(fetch.mock.callCount(), 1);
    granted = false;
    await onRemoved();
    assert.equal(button.textContent, "允许联网加载资料和封面");
    assert.equal(localStorage.getItem(onlineKey), null);
    assert.equal(revert.mock.callCount(), 1);
    assert.match(status.textContent, /已关闭联网加载.*离线.*缓存管理/);
    await button.onclick();
    assert.equal(status.textContent, "");
    await button.onclick();
    assert.match(status.textContent, /已关闭联网加载.*离线.*缓存管理/);
    media.reset();
});

test("Firefox 在第一次 await 前请求授权，测试连接只申请认证信息，保存时再申请备份数据", async () => {
    const calls: unknown[] = [];
    let existing = false;
    let grant = true;
    const permissions = {
        async getAll() {
            return { data_collection: existing ? ["authenticationInfo", "browsingActivity"] : [] };
        },
        async contains(value: unknown) {
            calls.push(value);
            return existing;
        },
        async request(value: unknown) {
            calls.push(value);
            return grant;
        },
    };
    Object.assign(globalThis, { chrome: { permissions } });
    const result = requestServer(origin, false);
    assert.deepEqual(calls, [{ origins: [origin] }, { origins: [origin], data_collection: ["authenticationInfo"] }]);
    assert.deepEqual(await result, { existing: false, added: ["authenticationInfo"] });
    existing = true;
    assert.deepEqual(await requestServer(origin, true), { existing: true, added: ["websiteContent", "websiteActivity"] });
    assert.deepEqual(calls.at(-1), {
        origins: [origin],
        data_collection: ["authenticationInfo", "browsingActivity", "websiteContent", "websiteActivity"],
    });
    grant = false;
    await assert.rejects(requestServer(origin, true), /未获得/);
});

test("Firefox 测试结束只回收新授权，断开保留共享浏览活动和独立的设置授权", async () => {
    const data = new Set(["browsingActivity", "technicalAndInteraction", "websiteActivity"]);
    const permissions = {
        getAll: async () => ({ data_collection: [...data] }),
        contains: async () => false,
        request: async ({ data_collection }: { data_collection: string[] }) => {
            data_collection.forEach((key) => data.add(key));
            return true;
        },
        remove: async ({ data_collection }: { data_collection: string[] }) => {
            data_collection.forEach((key) => data.delete(key));
            return true;
        },
    };
    Object.assign(globalThis, { chrome: { permissions } });
    const { added } = await requestServer(origin, false);
    assert.ok(data.has("authenticationInfo"));
    assert.ok(await releaseServerData(added));
    assert.deepEqual([...data], ["browsingActivity", "technicalAndInteraction", "websiteActivity"]);
    await requestServer(origin, true);
    assert.ok(await releaseServerData());
    assert.deepEqual([...data], ["browsingActivity", "technicalAndInteraction"]);
    permissions.remove = async () => {
        throw new Error("无法清理");
    };
    assert.equal(await releaseServerData(), false);
});

test("Firefox 断点续传时双向变更设置授权均重建快照，撤销站点权限阻止连接", async (t) => {
    let settingsAllowed = true;
    let access = true;
    const permissions = {
        contains: async ({ data_collection }: { data_collection: string[] }) =>
            access && (settingsAllowed || !data_collection.includes("technicalAndInteraction")),
    };
    const storage = {
        local: { get: async () => ({ defaultPlaybackRate: 1.5 }) },
        session: { get: async () => ({ secret: "test" }) },
    };
    Object.assign(globalThis, { chrome: { permissions, storage } });
    const locks = { request: async (_name: string, _opts: unknown, run: (lock: object) => Promise<unknown>) => run({}) };
    const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
    t.after(() => {
        if (previous) {
            Object.defineProperty(navigator, "locks", previous);
        } else {
            Reflect.deleteProperty(navigator, "locks");
        }
    });
    await transaction("readwrite", (store) => resultOf(store.put({ ...draft, revision: 1 })));
    const settings = {
        address: "https://dav.example.test/",
        user: "test",
        device: "pc",
        secretKey: "secret",
        intervalDays: 0,
        keepCount: 1,
        readOnly: false,
    };
    const list = t.mock.method(Dav.prototype, "list", async () => {
        throw new Error("模拟上传中断");
    });
    for (const initial of [true, false]) {
        settingsAllowed = initial;
        const data = (await snapshot())!;
        const meta = await manifest(data.file, data.createdAt, data.records);
        const pending = { payload: "bilirefill:1:bilirefill-history", meta, next: 1, includeSettings: initial };
        await save({ settings, pending, snapshot: data.file });
        settingsAllowed = !initial;
        await assert.rejects(runBackup("secret"), /模拟上传中断/);
        const updated = await readEntries("pending", "snapshot");
        assert.notEqual(updated.pending?.meta.id, meta.id);
        assert.equal(updated.pending?.next, 0);
        assert.equal(updated.pending?.includeSettings, !initial);
        const decoded = JSON.parse(await (await unzip(updated.snapshot!)).text());
        assert.equal(decoded.settings.defaultPlaybackRate, initial ? undefined : 1.5);
        assert.equal(decoded.history.records.length, 1);
    }
    access = false;
    await assert.rejects(runBackup("secret"), /WebDAV 授权已撤销.*重新保存配置/);
    assert.equal(list.mock.callCount(), 2);
});

test("Firefox 未授权设置时远程快照仍可导入历史，本地导出仍包含设置", async () => {
    let allow = false;
    const permissions = {
        async contains(value: unknown) {
            assert.deepEqual(value, settingsPermission());
            return allow;
        },
    };
    const local = { get: async () => ({ defaultPlaybackRate: 1.5 }) };
    Object.assign(globalThis, { chrome: { permissions, storage: { local } } });
    const row = { ...draft, revision: 1 };
    await transaction("readwrite", (store) => resultOf(store.put(row)));
    const read = async (mode: "manual" | "webdav") => {
        const { blob } = await buildBackup(mode);
        const { source } = await readFile(new File([blob], "backup.json"));
        assert.deepEqual(source.rows[0]?.record, row);
        return source.settings;
    };
    assert.equal(await read("webdav"), undefined);
    assert.equal((await read("manual"))?.defaultPlaybackRate, 1.5);
    allow = true;
    assert.equal((await read("webdav"))?.defaultPlaybackRate, 1.5);
});

test("Firefox 撤销权限后阻止下一次分片上传和封面请求，共享浏览记录权限不会开启联网", async (t) => {
    const denied = new Set<string>();
    let online = false;
    const permissions = {
        async contains(value: { data_collection: string[] }) {
            return !value.data_collection.some((key) => denied.has(key));
        },
    };
    Object.assign(globalThis, { chrome: { permissions } });
    const local = { getItem: (key: string) => (key === onlineKey && online ? "1" : null) };
    Object.defineProperty(globalThis, "localStorage", { value: local, configurable: true });
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 201 }));
    const dav = new Dav("https://dav.example.test/", "test", "test", "pc");
    const put = () => dav.put("test.gz.001", new Blob(["test"]));
    const cover = () => request("https://i0.hdslb.com/bfs/archive/test.jpg", new AbortController().signal);
    await put();
    await assert.rejects(cover(), /未授权/);
    online = true;
    await cover();
    denied.add("technicalAndInteraction");
    dav.includeSettings = true;
    await assert.rejects(put(), /授权已撤销/);
    dav.includeSettings = false;
    await put();
    denied.add("browsingActivity");
    await assert.rejects(put(), /授权已撤销/);
    await assert.rejects(cover(), /未授权/);
    denied.add("authenticationInfo");
    await assert.rejects(dav.list(""), /授权已撤销/);
    assert.equal(fetch.mock.callCount(), 3);
});
