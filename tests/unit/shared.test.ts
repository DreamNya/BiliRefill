import assert from "node:assert/strict";
import test from "node:test";
import { parseCardLink, parseVideoLink } from "../../src/content/adapters/video-link";
import { isHistoryDraft, isStoredRecord, summarize } from "../../src/shared/history";
import { isHistoryMessage, type HistoryMessage } from "../../src/shared/protocol";
import { bvid, key, draft, write } from "./sample";

// @ts-expect-error GET_PART 必须明确指定分 P
const missingPart: HistoryMessage = { type: "GET_PART", bvid };

test("裸 BV、显式 P1、乱序参数、相对链接及大小写", () => {
    const parse = (href: string) => parseVideoLink(href, "https://www.bilibili.com/");
    assert.deepEqual(parse("/video/" + bvid), { bvid, p: 1, explicitPart: false, cid: null });
    assert.deepEqual(parse("/video/" + bvid + "?p=1"), { bvid, p: 1, explicitPart: true, cid: null });
    assert.deepEqual(parse("//www.bilibili.com/video/bv1xx411c7mD/?from=test&p=2#x"), { ...key, explicitPart: true, cid: null });
    assert.equal(parse("/video/BV1xx411c7md?p=10")?.bvid, "BV1xx411c7md");
    for (const p of ["", "0", "-1", "1.2", "1e3", "2&p=1", "9007199254740992", "%202"]) {
        assert.equal(parse("/video/" + bvid + "?p=" + p), null);
    }
    for (const url of [
        "https://other.test/video/" + bvid,
        "/video/av123",
        "/video/" + bvid + "/extra",
        "/video/BV1",
        "http://[",
    ]) {
        assert.equal(parse(url), null);
    }
});

test("列表展示从专用路径取 BV，忽略无效链接且不扩大播放识别范围", () => {
    const base = "https://www.bilibili.com/video/" + bvid;
    const parse = (href: string) => parseCardLink(href, base);
    assert.deepEqual(parse("/video/" + bvid), { bvid });
    assert.deepEqual(parse("/video/" + bvid + "?p=1"), { bvid, p: 1 });
    for (const path of ["/list/watchlater", "/list/2", "/medialist/play/1", "/watchlater/play/"]) {
        const href = path + "?p=2&bvid=" + bvid;
        assert.deepEqual(parse(href), key);
        assert.equal(parseVideoLink(href, base), null);
        assert.equal(parse(href + "&bvid=" + bvid), null);
        assert.equal(parse(href + "&p=1"), null);
    }
    for (const path of [
        "",
        "#" + bvid,
        "?p=1",
        "/list/1?aid=1",
        "/list/1?bvid=av123",
        "/other?bvid=" + bvid,
        "//foreign.test/video/" + bvid,
        "javascript:void(0)",
    ]) {
        assert.equal(parse(path), null);
    }
});

test("详情协议只接受单个 BV", () => {
    assert.ok(isHistoryMessage({ type: "LIST_PARTS", bvid }));
    assert.ok(!isHistoryMessage({ type: "LIST_PARTS", ...key }));
    assert.ok(!isHistoryMessage({ type: "LIST_PARTS", bvid: "BV" }));
});

test("记录、删除标记和消息校验", () => {
    assert.ok(isHistoryDraft(draft));
    for (const field of ["title", "partTitle"]) {
        const limit = { ...draft, [field]: "a".repeat(65536) };
        assert.ok(isHistoryDraft(limit));
        assert.ok(isStoredRecord({ ...limit, revision: 1 }));
        const oversized = { ...draft, [field]: "a".repeat(65537) };
        assert.equal(isHistoryDraft(oversized), false);
        assert.equal(isStoredRecord({ ...oversized, revision: 1 }), false);
    }
    assert.ok(isHistoryDraft({ ...draft, cid: null, durationSec: null, status: "visited", positionSec: null }));
    for (const patch of [
        { positionSec: NaN },
        { positionSec: -1 },
        { durationSec: 0 },
        { durationSec: Infinity },
        { durationSource: "unknown" },
        { durationSource: "estimated", durationSec: null },
        { durationSource: "estimated", status: "visited", positionSec: null },
        { status: "visited" },
        { cid: 0 },
        { p: 1.2 },
        { updatedAt: -1 },
        { legacyPercent: 101 },
        { title: 5 },
        { revision: 1 },
    ]) {
        assert.equal(isHistoryDraft({ ...draft, ...patch }), false);
    }
    const deletion = { ...key, status: "deleted", updatedAt: 2000, revision: 1 };
    assert.ok(isStoredRecord(deletion));
    assert.equal(isStoredRecord({ ...deletion, title: "test" }), false);
    assert.equal(isHistoryMessage(missingPart), false);
    assert.ok(isHistoryMessage(write));
    const keys = Array.from({ length: 100 }, (_, i) => ({ bvid, p: i + 1 }));
    assert.ok(isHistoryMessage({ type: "GET_SUMMARIES", keys }));
    for (const input of [
        null,
        {},
        { ...write, expectedRevision: -1 },
        { ...write, operationId: "" },
        { ...write, record: null },
        { type: "GET_SUMMARIES", keys: [...keys, { bvid }] },
        { type: "GET_SUMMARIES", keys: [key, key] },
        { type: "GET_PART", ...key, p: 0 },
    ]) {
        assert.equal(isHistoryMessage(input), false);
    }
});

test("仅 P2、精确匹配、P2 与 P10 聚合及删除", () => {
    const part = { ...draft, revision: 1 };
    const parts = [part];
    assert.equal(summarize({ bvid }, parts).p, 2);
    assert.equal(summarize(key, parts).partCount, 1);
    assert.equal(summarize({ ...key, p: 1 }, parts).status, null);
    assert.equal(summarize({ ...key, p: 10 }, parts).status, null);
    const multiple = summarize({ bvid }, [{ ...part, p: 10, updatedAt: 900 }, part]);
    assert.equal(multiple.status, "multiple");
    assert.equal(multiple.updatedAt, part.updatedAt);
    assert.equal(summarize(key, [part]).updatedAt, part.updatedAt);
    assert.equal(summarize(key, []).updatedAt, null);
    assert.equal(multiple.positionSec, null);
    assert.deepEqual(multiple.versions, [
        { p: 2, revision: 1 },
        { p: 10, revision: 1 },
    ]);
    assert.equal(summarize({ bvid }, [part, { ...key, p: 10, revision: 2, status: "deleted", updatedAt: 10 }]).partCount, 1);
});
