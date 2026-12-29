import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { getPart, writePart } from "../../src/background/repository";
import { resultOf, transaction } from "../../src/background/database";
import { creatorTransaction } from "../../src/background/creator-preferences";
import { backupHeader } from "../../src/backup/snapshot";
import { isFinished, percentage } from "../../src/shared/format";
import { summarize } from "../../src/shared/history";
import { parseSource, readFile } from "../../src/transfer/format";
import { convertLegacy } from "../../src/transfer/legacy";
import { applyPlan, exportBackup, preview, verify } from "../../src/transfer/store";
import {
    checkpointKey,
    describePreviewMessage,
    describeSettings,
    describeSource,
    filterSource,
    formatSamples,
    parseCheckpoint,
} from "../../src/transfer/summary";
import { extensionDefaults } from "../../src/shared/extension-settings";
import { bvid, draft, key, remove, write } from "./sample";

const time = "2024-02-29 01:02:03";
const visit = ["已访问", null, null, time, "标题_分集"];
const watch = ["已观看", "01:02:03", "5%", time, "标题_分集"];
const scriptName = "Bilibili视频观看历史记录";
const code =
    "// ==UserScript==\n// @name " + scriptName + "\n// @namespace Bilibili-video-History\n// ==/UserScript==\nthrow Error()";
const data = { [bvid + "?p=2"]: "o" + JSON.stringify(watch) };
const storage = { ts: 5, data };
const row = { ...draft, revision: 4 };
const source = (...records: unknown[]) => parseSource({ history: { records } });
const apply = (plan: Awaited<ReturnType<typeof preview>>) => applyPlan(plan, new AbortController().signal, () => {});

const notices: unknown[] = [];
let defaultPlaybackRate = 1;
Object.assign(globalThis, {
    chrome: {
        storage: {
            local: {
                get: async () => ({ defaultPlaybackRate }),
                set: async (items: Record<string, unknown>) => {
                    notices.push(items["bilirefill:changed"]);
                },
            },
        },
    },
});

test("旧数组保留空位、完整标题、本地时间及百分比，有效进度补充估算时长", () => {
    const sparse = visit.slice();
    delete sparse[1];
    delete sparse[2];
    for (const value of [visit, ["已访问", undefined, undefined, time, "标题_分集"], sparse]) {
        assert.deepEqual(convertLegacy(bvid, value).record, {
            bvid,
            p: 1,
            cid: null,
            partTitle: null,
            title: "标题_分集",
            status: "visited",
            positionSec: null,
            durationSec: null,
            updatedAt: new Date(2024, 1, 29, 1, 2, 3).getTime(),
            legacyTime: time,
            revision: 1,
        });
    }
    const { record } = convertLegacy(bvid + "?p=10", watch);
    assert.equal(record.status, "watched");
    assert.equal(record.p, 10);
    assert.equal(record.positionSec, 3723);
    assert.equal(record.durationSec, 74460);
    assert.equal(record.durationSource, "estimated");
    assert.equal(record.legacyPercent, 5);
    const invalid = convertLegacy(bvid, ["已观看", "90:30", "NaN%", time, null]);
    assert.ok(invalid.warning);
    assert.equal(invalid.record.status, "watched");
    assert.equal(invalid.record.positionSec, 5430);
    assert.equal(invalid.record.legacyPercent, undefined);
    assert.equal(invalid.record.durationSec, null);
    for (const key of [bvid + "?p=0", bvid + "?p=2&x=3", "av123", "other"]) {
        assert.throws(() => convertLegacy(key, visit));
    }
    for (const value of [
        null,
        ["已访问", 0, null, time, ""],
        ["已观看", null, "0%", time, ""],
        ["已观看", "0:60", "0%", time, ""],
        ["已观看", "1:61:01", "1%", time, ""],
        ["已观看", "00:00", "0%", "2022-02-29 01:00:00", ""],
        "o[invalid",
    ]) {
        assert.throws(() => convertLegacy(bvid, value));
    }
});

