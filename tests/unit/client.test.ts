import assert from "node:assert/strict";
import test from "node:test";
import { advance } from "../../src/content/cards";
import { HistoryClient } from "../../src/content/history-client";
import { summarize } from "../../src/shared/history";
import type { Change, HistoryMessage } from "../../src/shared/protocol";
import { changeKey } from "../../src/shared/protocol";
import { bvid, draft, key } from "./sample";

function mock(sendMessage: (message: HistoryMessage) => unknown) {
    Object.assign(globalThis, { chrome: { runtime: { id: "test", sendMessage } } });
    return new HistoryClient();
}

test("先订阅再读，删除直接生效，普通切回不补读，缓存恢复时校准", async () => {
    const pending: Array<(result: unknown) => void> = [];
    const client = mock(() => new Promise((resolve) => pending.push(resolve)));
    const listeners = new Set<(changes: unknown, area: string) => void>();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    Object.assign(globalThis, { window: new EventTarget(), document: doc });
    Object.assign(chrome, {
        storage: { onChanged: { addListener: listeners.add.bind(listeners), removeListener: listeners.delete.bind(listeners) } },
    });
    const versions: number[] = [];
    const stop = client.observePart(key, (reply) => {
        if (reply.ok) {
            versions.push(reply.data.revision);
        }
    });
    function notify(p: number, operation = "delete") {
        for (const fn of listeners) {
            fn({ [changeKey]: { newValue: { bvid, p, eventId: "evt", operationId: "op", revision: 2, operation } } }, "local");
        }
    }
    notify(1);
    assert.equal(pending.length, 1);
    notify(2, "save");
    assert.equal(pending.length, 1);
    notify(2);
    const finish = async (index: number, revision: number) => {
        pending[index]?.({ ok: true, data: { record: null, revision } });
        await new Promise<void>((resolve) => setImmediate(resolve));
    };
    await finish(0, 1);
    assert.deepEqual(versions, [2]);
    notify(2);
    assert.equal(pending.length, 1);
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(pending.length, 1);
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await finish(1, 3);
    assert.deepEqual(versions, [2, 3]);
    stop();
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(listeners.size, 0);
    assert.equal(pending.length, 2);
});

