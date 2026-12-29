import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import test from "node:test";
import { resultOf, transaction } from "../../src/background/database";
import type { HistoryRecord } from "../../src/shared/history";
import { localDate, recentDays } from "../../src/history/dates";
import type { Filters } from "../../src/history/protocol";
import { Timeline } from "../../src/history/worker/query";
import { readSnapshot } from "../../src/history/worker/store";
import { convertLegacy } from "../../src/transfer/legacy";
import { draft } from "./sample";

const all: Filters = { keyword: "", status: "all", byPart: false, from: "", to: "" };
const base = { ...draft, revision: 1, updatedAt: new Date(2026, 11, 24, 0, 0).getTime() };
function record(index: number, daysAgo = 0) {
    return { ...base, bvid: "BV" + String(index).padStart(10, "0"), updatedAt: new Date(2026, 11, 24 - daysAgo).getTime() };
}

test("读取进度只累计有效分 P，空库、整批删除和损坏记录不增加条数", async () => {
    const load = async () => {
        const progress: number[] = [];
        const snapshot = await readSnapshot((read) => progress.push(read));
        return { ...snapshot, progress };
    };
    const empty = { progress: [0], records: [], broken: 0 };
    assert.deepEqual(await load(), empty);
    const deleted = Array.from({ length: 2001 }, (_, i) => ({
        bvid: base.bvid,
        p: i + 1,
        status: "deleted",
        updatedAt: 1000,
        revision: i === 999 ? 0 : 1,
    }));
    await transaction("readwrite", async (store) => {
        await Promise.all(deleted.map((row) => resultOf(store.put(row))));
    });
    assert.deepEqual(await load(), empty);
    const first = { ...base, p: 1 };
    const last = { ...base, p: 2001, status: "visited", positionSec: null };
    await transaction("readwrite", async (store) => {
        await resultOf(store.put(first));
        await resultOf(store.put({ ...base, p: 2000, revision: 0 }));
        await resultOf(store.put(last));
    });
    assert.deepEqual(await load(), { progress: [0, 1, 2], records: [first, last], broken: 1 });
});

test("增量更新仅接受新版本，新增、跨日和顺序改变保留当前快照", () => {
    const first = record(1);
    const second = record(2);
    const timeline = new Timeline([first, second]);
    timeline.query(all, 5);
    const next = { ...first, revision: 2, positionSec: 150, updatedAt: first.updatedAt + 1000 };
    assert.deepEqual(timeline.sync([next]).updated, [next]);
    assert.deepEqual(timeline.sync([first, next]).updated, []);
    for (const change of [
        record(3),
        { ...second, revision: 2, updatedAt: first.updatedAt + 2000 },
        { ...record(1, -1), revision: 3 },
    ]) {
        assert.ok(timeline.sync([change]).refresh);
    }
    assert.deepEqual(
        timeline.window(0).groups[0]!.items.map((item) => item.record),
        [next, second]
    );
});

test("删除按分 P 重选代表，筛选成员变化和末屏删除重建日期与行偏移", () => {
    const part = record(1);
    const previous = { ...record(1, 1), p: 1 };
    const timeline = new Timeline([part, previous, record(2)]);
    timeline.query(all, 5);
    const deletion = { bvid: part.bvid, p: part.p, revision: 2, updatedAt: part.updatedAt + 1, status: "deleted" as const };
    const result = timeline.sync([deletion]);
    assert.deepEqual([result.videos, result.valid, result.rebuild], [2, 2, true]);
    assert.deepEqual(
        timeline.window(0).groups.map((day) => [day.count, day.items[0]!.record.p]),
        [
            [1, 2],
            [1, 1],
        ]
    );
    assert.equal(timeline.sync([deletion]).rebuild, false);
    timeline.query({ ...all, status: "unfinished" }, 5);
    assert.ok(timeline.sync([{ ...previous, status: "watched", positionSec: 180, durationSec: 180, revision: 2 }]).rebuild);
    assert.equal(timeline.window(0).matched, 1);
    const last = new Timeline(Array.from({ length: 11 }, (_, i) => record(i)));
    last.query(all, 5);
    last.sync([{ ...deletion, bvid: record(10).bvid }]);
    assert.equal(last.layout(5, 2, 10).start, 0);
});