test("估算时长不改变原百分比或看完状态，缺少有效位置或百分比时不估算", () => {
    for (const [position, percent, expected] of [
        ["02:08:35", "100%", 7715],
        ["00:01", "99%", 1],
        ["01:30", "12.5%", 720],
        ["00:00", "50%", null],
        ["01:30", null, null],
        ["01:30", "0%", null],
        ["01:30", "0.00000000000000001%", null],
    ] as const) {
        const { record } = convertLegacy(bvid, ["已观看", position, percent, time, null]);
        assert.equal(record.status, "watched");
        assert.equal(record.durationSec, expected);
        assert.equal(record.durationSource, expected === null ? undefined : "estimated");
        assert.equal(isFinished(record), percent === "100%");
        assert.equal(percentage(record), record.legacyPercent ?? null);
        assert.equal(percentage(summarize({ bvid }, [record])), record.legacyPercent ?? null);
    }
});

test("旧历史节选允许最末键值的尾逗号，保留标题内容，拒绝其他语法错误", async () => {
    const read = (text: string) => readFile(new File([text], "sample.json"));
    const value = ["已访问", null, null, time, "标题,}"];
    const item = JSON.stringify(value);
    const { source } = await read('{\r\n  "' + bvid + '": ' + item + ",\r\n}\r\n");
    assert.equal(source.rows.length, 1);
    assert.deepEqual(source.rows[0]?.raw, value);
    await assert.rejects(read('{"' + bvid + '":' + item + ",,}"));
    await assert.rejects(read('{"' + bvid + '":' + item.slice(0, -1) + ",]}"));
    await assert.rejects(read('{"format":"bilirefill","version":1,"exportedAt":1,"history":{"records":[]},}'));
});

test("按脚本头提取多脚本 JSON，拒绝同名异源、重复目标和不支持的版本", () => {
    const entry = {
        name: scriptName,
        source: Buffer.from(code).toString("base64"),
        storage: Buffer.from(JSON.stringify(storage)).toString("base64"),
    };
    const other = {
        name: scriptName,
        source: code.replace("Bilibili-video-History", "other"),
        storage: { data: { [bvid]: visit } },
    };
    const parsed = parseSource({ scripts: [other, entry] });
    assert.deepEqual(
        parsed.rows.map((x) => x.record.p),
        [2]
    );
    assert.deepEqual(parsed.issues, []);
    for (const input of [
        { scripts: [entry, entry] },
        { scripts: [other] },
        { scripts: [{ ...entry, storage: null }] },
        { ...backupHeader, version: 2, history: { records: [] }, exportedAt: 1 },
        { ...backupHeader, records: [], exportedAt: 1 },
        {
            ...backupHeader,
            format: "unknown",
            exportedAt: 1,
            settings: extensionDefaults,
            history: { records: [row] },
            up: { records: [] },
        },
        { ...backupHeader, exportedAt: 1, history: { records: [row] }, up: { records: [] } },
        { ...backupHeader, exportedAt: 1, settings: extensionDefaults, history: { records: [row] } },
        null,
    ]) {
        assert.throws(() => parseSource(input));
    }
    const legacy = parseSource({ [bvid]: visit, [bvid + "?p=1"]: visit, [bvid + "?p=2"]: ["已观看"], bad: 1 });
    assert.equal(legacy.duplicates, 1);
    assert.equal(legacy.rows.length, 1);
    assert.deepEqual(
        legacy.issues.map((i) => i.raw),
        [["已观看"], 1]
    );
    const conflict = source(row, { ...row, positionSec: 35 }, { ...row, p: 0 }, { ...row, p: 1, operationId: "injected" });
    assert.equal(conflict.rows.length, 0);
    assert.deepEqual(
        conflict.issues.map((i) => i.kind),
        ["conflict", "conflict", "broken", "broken"]
    );
});