test("同一轮通知只补读缺少的最新版本，失败后由实际事件触发恢复", async () => {
    const pending: Array<(result: unknown) => void> = [];
    const client = mock(() => new Promise((resolve) => pending.push(resolve)));
    const listeners = new Set<(changes: unknown, area: string) => void>();
    Object.assign(globalThis, { window: new EventTarget(), document: new EventTarget() });
    Object.assign(chrome, {
        storage: { onChanged: { addListener: listeners.add.bind(listeners), removeListener: listeners.delete.bind(listeners) } },
    });
    const versions: number[] = [];
    const stop = client.observePart(key, (r) => versions.push(r.ok ? r.data.revision : -1));
    const finish = async (i: number, revision: number) => {
        pending[i]?.(
            revision < 0
                ? { ok: false, error: { code: "STORAGE_UNAVAILABLE", message: "读失败" } }
                : { ok: true, data: { revision, record: { ...draft, revision } } }
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
    };
    await finish(0, -1);
    stop.retry();
    stop.retry();
    for (const revision of [2, 3, 4]) {
        for (const fn of listeners) {
            fn(
                { [changeKey]: { newValue: { ...key, eventId: "evt", operationId: "op", revision, operation: "save" } } },
                "local"
            );
        }
    }
    assert.equal(pending.length, 2);
    await finish(1, 2);
    assert.equal(pending.length, 3);
    await finish(2, 4);
    stop.retry();
    assert.deepEqual(versions, [-1, 4]);
    assert.equal(pending.length, 3);
    stop();
    assert.equal(listeners.size, 0);
});

test("前一笔失败时重新核对排队快照，不复活删除、不覆盖新进度或不同 cid", async () => {
    for (const scenario of ["lost", "conflict", "deleted", "newer", "cid", "empty"]) {
        const sent: HistoryMessage[] = [];
        const client = mock((message) => {
            sent.push(message);
            if (message.type === "GET_PART") {
                const revision = scenario === "empty" ? 0 : 2;
                const record =
                    scenario === "deleted" || !revision
                        ? null
                        : {
                              ...draft,
                              revision,
                              updatedAt: scenario === "newer" ? 3000 : 1000,
                              cid: scenario === "cid" ? 999 : draft.cid,
                          };
                return { ok: true, data: { record, revision } };
            }
            if (message.type !== "SAVE_PART") {
                throw Error();
            }
            if (message.record.positionSec === 90) {
                if (scenario === "lost" || scenario === "empty") {
                    throw Error("channel closed");
                }
                return { ok: false, error: { code: "CONFLICT", message: "版本冲突" } };
            }
            const revision = message.expectedRevision + 1;
            return { ok: true, data: { record: { ...message.record, revision }, revision } };
        });
        const version = scenario === "empty" ? 0 : 1;
        const first = client.savePart(draft, version);
        const last = client.savePart({ ...draft, positionSec: 97, updatedAt: 2000 }, version);
        assert.equal((await first).ok, false);
        const allowed = ["lost", "conflict", "empty"].includes(scenario);
        assert.equal((await last).ok, allowed, scenario);
        assert.equal(sent.filter((m) => m.type === "GET_PART").length, 1);
        const final = sent.at(-1);
        if (allowed) {
            assert.ok(final?.type === "SAVE_PART");
            assert.equal(final.expectedRevision, scenario === "empty" ? 0 : 2);
            assert.equal(final.record.positionSec, 97);
        } else {
            assert.equal(final?.type, "GET_PART");
        }
    }
});

test("保存中扩展重载只停止一次，放弃重试、排队快照和后续读写", async () => {
    let calls = 0;
    let stopped = 0;
    mock(() => {
        calls++;
        throw Error("Extension context invalidated.");
    });
    const client = new HistoryClient(() => stopped++);
    const first = client.savePart(draft, 0);
    const last = client.savePart({ ...draft, positionSec: 99 }, 0);
    const reader = client.getPart(key);
    for (const result of await Promise.all([first, last, reader])) {
        assert.ok(!result.ok);
    }
    assert.ok(!(await client.deletePart(key, 1)).ok);
    assert.ok(!(await client.listParts(bvid)).ok);
    assert.equal(stopped, 1);
    assert.equal(calls, 1);
});

test("合并同键快照、锁定身份并串行推进版本", async () => {
    const sent: HistoryMessage[] = [];
    const client = mock((message) => {
        sent.push(message);
        if (message.type !== "SAVE_PART") {
            throw Error();
        }
        const revision = message.expectedRevision + 1;
        return { ok: true, data: { revision, record: { ...message.record, revision } } };
    });
    const snapshot = { ...draft };
    const first = client.savePart(snapshot, 0);
    const obsolete = client.savePart({ ...snapshot, positionSec: 11 }, 0);
    const last = client.savePart({ ...snapshot, positionSec: 12 }, 0);
    snapshot.p = 9;
    assert.equal(sent.length, 1);
    assert.ok((await first).ok);
    assert.equal((await obsolete).ok, false);
    assert.deepEqual(await last, { ok: true, data: { revision: 2, record: { ...draft, positionSec: 12, revision: 2 } } });
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.type === "SAVE_PART" && sent[1].expectedRevision, 1);
});

test("关闭页面不等上一笔回包，立即发送排队的最新进度且不重复发送", async () => {
    const sent: HistoryMessage[] = [];
    const client = mock((message) => {
        sent.push(message);
        if (message.type !== "SAVE_PART") {
            throw Error();
        }
        const revision = message.expectedRevision + 1;
        return { ok: true, data: { revision, record: { ...message.record, revision } } };
    });
    const first = client.savePart(draft, 0);
    const last = client.savePart({ ...draft, positionSec: 94 }, 0);
    client.flushOnExit();
    client.flushOnExit();
    assert.equal(sent.length, 2);
    const [a, b] = sent;
    assert.ok(a?.type === "SAVE_PART" && b?.type === "SAVE_PART");
    assert.equal(b.previousOperationId, a.operationId);
    assert.equal(b.expectedRevision, 1);
    assert.equal(b.record.positionSec, 94);
    assert.ok((await first).ok && (await last).ok);
    assert.equal(sent.length, 2);
});