test("本地时间边界、同一毫秒下 BV 与分 P 顺序、先筛选后合并", () => {
    const entries = [
        record(3),
        { ...record(1), p: 10 },
        record(2),
        record(1),
        { ...record(1), p: 1, updatedAt: base.updatedAt - 1, partTitle: "Part A" },
        { ...record(1), p: 3, updatedAt: new Date(2025, 11, 31, 23, 59).getTime(), title: "跨年" },
    ];
    const timeline = new Timeline(entries);
    assert.equal(timeline.videos, 3);
    const merged = timeline.query(all, 5);
    assert.deepEqual(
        merged.groups[0]!.items.map((item) => item.record),
        [record(1), record(2), record(3)]
    );
    assert.equal(merged.groups[0]!.items[0]!.partCount, 4);
    assert.equal(timeline.query({ ...all, keyword: " pART a " }, 5).groups[0]!.date, "2026-12-23");
    assert.deepEqual(
        timeline.details(record(1).bvid).map((p) => [p.record.p, p.matches]),
        [
            [1, true],
            [2, false],
            [3, false],
            [10, false],
        ]
    );
    assert.equal(timeline.query({ ...all, to: "2026-12-23", from: "2026-12-23" }, 5).groups[0]!.items[0]!.record.p, 1);
    assert.equal(timeline.query({ ...all, to: "2025-12-31" }, 5).groups[0]!.date, "2025-12-31");
    assert.equal(timeline.query({ ...all, from: "2026-12-24", byPart: true }, 5).matched, 4);
    assert.equal(timeline.query({ ...all, keyword: "不存在" }, 5).rows, 0);
    assert.equal(timeline.query({ ...all, keyword: record(1).bvid.toLowerCase(), byPart: true }, 5).matched, 4);
});

test("时长预设按原始秒数划分，自定义范围包含两端", () => {
    const entries = [null, 599.99, 600, 3600, 3600.01].map((durationSec, i) => ({ ...record(i), durationSec }));
    const timeline = new Timeline(entries);
    const durations = (duration?: Filters["duration"]) =>
        timeline.query({ ...all, duration }, 5).groups.flatMap((g) => g.items.map((item) => item.record.durationSec));
    assert.deepEqual(durations(), [null, 599.99, 600, 3600, 3600.01]);
    assert.deepEqual(durations("short"), [599.99]);
    assert.deepEqual(durations("medium"), [600, 3600]);
    assert.deepEqual(durations("long"), [3600.01]);
    assert.deepEqual(durations({ minMinutes: 10, maxMinutes: 10 }), [600]);
    assert.deepEqual(durations({ minMinutes: 0, maxMinutes: 0 }), []);
});

test("旧脚本的已看完记录按估算时长筛选，重新播放后使用实测时长", () => {
    const { record: legacy } = convertLegacy("BV1WSUCzBErE", ["已观看", "02:08:35", "100%", "2026-12-23 12:00:00", null]);
    assert.equal(legacy.status, "watched");
    const timeline = new Timeline([legacy, { ...record(1), durationSec: 4000 }]);
    const view = timeline.query({ ...all, duration: "long" }, 5);
    assert.deepEqual(
        view.groups.map((group) => group.date),
        ["2026-12-24", "2026-12-23"]
    );
    const custom = { ...all, duration: { minMinutes: 120, maxMinutes: 130 }, status: "finished" } as const;
    assert.equal(timeline.query(custom, 5).groups[0]!.items[0]!.record.bvid, legacy.bvid);
    assert.equal(legacy.durationSec, 7715);
    assert.equal(legacy.durationSource, "estimated");
    const measured = { ...legacy, revision: 2, durationSec: 8000 };
    delete measured.durationSource;
    assert.ok(timeline.sync([measured]).rebuild);
    assert.equal(timeline.query({ ...custom, status: "all" }, 5).matched, 0);
});

test("未看完的旧记录只在进度足以确定时长范围时命中，取整后跨界的结果不猜测", () => {
    const watched = (i: number, positionSec: number, legacyPercent?: number) => ({
        ...record(i),
        durationSec: null,
        positionSec,
        legacyPercent,
    });
    const timeline = new Timeline([
        watched(1, 120, 50),
        watched(2, 600, 50),
        watched(3, 2400, 50),
        watched(4, 1800, 50),
        watched(5, 3800),
        watched(6, 0, 0),
        watched(7, 30),
        { ...record(8), status: "visited", positionSec: null, durationSec: null },
        watched(9, 18, 0),
        watched(10, 2, 0.2),
    ]);
    const ids = (duration: Filters["duration"]) =>
        timeline.query({ ...all, duration }, 5).groups.flatMap((g) => g.items.map((item) => Number(item.record.bvid.slice(2))));
    assert.deepEqual(ids("short"), [1]);
    assert.deepEqual(ids("medium"), [2]);
    assert.deepEqual(ids("long"), [3, 5, 9]);
    assert.deepEqual(ids({ minMinutes: 60, maxMinutes: Infinity }), [3, 5, 9]);
    assert.deepEqual(ids({ minMinutes: 70, maxMinutes: 90 }), [3]);
    assert.deepEqual(ids({ minMinutes: 0, maxMinutes: 60 }), [1, 2]);
});