// 用 Node 的 CRC 和压缩实现生成独立的最小 ZIP 样本。
function archive(files: Record<string, string>) {
    const local: Buffer[] = [];
    const directory: Buffer[] = [];
    let offset = 0;
    for (const [name, text] of Object.entries(files)) {
        const filename = Buffer.from(name);
        const bytes = Buffer.from(text);
        const compressed = deflateRawSync(bytes);
        const header = Buffer.alloc(30);
        header.writeUInt32LE(0x04034b50);
        header.writeUInt16LE(20, 4);
        header.writeUInt16LE(8, 8);
        header.writeUInt32LE(crc32(bytes), 14);
        header.writeUInt32LE(compressed.length, 18);
        header.writeUInt32LE(bytes.length, 22);
        header.writeUInt16LE(filename.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50);
        header.copy(central, 6, 4);
        central.writeUInt32LE(offset, 42);
        directory.push(central, filename);
        local.push(header, filename, compressed);
        offset += header.length + filename.length + compressed.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(directory.length / 2, 8);
    end.writeUInt16LE(directory.length / 2, 10);
    end.writeUInt32LE(Buffer.concat(directory).length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, ...directory, end]);
}

test("ZIP 只配对同路径目标脚本和存储，拒绝截断和 CRC 错误", async () => {
    const bytes = archive({
        "a/目标.user.js": code,
        "a/目标.storage.json": JSON.stringify(storage),
        "b/目标.user.js": code.replace(scriptName, "other"),
        "b/目标.storage.json": "invalid",
    });
    const load = (data: Uint8Array) => readFile(new File([Uint8Array.from(data)], "sample.zip"));
    assert.equal((await load(bytes)).source.rows[0]?.record.p, 2);
    await assert.rejects(load(bytes.subarray(0, -1)));
    bytes.writeUInt32LE(0, bytes.indexOf(Buffer.from("504b0102", "hex")) + 16);
    await assert.rejects(load(bytes));
});

test.beforeEach(async () => {
    notices.length = 0;
    defaultPlaybackRate = 1;
    await creatorTransaction("readwrite", (store) => resultOf(store.clear()));
    await transaction("readwrite", (store) => resultOf(store.clear()));
});

test("仅油猴脚本导入估算时长，扩展备份保留原值，重复导入跳过", async () => {
    const old = {
        ...row,
        cid: null,
        positionSec: 3723,
        durationSec: null,
        legacyPercent: 5,
        legacyTime: time,
        title: "标题_分集",
        updatedAt: new Date(2024, 1, 29, 1, 2, 3).getTime(),
    };
    assert.deepEqual(source(old).rows[0]?.record, old);
    const legacy = parseSource(storage);
    await apply(await preview(legacy));
    const imported = { ...old, revision: 1, durationSec: 74460, durationSource: "estimated" };
    assert.deepEqual((await getPart(key)).record, imported);
    assert.equal((await preview(legacy)).skipped, 1);
    const backup = parseSource(JSON.parse(await (await exportBackup()).blob.text()));
    assert.deepEqual(backup.rows[0]?.record, imported);
    assert.equal((await preview(backup)).skipped, 1);
    // 跨设备备份仅将同时间记录的估算时长升级为准确时长时，直接更新且不报同时间冲突；异常短于观看位置仍报冲突；再次导入旧文件自动跳过。
    const shorter = await preview(source({ ...old, durationSec: 3722 }));
    assert.equal(shorter.updated, 0);
    assert.equal(shorter.issues.length, 1);
    assert.equal(shorter.issues[0]?.kind, "conflict");
    const accurate = { ...old, durationSec: 72000 };
    const upgradePlan = await preview(source(accurate));
    assert.equal(upgradePlan.updated, 1);
    assert.deepEqual(upgradePlan.issues, []);
    await apply(upgradePlan);
    assert.deepEqual((await getPart(key)).record, { ...accurate, revision: 2 });
    assert.equal((await preview(legacy)).skipped, 1);
    assert.equal((await preview(source({ ...accurate, durationSec: 71000 }))).issues.length, 1);
});