test("删除优先，丢失应答以相同操作 ID 重试", async () => {
    const sent: HistoryMessage[] = [];
    const client = mock((message) => {
        sent.push(message);
        if (sent.length === 1) {
            throw Error("channel closed");
        }
        if (message.type === "SAVE_PART") {
            return { ok: true, data: { revision: 1, record: { ...draft, revision: 1 } } };
        }
        return { ok: true, data: { revision: 2 } };
    });
    const results = await Promise.all([
        client.savePart(draft, 0),
        client.savePart(draft, 0),
        client.deletePart(key, 0),
        client.savePart(draft, 0),
    ]);
    assert.deepEqual(
        results.map((r) => r.ok),
        [true, false, true, false]
    );
    assert.deepEqual(sent[0], sent[1]);
    assert.equal(sent[2]?.type, "DELETE_PART");
    assert.equal(sent.length, 3);
});

test("批查去重、拆分，并区分空值、损坏响应和通信失败", async () => {
    const lengths: number[] = [];
    const client = mock((message) => {
        if (message.type === "GET_SUMMARIES") {
            lengths.push(message.keys.length);
            return { ok: true, data: message.keys.map((k) => summarize(k, [])) };
        }
        return { ok: true, data: { revision: 0, record: null } };
    });
    const keys = Array.from({ length: 201 }, (_, i) => ({ bvid, p: i + 1 }));
    const reply = await client.getSummaries([...keys, key]);
    assert.ok(reply.ok);
    assert.equal(reply.data.length, 201);
    assert.deepEqual(lengths, [100, 100, 1]);
    assert.ok((await client.getPart(key)).ok);
    for (const broken of [() => undefined, () => ({ ok: true }), () => ({ ok: false }), () => Promise.reject(Error())]) {
        const failure = await mock(broken).getPart(key);
        assert.ok(!failure.ok);
        assert.equal(failure.error.code, "COMMUNICATION_ERROR");
    }
});

test("摘要第二批失败仍保留首批和后续批次，失败键不伪装成未观看", async () => {
    const client = mock((message) => {
        assert.equal(message.type, "GET_SUMMARIES");
        if (message.keys[0]?.p === 101) {
            return { ok: false, error: { code: "STORAGE_UNAVAILABLE", message: "读取失败" } };
        }
        return { ok: true, data: message.keys.map((k) => summarize(k, [])) };
    });
    const keys = Array.from({ length: 201 }, (_, i) => ({ bvid, p: i + 1 }));
    const result = await client.getSummaries(keys);
    assert.ok(result.ok);
    assert.deepEqual(
        result.data.map((s) => s.key),
        [...keys.slice(0, 100), keys[200]]
    );
});

test("卡片查询在通信中断后重试一次，数据库报错不重试，扩展重载后停止发送", async () => {
    let calls = 0;
    const client = mock(() => {
        if (++calls === 1) {
            throw Error("channel closed");
        }
        return { ok: true, data: [summarize(key, [{ ...draft, revision: 1 }])] };
    });
    assert.ok((await client.getSummaries([key])).ok);
    assert.equal(calls, 2);
    const failed = mock(() => {
        calls++;
        return { ok: false, error: { code: "INVALID_RECORD", message: "记录损坏" } };
    });
    assert.ok(!(await failed.getSummaries([key])).ok);
    assert.equal(calls, 3);
    let stopped = false;
    const stale = new HistoryClient(() => (stopped = true));
    Object.assign(chrome.runtime, { id: undefined });
    assert.ok(!(await stale.getSummaries([key])).ok);
    assert.ok(stopped);
    assert.equal(calls, 3);
});

