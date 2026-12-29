import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import test from "node:test";
import { clearDefaultRate, creatorRequest, creatorTransaction } from "../../src/background/creator-preferences";
import { resultOf } from "../../src/background/database";
import { watchCreatorSettings } from "../../src/content/creator-settings";
import { creatorSettings, isCreatorMessage, type PreferenceChange } from "../../src/shared/creator-preferences";

test("UP 主偏好只存差异，按字段更新，基准变化时保留独立字幕偏好", async () => {
    const settings = { rememberCreator: true, defaultPlaybackRate: 1.25, rememberAISubtitle: true };
    Object.assign(globalThis, { chrome: { storage: { local: { get: async () => settings } } } });
    const read = (mid: number) => creatorRequest({ type: "GET_CREATOR", mid });
    const update = (mid: number, change: PreferenceChange) =>
        creatorRequest({ type: "UPDATE_CREATOR", mid, name: "作者" + mid, change });
    assert.equal(await update(1, { playbackRate: 1.25 }), null);
    await Promise.all([
        update(1, { aiSubtitle: true }),
        update(1, { playbackRate: 1.5 }),
        update(2, { playbackRate: 1.5 }),
        update(3, { playbackRate: 2 }),
    ]);
    const first = await read(1);
    assert.equal(first?.aiSubtitle, true);
    assert.equal(first?.playbackRate, 1.5);
    assert.equal(first?.name, "作者1");
    assert.ok(first?.updatedAt);
    settings.defaultPlaybackRate = 1.5;
    await clearDefaultRate(1.5);
    assert.equal((await read(1))?.aiSubtitle, true);
    assert.equal("playbackRate" in (await read(1))!, false);
    assert.equal(await read(2), null);
    assert.equal((await read(3))?.playbackRate, 2);
    settings.rememberAISubtitle = false;
    await update(1, { aiSubtitle: false });
    assert.equal((await read(1))?.aiSubtitle, true);
    settings.rememberAISubtitle = true;
    await update(1, { aiSubtitle: false });
    assert.equal(await read(1), null);
    settings.rememberCreator = false;
    await update(3, { playbackRate: 1 });
    assert.equal((await read(3))?.playbackRate, 2);
});

test("清理跨页的默认倍速保留字幕的原始修改时间，不影响其他倍速", async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => ({
        mid: i + 100,
        name: "UP",
        playbackRate: 1.25,
        updatedAt: i,
        ...(i % 2 ? { aiSubtitle: true } : {}),
    }));
    await creatorTransaction("readwrite", async (store) => {
        await Promise.all(rows.map((row) => resultOf(store.put(row))));
    });
    await clearDefaultRate(1.25);
    const actual = await creatorTransaction("readonly", (store) => resultOf(store.getAll(IDBKeyRange.lowerBound(100))));
    assert.deepEqual(
        actual,
        rows.filter((row) => row.aiSubtitle).map(({ mid, name, updatedAt }) => ({ mid, name, updatedAt, aiSubtitle: true }))
    );
});

test("UP 主偏好首读失败保留在途变更，后续单项通知可恢复，销毁后停止监听", async () => {
    const listeners = new Set<(changes: Record<string, chrome.storage.StorageChange>, area: string) => void>();
    const notify = (key: string, newValue: unknown, area = "local") => {
        for (const listener of listeners) {
            listener({ [key]: { newValue } }, area);
        }
    };
    let reject!: (error: Error) => void;
    const initial = new Promise((_, fail) => {
        reject = fail;
    });
    Object.assign(globalThis, {
        chrome: {
            runtime: { id: "test" },
            storage: {
                local: { get: () => initial },
                onChanged: { addListener: listeners.add.bind(listeners), removeListener: listeners.delete.bind(listeners) },
            },
        },
    });
    const stop = new AbortController();
    const updates: ReturnType<typeof creatorSettings>[] = [];
    const started = watchCreatorSettings(stop.signal, (settings) => updates.push(settings));
    notify("defaultPlaybackRate", 1.5);
    reject(new Error("read failed"));
    await assert.rejects(started, /read failed/);
    notify("rememberAISubtitle", true, "session");
    notify("unrelated", true);
    notify("rememberCreator", true);
    assert.deepEqual(updates, [
        { rememberCreator: false, defaultPlaybackRate: 1.5, rememberAISubtitle: false },
        { rememberCreator: true, defaultPlaybackRate: 1.5, rememberAISubtitle: false },
    ]);
    stop.abort();
    assert.equal(listeners.size, 0);
    // 没有在途变更时不伪造首读成功，下一次变更仍能生效。
    const retry = new AbortController();
    await assert.rejects(
        watchCreatorSettings(retry.signal, (settings) => updates.push(settings)),
        /read failed/
    );
    assert.equal(updates.length, 2);
    notify("rememberCreator", true);
    assert.deepEqual(updates[2], { rememberCreator: true, defaultPlaybackRate: 1, rememberAISubtitle: false });
    retry.abort();
});

test("设置回退与 UP 主消息校验", () => {
    assert.deepEqual(creatorSettings({ rememberCreator: 1, rememberAISubtitle: "true", defaultPlaybackRate: 4 }), {
        rememberCreator: false,
        rememberAISubtitle: false,
        defaultPlaybackRate: 1,
    });
    const base = { type: "UPDATE_CREATOR", mid: 123, name: "作者" };
    for (const change of [
        { playbackRate: 0 },
        { playbackRate: Infinity },
        { aiSubtitle: 1 },
        { playbackRate: 1, aiSubtitle: true },
        null,
    ]) {
        assert.equal(isCreatorMessage({ ...base, change }), false);
    }
    assert.ok(isCreatorMessage({ ...base, change: { aiSubtitle: false } }));
    assert.equal(isCreatorMessage({ type: "GET_CREATOR", mid: -1 }), false);
});