test("实测时长优先于估算，播放暂未取得时长时不会将估算变成实测", async () => {
    await apply(await preview(parseSource(storage)));
    const imported = (await getPart(key)).record!;
    const next = { ...draft, updatedAt: imported.updatedAt + 1, durationSec: null };
    await writePart({ ...write, record: next, expectedRevision: 1 });
    const pending = (await getPart(key)).record!;
    assert.equal(pending.durationSource, "estimated");
    assert.equal(percentage(pending), null);
    assert.equal(isFinished(pending), false);
    const measured = { ...draft, updatedAt: next.updatedAt + 1, durationSec: 72000 };
    await writePart({ ...write, operationId: "measured", record: measured, expectedRevision: 2 });
    assert.deepEqual((await getPart(key)).record, { ...measured, title: imported.title, revision: 3 });
    assert.equal((await preview(parseSource(storage))).skipped, 1);
    const newer = parseSource({ [bvid + "?p=2"]: ["已观看", "01:00:00", "100%", "2024-03-01 10:00:00", null] });
    await apply(await preview(newer));
    const updated = (await getPart(key)).record!;
    assert.equal(updated.durationSec, 72000);
    assert.equal(updated.durationSource, undefined);
    assert.equal(updated.positionSec, 3600);
    assert.equal(percentage(updated), 5);
    assert.equal(isFinished(updated), false);
});

const creator = { mid: 123, name: "测试", playbackRate: 1.5, updatedAt: 0 };
const upSource = (...records: unknown[]) => parseSource({ up: { records } });
test("部分设置只写入有效字段，无效默认倍速不改变 UP 主去重规则", async (t) => {
    const local: Record<string, unknown> = { defaultPlaybackRate: 1.5, rememberCreator: true, "bilirefill:colorScheme": "dark" };
    const writes: unknown[] = [];
    t.mock.method(chrome.storage.local, "get", async () => ({ ...local }));
    t.mock.method(chrome.storage.local, "set", async (items: Record<string, unknown>) => {
        writes.push(items);
        Object.assign(local, items);
    });
    const patch = { rememberCreator: false, "bilirefill:historyPanelPosition": null };
    const parsed = parseSource({
        settings: { ...patch, defaultPlaybackRate: "1", "bilirefill:colorScheme": "invalid", unknown: "secret" },
        up: { records: [creator] },
    });
    assert.deepEqual(parsed.settings, patch);
    const plan = await preview(parsed);
    assert.equal(plan.rate, 1.5);
    assert.equal(plan.skipped, 1);
    assert.equal(plan.updated, 1);
    const { rule } = describeSettings(parsed.settings!, plan.settings);
    assert.match(rule, /UP 主记忆关闭/);
    assert.match(rule, /默认面板位置/);
    assert.doesNotMatch(rule, /界面主题|默认倍速|secret|undefined/);
    await apply(plan);
    assert.deepEqual(writes, [patch]);
    assert.equal(local["bilirefill:colorScheme"], "dark");
    assert.equal(local.defaultPlaybackRate, 1.5);
    assert.equal((await verify(plan)).matched, 1);
    assert.equal((await preview(parsed)).pending, false);
});

