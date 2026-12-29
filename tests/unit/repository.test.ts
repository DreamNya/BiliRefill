import "fake-indexeddb/auto";
import { forceCloseDatabase } from "fake-indexeddb";
import assert from "node:assert/strict";
import test from "node:test";
import { transaction, resultOf } from "../../src/background/database";
import { getPart, getSummaries, listParts, writePart } from "../../src/background/repository";
import { bvid, key, draft, write, remove } from "./sample";

test("首次建库、关闭重开、操作重试、删除和重新进入", async () => {
    assert.deepEqual(await getPart(key), { record: null, revision: 0 });
    const first = await writePart(write);
    assert.equal(first.data.revision, 1);
    const db = await transaction("readonly", async (store) => store.transaction.db);
    assert.equal(db.version, 1);
    assert.deepEqual([...db.objectStoreNames], ["records"]);
    const closed = new Promise((resolve) => db.addEventListener("close", resolve, { once: true }));
    // @ts-expect-error fake-indexeddb 6.2.9 的声明误将数据库实例写为构造函数
    forceCloseDatabase(db);
    await closed;
    assert.deepEqual((await getPart(key)).record, { ...draft, revision: 1 });
    assert.deepEqual(await writePart(write), { ...first, duplicate: true });
    await assert.rejects(writePart({ ...write, record: { ...draft, positionSec: 99 } }), { code: "CONFLICT" });
    const deletion = await writePart(remove);
    assert.deepEqual(await writePart(remove), { ...deletion, duplicate: true });
    assert.deepEqual(await getPart(key), { record: null, revision: 2 });
    await assert.rejects(writePart({ ...write, expectedRevision: 1, operationId: "late" }), { code: "CONFLICT" });
    assert.equal((await getSummaries([{ bvid }]))[0]?.partCount, 0);
    assert.deepEqual(await listParts(bvid), []);
    const row = await transaction("readonly", (store) => resultOf(store.get([bvid, key.p])));
    assert.deepEqual(Object.keys(row).sort(), ["bvid", "operationId", "p", "revision", "status", "updatedAt"]);
    assert.equal((await writePart({ ...write, expectedRevision: 2, operationId: "revisit" })).data.revision, 3);
});

test("两个窗口只能有一个提交成功，已知 cid、采样时间和观看状态受保护", async () => {
    const bvid = "BV1xx411c7mE";
    const key = { bvid, p: 2 };
    await writePart({ ...write, record: { ...draft, ...key } });
    const record = { ...draft, bvid, p: 10 };
    const save = { ...write, record };
    const results = await Promise.allSettled([writePart(save), writePart({ ...save, operationId: "another" })]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.ok(results.some((r) => r.status === "rejected" && r.reason.code === "CONFLICT"));
    const update = { ...save, operationId: "update", expectedRevision: 1 };
    await assert.rejects(writePart({ ...update, record: { ...record, cid: 789 } }), { code: "CID_CONFLICT" });
    await assert.rejects(writePart({ ...update, record: { ...record, updatedAt: 999 } }), { code: "CONFLICT" });
    await assert.rejects(writePart({ ...update, record: { ...record, status: "visited", positionSec: null } }), {
        code: "CONFLICT",
    });
    const result = await writePart({ ...update, record: { ...record, cid: null, positionSec: 10, updatedAt: 1001 } });
    assert.equal(result.data.record?.cid, 123);
    assert.equal(result.data.record?.positionSec, 10);
    const summaries = await getSummaries([{ bvid }, key, { bvid, p: 1 }, { bvid, p: 10 }]);
    assert.deepEqual(
        (await listParts(bvid)).map((r) => [r.p, r.revision]),
        [
            [2, 1],
            [10, 2],
        ]
    );
    assert.deepEqual(
        summaries.map((s) => s.partCount),
        [2, 1, 0, 1]
    );
    assert.deepEqual(
        summaries[0]?.versions.map((v) => v.p),
        [2, 10]
    );
});

test("离页补写必须接续本页的在途操作，不能覆盖另一页的删除", async () => {
    const record = { ...draft, p: 5 };
    await writePart({ ...write, record });
    const last = {
        ...write,
        record: { ...record, positionSec: 111 },
        expectedRevision: 1,
        operationId: "exit",
        previousOperationId: write.operationId,
    };
    assert.equal((await writePart(last)).data.record?.positionSec, 111);
    assert.ok((await writePart(last)).duplicate);
    await writePart({ ...remove, p: 5, expectedRevision: 2 });
    await assert.rejects(writePart({ ...last, expectedRevision: 3, previousOperationId: "another-save" }), { code: "CONFLICT" });
    assert.equal((await getPart(record)).record, null);
});

test("put 成功后中止事务不会写入，损坏值不能静默覆盖", async () => {
    const badKey = { ...key, p: 3 };
    await assert.rejects(
        transaction("readwrite", async (store) => {
            await resultOf(store.put(badKey));
            store.transaction.abort();
        }),
        { code: "STORAGE_UNAVAILABLE" }
    );
    assert.deepEqual(await getPart(badKey), { record: null, revision: 0 });
    await transaction("readwrite", (store) => resultOf(store.put(badKey)));
    await assert.rejects(getPart(badKey), { code: "INVALID_RECORD" });
    await assert.rejects(writePart({ ...write, record: { ...draft, ...badKey } }), { code: "INVALID_RECORD" });
    assert.equal((await getPart({ ...key, p: 4 })).revision, 0);
});

test("摘要跳过损坏的整 BV 和单 P，保留健康和未观看结果，不产生未处理 Promise 拒绝", async () => {
    const brokenBvids = ["BV1xx411c7m1", "BV1xx411c7m2", "BV1xx411c7m3", "BV1xx411c7m4"];
    await transaction("readwrite", async (store) => {
        for (const id of brokenBvids) {
            await resultOf(store.put({ bvid: id, p: 1, broken: true }));
        }
    });
    let unhandled = 0;
    const onUnhandled = () => {
        unhandled++;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
        const empty = { bvid: "BV0000000000" };
        const summaries = await getSummaries([
            { bvid: brokenBvids[0]! },
            { bvid: brokenBvids[1]! },
            key,
            { bvid: brokenBvids[2]!, p: 1 },
            { bvid: brokenBvids[3]!, p: 1 },
            empty,
        ]);
        assert.deepEqual(
            summaries.map((s) => [s.key, s.partCount]),
            [
                [key, 1],
                [empty, 0],
            ]
        );
        await assert.rejects(listParts(brokenBvids[0]!), { code: "INVALID_RECORD" });
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(unhandled, 0);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("版本变动时旧连接自动释放", async () => {
    await getPart(key);
    const upgrade = indexedDB.open("bilirefill-history", 2);
    upgrade.onblocked = () => assert.fail("旧连接未关闭");
    const db = await resultOf(upgrade);
    db.close();
    await assert.rejects(getPart(key), { name: "VersionError" });
});
