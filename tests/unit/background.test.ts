import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import type { Reply, PartData } from "../../src/shared/protocol";
import { key, write } from "./sample";

test("通知失败不影响提交，重复操作不增加版本或再次通知", async (t) => {
    type Handler = (message: unknown, sender: { id: string }, respond: (reply: Reply<PartData>) => void) => boolean;
    let handle: Handler;
    const set = t.mock.fn(async () => {
        throw new Error("storage.local unavailable");
    });
    const warn = t.mock.method(console, "warn", () => {});
    Object.assign(globalThis, {
        chrome: {
            alarms: { onAlarm: { addListener() {} }, async create() {}, async clear() {} },
            action: { async setBadgeText() {} },
            runtime: {
                onInstalled: { addListener() {} },
                onStartup: { addListener() {} },
                id: "test",
                onMessage: {
                    addListener: (handler: Handler) => {
                        handle = handler;
                    },
                },
            },
            storage: { local: { set }, onChanged: { addListener() {} } },
        },
    });
    await import("../../src/background/main");
    function request(message: unknown) {
        return new Promise<Reply<PartData>>((resolve) => {
            assert.ok(handle(message, { id: "test" }, resolve));
        });
    }
    const saved = await request(write);
    assert.deepEqual(saved, { ok: true, data: { record: { ...write.record, revision: 1 }, revision: 1 } });
    assert.deepEqual(await request(write), saved);
    assert.deepEqual(await request({ type: "GET_PART", ...key }), saved);
    assert.equal(set.mock.callCount(), 1);
    assert.equal(warn.mock.callCount(), 1);
});