test("UP 主单独导入按本机默认倍速去重，保护并发修改，重复导入不影响观看历史", async () => {
    await writePart(write);
    const previous = await getPart(key);
    const source = upSource(
        creator,
        creator,
        { ...creator, mid: 2, playbackRate: 1 },
        { ...creator, mid: 3, playbackRate: 1, aiSubtitle: true }
    );
    const first = await preview(source);
    assert.equal(first.size, 2);
    assert.equal(first.skipped, 2);
    defaultPlaybackRate = 1.5;
    await assert.rejects(apply(first), /默认倍速/);
    defaultPlaybackRate = 1;
    await apply(first);
    assert.deepEqual(await verify(first), { count: 2, matched: 2 });
    assert.deepEqual(await getPart(key), previous);
    assert.equal(notices.length, 0);
    assert.equal((await preview(source)).skipped, 4);
    const exported = await exportBackup();
    assert.equal(exported.upCount, 2);
    assert.deepEqual(JSON.parse(await exported.blob.text()).up.records, [
        { mid: 3, name: "测试", aiSubtitle: true, updatedAt: 0 },
        creator,
    ]);
    const later = await preview(upSource({ ...creator, updatedAt: 5, playbackRate: 2 }));
    assert.equal(later.updated, 1);
    await creatorTransaction("readwrite", (store) => resultOf(store.put({ ...creator, updatedAt: 3, aiSubtitle: true })));
    await apply(later);
    assert.equal(later.committed, 0);
    assert.equal(later.issues.length, 1);
    assert.equal((await preview(upSource(creator))).skipped, 1);
    assert.equal((await preview(upSource({ ...creator, updatedAt: 3 }))).issues.length, 1);
});

test("混合导入在首批写入前复核默认倍速，包括预检时跳过全部偏好的情况", async () => {
    for (const playbackRate of [1, 1.5]) {
        defaultPlaybackRate = 1;
        const input = parseSource({ history: { records: [row] }, up: { records: [{ ...creator, playbackRate }] } });
        const plan = await preview(input);
        assert.equal(plan.creators.length, playbackRate === 1 ? 0 : 1);
        defaultPlaybackRate = 2;
        await assert.rejects(apply(plan), /默认倍速/);
        assert.equal(plan.committed, 0);
        assert.equal(plan.processed, 0);
        assert.equal((await getPart(key)).revision, 0);
        assert.equal((await preview(input)).size, 2);
    }
});

test("分区结构、非法 UP 主和同一 MID 的冲突均可识别", async () => {
    for (const input of [
        { up: {} },
        { history: null, up: { records: [] } },
        { ...backupHeader, version: 2, up: { records: [creator] } },
    ]) {
        assert.throws(() => parseSource(input));
    }
    const plan = await preview(
        upSource(
            creator,
            { ...creator, name: "其他" },
            { ...creator, mid: 0 },
            { ...creator, playbackRate: 0 },
            { ...creator, aiSubtitle: false },
            { ...creator, extra: "unknown" }
        )
    );
    assert.equal(plan.size, 0);
    assert.equal(plan.issues.filter((i) => i.kind === "broken").length, 4);
    assert.equal(plan.issues.filter((i) => i.kind === "conflict").length, 2);
});

test("两库混合导入跨批暂停和继续，分卷备份中每条偏好仅出现一次", async () => {
    const records = Array.from({ length: 205 }, (_, i) => ({ ...creator, mid: i + 1 }));
    const input = parseSource({ history: { records: [row] }, up: { records } });
    const plan = await preview(input);
    const stop = new AbortController();
    await applyPlan(plan, stop.signal, () => stop.abort());
    assert.equal(plan.committed, 1);
    defaultPlaybackRate = 2;
    await assert.rejects(apply(plan), /默认倍速/);
    assert.equal(plan.committed, 1);
    defaultPlaybackRate = 1;
    await apply(plan);
    assert.equal(plan.committed, 206);
    assert.deepEqual(await verify(plan), { count: 206, matched: 6 });
    assert.equal(notices.length, 1);
    await creatorTransaction("readwrite", (store) => resultOf(store.put({ mid: 900, name: "损坏" })));
    const { parts, damaged } = await exportBackup(1100);
    assert.ok(parts.length > 1);
    assert.deepEqual(damaged, ["UP 900"]);
    const items = [];
    for (const part of parts) {
        assert.ok(part.size <= 1100);
        const { source } = await readFile(new File([part], "part.json"));
        items.push(...source.up!.rows);
        assert.equal((await preview(source)).size, 0);
    }
    assert.deepEqual(items, records);
});

