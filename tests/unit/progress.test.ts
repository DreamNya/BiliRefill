import assert from "node:assert/strict";
import test from "node:test";
import { durationOf, positionOf } from "../../src/content/progress";
import { cardLabel } from "../../src/content/views";
import { percentage } from "../../src/shared/format";
import { summarize } from "../../src/shared/history";
import { bvid, draft, key } from "./sample";

test("每次更新时长只读一次，未知或无效时长记为空", () => {
    let reads = 0;
    const media = {
        get duration() {
            reads++;
            return 180.25;
        },
    };
    assert.equal(durationOf(media), 180.25);
    assert.equal(reads, 1);
    for (const duration of [Infinity, NaN, 0, -1]) {
        assert.equal(durationOf({ duration }), null);
    }
});

test("归零或拖动中不覆盖进度，正常位置可记录", () => {
    const media = { currentTime: 0, seeking: false };
    assert.equal(positionOf(media, "checkpoint", 180), null);
    assert.equal(positionOf({ ...media, currentTime: 83, seeking: true }, "checkpoint", 180), null);
    assert.equal(positionOf({ ...media, currentTime: 83.25 }, "checkpoint", 180), 83.25);
});

test("换源前已经归零也可从 ended 恢复终点", () => {
    const media = { currentTime: 0, seeking: false };
    assert.equal(positionOf(media, "ended", 180), 180);
    assert.equal(positionOf({ ...media, currentTime: 71 }, "ended", null), 71);
});

test("未知时长与无效位置不会生成错误进度", () => {
    const media = { currentTime: 71, seeking: false };
    assert.equal(positionOf(media, "checkpoint", null), 71);
    assert.equal(positionOf({ ...media, currentTime: NaN }, "checkpoint", 180), null);
    assert.equal(positionOf({ ...media, currentTime: -1 }, "checkpoint", 180), null);
    assert.equal(positionOf(media, "checkpoint", 64), 64);
});

test("卡片区分单个分 P 和多 P，百分比封顶且允许时长未知", () => {
    const part = { ...draft, revision: 1 };
    assert.deepEqual(cardLabel(summarize({ bvid }, [part])), { text: "P2 · 已观看 01:30 · 50%", compact: "P2 50%", percent: 50 });
    assert.equal(cardLabel(summarize({ bvid, p: 1 }, [part])), null);
    assert.deepEqual(cardLabel(summarize({ bvid }, [part, { ...part, p: 10 }])), {
        text: "多 P · 2 条",
        compact: "多 P · 2",
        percent: null,
    });
    assert.equal(cardLabel(summarize(key, [{ ...part, durationSec: null, positionSec: 3661 }]))?.text, "P2 · 已观看 01:01:01");
    assert.equal(percentage({ ...part, positionSec: 12, durationSec: 10 }), 100);
    assert.equal(percentage({ ...part, positionSec: 0, durationSec: 10 }), 0);
    assert.equal(percentage({ ...part, positionSec: 2, durationSec: null, legacyPercent: 33 }), 33);
});

test("Evolved 历史默认省略目标分 P 编号，其他分 P 的进度不能冒充当前分 P", () => {
    const p1 = { ...draft, p: 1, revision: 1 };
    const p2 = { ...draft, revision: 1, status: "visited" as const, positionSec: null };
    const target = summarize({ bvid, p: 1 }, [p1]);
    const single = summarize({ bvid }, [p1]);
    assert.deepEqual(cardLabel(single, target, true), cardLabel(single));
    const group = summarize({ bvid }, [p1, p2]);
    assert.equal(cardLabel(group, target, true)?.compact, "50%");
    assert.equal(cardLabel(group, summarize(key, [p2]), true)?.compact, "已访问");
    const missing = cardLabel(single, summarize(key, []), true);
    assert.equal(missing?.compact, "P1 50%");
    assert.equal(missing?.percent, null);
});

test("官方历史只用链接所指分 P 的进度绘制进度条，计数包含其他有效分 P", () => {
    const p1 = { ...draft, p: 1, revision: 1 };
    const p2 = { ...draft, revision: 1, status: "visited" as const, positionSec: null };
    const group = summarize({ bvid }, [p1, p2]);
    const linked = summarize(key, [p2]);
    assert.deepEqual(cardLabel(group, linked), { text: "P2 已访问 · 共 2 条", compact: "P2 已访问 · 共 2 条", percent: null });
    assert.equal(cardLabel(group, summarize({ bvid, p: 1 }, [p1]))?.percent, 50);
    assert.deepEqual(cardLabel(summarize({ bvid }, [p1]), summarize(key, [])), {
        text: "P1 · 已观看 01:30 · 50%",
        compact: "P1 50%",
        percent: null,
    });
});