test("快速切回同一分 P 时读取等待最后一次提交，其他分 P 可立即读取", async () => {
    const sent: string[] = [];
    let revision = 0;
    const client = mock((message) => {
        sent.push(message.type);
        if (message.type === "SAVE_PART") {
            revision++;
            return { ok: true, data: { revision, record: { ...message.record, revision } } };
        }
        if (message.type === "DELETE_PART") {
            return { ok: true, data: { revision: ++revision } };
        }
        return { ok: true, data: { revision, record: null } };
    });
    const first = client.savePart(draft, 0);
    const last = client.deletePart(key, 0);
    const current = client.getPart(key);
    const other = client.getPart({ ...key, p: 1 });
    assert.deepEqual(sent, ["SAVE_PART", "GET_PART"]);
    await Promise.all([first, last, other]);
    assert.deepEqual(await current, { ok: true, data: { revision: 2, record: null } });
    assert.deepEqual(sent, ["SAVE_PART", "GET_PART", "DELETE_PART", "GET_PART"]);
});

test("HistoryClient 复用单个存储监听器，大批量导入信号触发全量订阅和在途观测重读", async () => {
    const pending: Array<(result: unknown) => void> = [];
    const client = mock(() => new Promise((resolve) => pending.push(resolve)));
    const listeners = new Set<(changes: unknown, area: string) => void>();
    Object.assign(globalThis, { window: new EventTarget(), document: new EventTarget() });
    Object.assign(chrome, {
        storage: { onChanged: { addListener: listeners.add.bind(listeners), removeListener: listeners.delete.bind(listeners) } },
    });
    const received: Array<{ operation: string; batch: boolean }> = [];
    const unsubCards = client.subscribe(null, (change, batch) => received.push({ operation: change.operation, batch }));
    const versions: number[] = [];
    const stopPart = client.observePart(key, (reply) => {
        if (reply.ok) {
            versions.push(reply.data.revision);
        }
    });
    assert.equal(listeners.size, 1);
    const emit = (newValue: unknown) => {
        for (const fn of listeners) {
            fn({ [changeKey]: { newValue } }, "local");
        }
    };
    // 首次读取在途时收到整批导入信号，应在首次读取结束后自动补读一次。
    emit({ eventId: "bulk-1", operation: "import" });
    assert.deepEqual(received, [{ operation: "import", batch: true }]);
    pending[0]?.({ ok: true, data: { revision: 1, record: { ...draft, revision: 1 } } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pending.length, 2);
    pending[1]?.({ ok: true, data: { revision: 5, record: { ...draft, revision: 5 } } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(versions, [5]);
    // 空闲时再收到导入信号立即重读。
    emit({ eventId: "bulk-2", operation: "import" });
    assert.equal(pending.length, 3);
    pending[2]?.({ ok: true, data: { revision: 6, record: { ...draft, revision: 6 } } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(versions, [5, 6]);
    unsubCards();
    assert.equal(listeners.size, 1);
    stopPart();
    assert.equal(listeners.size, 0);
});

test("cards advance 对不完整的变更摘要安全退回重查而不抛出异常", () => {
    const current = summarize(key, [{ ...draft, revision: 1 }]);
    const baseChange = {
        ...key,
        eventId: "evt-1",
        operationId: "op-1",
        operation: "save" as const,
        revision: 2,
    };
    const nextSummary = summarize(key, [{ ...draft, positionSec: 95, revision: 2 }]);
    assert.deepEqual(advance(current, { ...baseChange, summary: nextSummary }), nextSummary);
    assert.equal(advance(current, { ...baseChange, summary: { partCount: 1 } as unknown as Change["summary"] }), undefined);
    assert.equal(advance(current, { ...baseChange, summary: { partCount: 1, key } as unknown as Change["summary"] }), undefined);
    assert.equal(
        advance(current, {
            ...baseChange,
            summary: { partCount: 1, key, versions: "bad" } as unknown as Change["summary"],
        }),
        undefined
    );
});