test("版本化快照在空库恢复，删除标记和版本保留，重复导入没有通知和写入", async () => {
    assert.equal((await exportBackup()).count, 0);
    await writePart(write);
    await writePart(remove);
    await writePart({ ...write, record: { ...draft, p: 10 } });
    const { blob, count, deleted } = await exportBackup();
    assert.equal(count, 2);
    assert.equal(deleted, 1);
    const text = await blob.text();
    assert.ok(!text.includes("operationId"));
    const backup = parseSource(JSON.parse(text));
    await transaction("readwrite", (store) => resultOf(store.clear()));
    const plan = await preview(backup);
    assert.equal(plan.added, 1);
    assert.equal(plan.size, 1);
    assert.equal((await getPart(key)).revision, 0);
    await apply(plan);
    assert.equal(plan.committed, 1);
    assert.equal(plan.processed, 1);
    assert.deepEqual(await verify(plan), { count: 1, matched: 1 });
    assert.deepEqual(await getPart(key), { record: null, revision: 2 });
    const repeated = await preview(backup);
    assert.equal(repeated.skipped, 1);
    await apply(repeated);
    assert.equal(notices.length, 1);
    assert.equal((await getPart({ bvid, p: 10 })).revision, 1);
});

test("只有已删除的分 P 时仍能恢复版本，文件内重复和并发跳过均不计数", async () => {
    const deleted = { ...key, status: "deleted", updatedAt: 9999, revision: 2 };
    const input = source(deleted, deleted);
    const plan = await preview(input);
    assert.equal(plan.pending, true);
    assert.equal(plan.size, 0);
    assert.equal(plan.skipped, 0);
    await apply(await preview(input));
    await apply(plan);
    assert.equal(plan.pending, false);
    assert.equal(plan.processed, 0);
    assert.equal(plan.committed, 0);
    assert.equal(plan.skipped, 0);
    assert.deepEqual(await verify(plan), { count: 0, matched: 0 });
    assert.deepEqual(await getPart(key), { record: null, revision: 2 });
    const repeated = await preview(input);
    assert.equal(repeated.pending, false);
    assert.equal(repeated.skipped, 0);
});

test("整批已删除的分 P 不计入进度，继续导入时仍处理后续历史和 UP 主偏好", async () => {
    const deleted = Array.from({ length: 100 }, (_, i) => ({ bvid, p: i + 100, status: "deleted", updatedAt: 1, revision: 2 }));
    const input = parseSource({ history: { records: [...deleted, row, row] }, up: { records: [creator] } });
    const progress: number[] = [];
    const plan = await preview(input, (n) => progress.push(n));
    assert.deepEqual(progress, [0, 1, 2]);
    assert.equal(plan.size, 2);
    assert.equal(plan.skipped, 1);
    const stop = new AbortController();
    await applyPlan(plan, stop.signal, () => stop.abort());
    assert.equal(plan.pending, true);
    assert.equal(plan.processed, 0);
    assert.equal(plan.committed, 0);
    assert.equal((await getPart({ bvid, p: 199 })).revision, 2);
    await apply(plan);
    assert.equal(plan.pending, false);
    assert.equal(plan.processed, 2);
    assert.equal(plan.committed, 2);
    assert.deepEqual(await verify(plan), { count: 2, matched: 2 });
    assert.equal((await preview(input)).skipped, 3);
});

test("本机或备份已删除的分 P 不覆盖已有状态，也不计入冲突和跳过", async () => {
    await writePart(write);
    await writePart(remove);
    await writePart({ ...write, record: { ...draft, p: 10 } });
    const deleted = { bvid, p: 10, status: "deleted", updatedAt: 9999, revision: 2 };
    const plan = await preview(source(row, deleted));
    assert.equal(plan.size, 0);
    assert.equal(plan.skipped, 0);
    assert.deepEqual(plan.issues, []);
    await apply(plan);
    assert.deepEqual(await getPart(key), { record: null, revision: 2 });
    assert.equal((await getPart({ bvid, p: 10 })).record?.positionSec, draft.positionSec);
});