test("先按分 P 时长筛选再合并，时长更新后重选代表记录", () => {
    const latest = { ...record(1), p: 1, durationSec: null };
    const previous = { ...record(1, 1), p: 2, durationSec: 900 };
    const timeline = new Timeline([latest, previous]);
    const view = timeline.query({ ...all, duration: "medium" }, 5);
    assert.equal(view.groups[0]!.items[0]!.record.p, 2);
    assert.deepEqual(
        timeline.details(latest.bvid).map((part) => part.matches),
        [false, true]
    );
    assert.ok(timeline.sync([{ ...latest, durationSec: 600, revision: 2 }]).rebuild);
    assert.equal(timeline.window(0).groups[0]!.items[0]!.record.p, 1);
});

test("已看完按原始进度判断，旧版百分比、未知时长、仅访问互不混淆", () => {
    const entries: HistoryRecord[] = [
        { ...record(1), durationSec: 100, positionSec: 99.9 },
        { ...record(2), durationSec: null, legacyPercent: 100 },
        { ...record(3), status: "visited", positionSec: null },
        { ...record(4), positionSec: 180 },
        { ...record(5), durationSec: null },
        { ...record(6), positionSec: 0, durationSec: 0 },
    ];
    const timeline = new Timeline(entries);
    const ids = (status: Filters["status"]) =>
        timeline.query({ ...all, status }, 5).groups[0]!.items.map((x) => Number(x.record.bvid.slice(2)));
    assert.deepEqual(ids("visited"), [3]);
    assert.deepEqual(ids("watched"), [1, 2, 4, 5, 6]);
    assert.deepEqual(ids("finished"), [2, 4]);
    assert.deepEqual(ids("unfinished"), [1, 5, 6]);
});

test("以整天匹配数标注跨组标题，12、3、8 个视频分成 10、5、8 个", () => {
    const entries = Array.from({ length: 23 }, (_, i) => record(i, i < 12 ? 0 : i < 15 ? 1 : 2));
    const timeline = new Timeline(entries);
    const first = timeline.query(all, 5);
    const second = timeline.window(2);
    const third = timeline.window(4);
    assert.deepEqual(
        [first, second, third].map((v) => [v.start, v.end, v.rows]),
        [
            [0, 10, 6],
            [10, 15, 6],
            [15, 23, 6],
        ]
    );
    assert.deepEqual(
        second.groups.map((g) => [g.date, g.count, g.items.length]),
        [
            ["2026-12-24", 12, 2],
            ["2026-12-23", 3, 3],
        ]
    );
    for (let columns = 1; columns <= 5; columns++) {
        const { rows } = timeline.query(all, columns);
        const output = [];
        for (let row = 0; row < rows; row += 2) {
            const view = timeline.window(row);
            assert.ok(view.end - view.start <= columns * 2);
            output.push(...view.groups.flatMap((g) => g.items.map((item) => item.record)));
        }
        assert.deepEqual(output, entries);
    }
});

test("自然日快捷范围包含当日，跨年和闰年按本地日历计算", () => {
    assert.equal(localDate(new Date(2026, 0, 1, 0, 1)), "2026-01-01");
    assert.deepEqual(recentDays(7, new Date(2026, 0, 1, 23, 59)), { from: "2025-12-26", to: "2026-01-01" });
    assert.deepEqual(recentDays(30, new Date(2024, 2, 1)), { from: "2024-02-01", to: "2024-03-01" });
});

test("单行和双行切换保留原首条，每天尾部空白不挤入其他日期", () => {
    const counts = [1, 5, 6, 10, 11];
    let id = 0;
    const entries = counts.flatMap((count, day) => Array.from({ length: count }, () => record(id++, day)));
    const timeline = new Timeline(entries);
    const first = timeline.query(all, 5);
    assert.equal(first.rows, 9);
    assert.deepEqual(
        first.groups.map((g) => g.items.length),
        [1, 5]
    );
    assert.deepEqual(
        timeline.window(8).groups.map((g) => g.items.length),
        [1]
    );
    for (const columns of [1, 2, 3, 4, 5]) {
        for (const lines of [1, 2] as const) {
            for (let i = 0; i < entries.length; i++) {
                const view = timeline.layout(columns, lines, i);
                assert.ok(view.start <= i && view.end > i);
                assert.equal(view.row % lines, 0);
                assert.ok(view.end - view.start <= columns * lines);
                assert.ok(view.groups.length <= lines);
            }
        }
    }
    const sparse = new Timeline(entries.slice(0, 5).map((_, i) => record(i, i)));
    assert.equal(sparse.query(all, 5).end, 2);
    assert.equal(sparse.window(4).end, 5);
});