test("文件内同一分 P 涉及删除时隐藏整组冲突和损坏项，保留其他分 P 的报告", async () => {
    const deleted = { ...key, status: "deleted", updatedAt: 2000, revision: 2 };
    const other = { ...row, p: 3 };
    const issues = [other, { ...other, positionSec: 5 }];
    for (const group of [
        [deleted, row],
        [row, { ...row, positionSec: 15 }, deleted],
    ]) {
        const parsed = source(...group, { ...deleted, revision: -1 }, { ...row, revision: 0 }, ...issues);
        const plan = await preview(parsed);
        assert.equal(plan.size, 0);
        assert.deepEqual(
            plan.issues.map((issue) => issue.raw),
            issues
        );
    }
});

test("本机已删除时隐藏文件内冲突、损坏记录和旧脚本提示，预检后删除同样不出现在报告", async () => {
    const input = parseSource({ [bvid + "?p=2"]: ["已观看", "01:30", "坏数据", time, "旧标题"] });
    const plan = await preview(input);
    assert.equal(plan.issues[0]?.kind, "warning");
    await writePart({ ...remove, expectedRevision: 0 });
    await apply(plan);
    assert.equal(plan.committed, 0);
    assert.deepEqual(plan.issues, []);
    assert.deepEqual((await preview(input)).issues, []);
    assert.deepEqual((await preview(parseSource({ [bvid + "?p=2"]: ["已观看"] }))).issues, []);
    const duplicate = source(row, { ...row, positionSec: 1 }, { ...row, revision: -1 });
    assert.deepEqual((await preview(duplicate)).issues, []);
});

test("旧进度、cid 冲突和预检后并发写入均不会误覆盖", async () => {
    await writePart({ ...write, record: { ...draft, p: 10 } });
    const active = { ...row, p: 10 };
    for (const item of [
        { ...active, positionSec: 1 },
        { ...active, cid: 999, updatedAt: 1500 },
        { ...active, status: "visited", positionSec: null, updatedAt: 1500 },
    ]) {
        const plan = await preview(source(item));
        assert.equal(plan.writes.length, 0);
        assert.equal(plan.issues.length, 1);
        assert.equal(plan.issues[0]?.kind, "conflict");
    }
    assert.equal((await preview(source({ ...active, updatedAt: 1 }))).skipped, 1);
    const later = source({ ...active, updatedAt: 1500, cid: null, positionSec: 5 });
    const first = await preview(later);
    assert.equal(first.updated, 1);
    await writePart({ ...write, record: { ...draft, p: 10, updatedAt: 1200 }, expectedRevision: 1, operationId: "other" });
    await apply(first);
    assert.equal(first.committed, 0);
    assert.equal(first.issues.length, 1);
    await apply(await preview(later));
    const result = await getPart({ bvid, p: 10 });
    assert.equal(result.revision, 3);
    assert.equal(result.record?.cid, 123);
    assert.equal(result.record?.positionSec, 5);
    assert.equal((await preview(later)).skipped, 1);
});

test("每批提交后才记录进度，暂停后重新预检只写剩余项，大批量导入合并为单次全量通知", async () => {
    const input = source(...Array.from({ length: 1001 }, (_, i) => ({ ...row, p: i + 100 })));
    const plan = await preview(input);
    const stop = new AbortController();
    await applyPlan(plan, stop.signal, () => stop.abort());
    assert.equal(plan.committed, 100);
    assert.equal(notices.length, 1);
    assert.ok(Array.isArray(notices[0]) && notices[0].length === 100);
    const rest = await preview(input);
    assert.equal(rest.skipped, 100);
    assert.equal(rest.added, 901);
    await apply(rest);
    assert.equal(rest.committed, 901);
    assert.equal(notices.length, 2);
    assert.equal((notices[1] as { operation?: string }).operation, "import");
    const snapshot = await exportBackup();
    assert.equal(snapshot.count, 1001);
    assert.equal(parseSource(JSON.parse(await snapshot.blob.text())).rows.length, 1001);
});

test("整批中止不会递增进度或发通知，原计划可继续", async (t) => {
    const plan = await preview(source({ ...row, p: 20 }, { ...row, p: 21 }));
    const before = notices.length;
    const abort = t.mock.method(IDBObjectStore.prototype, "put", function (this: IDBObjectStore, value: unknown) {
        const request = this.add(value);
        this.transaction.abort();
        return request;
    });
    await assert.rejects(apply(plan));
    abort.mock.restore();
    assert.equal(plan.processed, 0);
    assert.equal(notices.length, before);
    assert.equal((await getPart({ bvid, p: 20 })).revision, 0);
    await apply(plan);
    assert.equal(plan.committed, 2);
});

test("迁移页预检摘要纯函数正确裁剪范围、解析断点并格式化文案与抽样", async () => {
    const full = parseSource({
        ...backupHeader,
        exportedAt: 1000,
        settings: { ...extensionDefaults, defaultPlaybackRate: 1.25 },
        history: {
            records: [
                { ...row, p: 1 },
                { ...row, p: 2, durationSource: "estimated" },
                {
                    ...row,
                    p: 3,
                    status: "deleted",
                    positionSec: null,
                    durationSec: null,
                    cid: null,
                    title: null,
                    partTitle: null,
                },
                { ...row, p: 4 },
                { ...row, p: 5 },
            ],
        },
        up: { records: [creator, { mid: 124, name: "作者2", aiSubtitle: true, updatedAt: 0 }] },
    });
    const onlyHistory = filterSource(full, ["history"]);
    assert.equal(onlyHistory.hasHistory, true);
    assert.equal(onlyHistory.up, undefined);
    assert.equal(onlyHistory.settings, undefined);
    assert.equal(full.up?.rows.length, 2);

    const noHistory = filterSource(full, ["up"]);
    assert.equal(noHistory.hasHistory, false);
    assert.deepEqual(noHistory.rows, []);

    assert.equal(checkpointKey("abc", ["history", "up"]), "bilirefill:transfer:abc:history+up");
    assert.equal(checkpointKey("abc", ["history"]), "bilirefill:transfer:abc:history");
    assert.equal(parseCheckpoint("visible:42"), "42");
    assert.equal(parseCheckpoint("42"), undefined);
    assert.equal(parseCheckpoint(null), undefined);

    const described = describeSource(full, "Asia/Shanghai");
    assert.equal(described.totalRows, 6);
    assert.deepEqual(described.info, [
        "扩展备份 v1",
        "1 个视频 / 4 条有效分 P 记录",
        "其中 1 条时长为估算值",
        "2 条有效 UP 主偏好",
    ]);
    assert.equal(describeSource(parseSource(storage), "Asia/Shanghai").info[0], "旧脚本 · Asia/Shanghai");

    const plan = await preview(full);
    const settingsText = describeSettings(full.settings!, plan.settings);
    assert.equal(settingsText.summary, "扩展设置（计 1 条更新）");
    assert.match(settingsText.rule, /默认倍速 1\.25×/);
    assert.match(settingsText.rule, /与新默认倍速相同的 UP 主倍速将自动清除/);
    assert.equal(describeSettings(full.settings!).summary, "扩展设置与本机一致");

    const samples = formatSamples(plan);
    assert.equal(samples.length, 5);
    assert.equal(samples.filter((line) => line.startsWith(bvid)).length, 3);
    assert.equal(samples.filter((line) => line.includes("UID")).length, 2);

    assert.match(describePreviewMessage(plan, "10"), /^上次已提交 10 条，已重新核对全文件。预检完成，待写入 7 条。$/);
    const onlyDeletedPlan = await preview(source({ ...key, status: "deleted", updatedAt: 9999, revision: 2 }));
    assert.match(describePreviewMessage(onlyDeletedPlan), /防止已删除的记录/);
});
