import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { Dav, DavError, DavLimitError, endpoint, fileSize, listing, listingSizes, validDevice } from "../../src/backup/dav";
import { snapshot, day, backupHeader, gzip, unzip, buildBackup, json } from "../../src/backup/snapshot";
import { creatorTransaction } from "../../src/background/creator-preferences";
import { due, runBackup } from "../../src/backup/runner";
import { upload, download, versionPages, manifest, prune, deleteVersion, type Manifest } from "../../src/backup/storage";
import { read, readEntries, save, saveConfiguration } from "../../src/backup/state";
import { isDisableOnly, planSettingsSave, removableOrigin, validatePolicy } from "../../src/webdav/config";
import { readFile } from "../../src/transfer/format";
import { exportBackup, visibleDamage } from "../../src/transfer/store";
import { transaction, resultOf } from "../../src/background/database";
import { draft } from "./sample";
import { extensionDefaults, panelPositionKey, themeKey } from "../../src/shared/extension-settings";
import { schemeKey } from "../../src/shared/color-scheme";
const local = { get: async (): Promise<Record<string, unknown>> => ({}) };
Object.assign(globalThis, { chrome: { storage: { local } } });
const row = { ...draft, revision: 1 };
async function replace(...rows: unknown[]) {
    await transaction("readwrite", async (store) => {
        await resultOf(store.clear());
        for (const r of rows) {
            await resultOf(store.put(r));
        }
    });
}
test("手动导出自动跳过分页末尾的损坏记录，各分卷可预检，WebDAV 仍拒绝不完整快照", async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => ({ ...row, p: i + 1, title: "续杯".repeat(5) }));
    await replace(...rows, { ...row, p: 1000, status: "bad" });
    const { parts, count, damaged } = await exportBackup(12800);
    assert.equal(count, 1000);
    assert.deepEqual(damaged, [JSON.stringify([row.bvid, 1000])]);
    assert.ok(parts.length > 1);
    const result = [];
    for (const part of parts) {
        assert.ok(part.size <= 12800);
        const { source } = await readFile(new File([part], "part.json"));
        result.push(...source.rows.map((r) => r.record));
    }
    assert.deepEqual(
        result,
        rows.filter((r) => r.p !== 1000)
    );
    await assert.rejects(snapshot());
});
test("损坏的已删除记录不进入导出清单，整页跳过后保留有效历史，自动备份失败不暴露键", async () => {
    const deleted = { bvid: row.bvid, p: 501, status: "deleted", updatedAt: 1, revision: 2 };
    const broken = Array.from({ length: 500 }, (_, i) => ({ ...deleted, p: i + 1, revision: 0 }));
    const active = { ...row, p: 502 };
    await replace(...broken, deleted, active);
    const backup = await exportBackup();
    assert.deepEqual(backup.damaged, []);
    assert.equal(backup.historyCount, 1);
    assert.deepEqual(JSON.parse(await backup.blob.text()).history.records, [deleted, active]);
    await assert.rejects(snapshot(), /无法生成完整备份/);
    await replace({ ...deleted, revision: Number.MAX_SAFE_INTEGER }, { ...active, status: "bad" });
    const { damaged } = await exportBackup();
    assert.deepEqual(damaged, [JSON.stringify([active.bvid, active.p])]);
    await assert.rejects(snapshot(), (error: Error) => {
        assert.doesNotMatch(error.message, /BV|501|损坏记录清单/);
        return true;
    });
    await replace({ ...deleted, p: active.p });
    assert.deepEqual(await visibleDamage([...damaged, "UP 900"]), ["UP 900"]);
    await replace();
});
test("受限 WebDAV 清单解析拒绝跨主机、上级目录、错误状态、DTD 和截断", () => {
    const url = endpoint("https://nas.test:8443/dav");
    const entry = (name: string) =>
        "<D:response><D:href>" +
        name +
        "</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
    const xml = '<D:multistatus xmlns:D="DAV:">' + entry("/dav/") + entry("/dav/book/") + "</D:multistatus>";
    assert.equal(listing(xml, url).get("book"), true);
    for (const text of [
        xml.replace("/dav/book/", "https://other.test/dav/book/"),
        xml.replace("book", "%2e%2e"),
        xml.replace("200", "404"),
        "<!DOCTYPE data>" + xml,
        xml.slice(0, -1),
    ]) {
        assert.throws(() => listing(text, url));
    }
    for (const address of ["http://nas.test", "https://user:pw@nas.test", "https://nas.test/../", "https://nas.test/%2f/"]) {
        assert.throws(() => endpoint(address));
    }
    const sizeXml =
        '<D:multistatus xmlns:D="DAV:">' +
        "<D:response><D:href>/dav/</D:href>" +
        "<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>" +
        "<D:propstat><D:prop><D:getcontentlength/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>" +
        "</D:response>" +
        "<D:response><D:href>/dav/a.json.gz</D:href>" +
        "<D:propstat><D:prop><D:resourcetype/><D:getcontentlength>42</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>" +
        "</D:response></D:multistatus>";
    assert.deepEqual(listingSizes(sizeXml, url), new Map([["a.json.gz", 42]]));
    assert.throws(() => listingSizes(sizeXml.replace("42", "-1"), url));
    assert.throws(() => listingSizes(sizeXml.replace("404 Not Found", "500 Internal Server Error"), url));
    // 目录项带 -1 占位大小时应先识别为目录并跳过长度校验，普通文件仍严格拒绝。
    const folderPlaceholderXml =
        '<D:multistatus xmlns:D="DAV:">' +
        "<D:response><D:href>/dav/</D:href>" +
        "<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype><D:getcontentlength>-1</D:getcontentlength></D:prop>" +
        "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>" +
        "<D:response><D:href>/dav/a.json.gz</D:href>" +
        "<D:propstat><D:prop><D:resourcetype/><D:getcontentlength>42</D:getcontentlength></D:prop>" +
        "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>";
    assert.deepEqual(listingSizes(folderPlaceholderXml, url), new Map([["a.json.gz", 42]]));
    // 单文件 Depth: 0 解析支持正常大小、省略/空标签/404 返回 undefined，并拒绝目录或路径不匹配。
    const fileUrl = new URL("a.json.gz", url);
    const singleFileXml = (propstat: string) =>
        '<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/a.json.gz</D:href>' + propstat + "</D:response></D:multistatus>";
    assert.equal(
        fileSize(
            singleFileXml(
                "<D:propstat><D:prop><D:resourcetype/><D:getcontentlength>42</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>"
            ),
            fileUrl
        ),
        42
    );
    assert.equal(
        fileSize(
            singleFileXml("<D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>"),
            fileUrl
        ),
        undefined
    );
    assert.equal(
        fileSize(
            singleFileXml(
                "<D:propstat><D:prop><D:resourcetype/><D:getcontentlength/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>"
            ),
            fileUrl
        ),
        undefined
    );
    assert.equal(
        fileSize(
            singleFileXml(
                "<D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>" +
                    "<D:propstat><D:prop><D:getcontentlength/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>"
            ),
            fileUrl
        ),
        undefined
    );
    assert.throws(() =>
        fileSize(
            singleFileXml(
                "<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>"
            ),
            fileUrl
        )
    );
    // 超过 5,000 项抛 DavLimitError，重复项抛普通 Error（不触发降级）。
    const many =
        '<D:multistatus xmlns:D="DAV:">' +
        entry("/dav/") +
        Array.from(
            { length: 5000 },
            (_, i) =>
                "<D:response><D:href>/dav/f" +
                i +
                "</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>1</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
        ).join("") +
        "</D:multistatus>";
    assert.throws(() => listingSizes(many, url), DavLimitError);
    const dup =
        '<D:multistatus xmlns:D="DAV:">' +
        entry("/dav/") +
        "<D:response><D:href>/dav/a</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>1</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>" +
        "<D:response><D:href>/dav/a</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>1</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>";
    assert.throws(
        () => listingSizes(dup, url),
        (e: Error) => !(e instanceof DavLimitError)
    );
});
test("WebDAV 目录和大小查询超过响应上限时给出目录提示，普通文件保留原错误", async (t) => {
    const dav = new Dav("https://test.invalid/", "test", "test", "PC");
    t.mock.method(
        globalThis,
        "fetch",
        async (_url: URL, options: RequestInit) =>
            new Response(new Uint8Array(4 * 1024 * 1024 + 1), { status: options.method === "PROPFIND" ? 207 : 200 })
    );
    await assert.rejects(dav.list(dav.folder), /目录响应过大/);
    await assert.rejects(dav.sizes(dav.folder), DavLimitError);
    await assert.rejects(dav.get("test", 4096), /文件或解压/);
});

test("WebDAV 删除只接受清单、单文件和现行分卷，旧分卷不会发出请求", async (t) => {
    const dav = new Dav("https://test.invalid/", "test", "test", "PC");
    const requests = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
    const path = dav.folder + "backup";
    assert.throws(() => dav.remove(path + ".json.gz.part-0000"), /只能删除备份文件/);
    assert.equal(requests.mock.callCount(), 0);
    for (const suffix of [".manifest.json", ".json.gz", ".json.gz.001"]) {
        await dav.remove(path + suffix);
    }
    assert.equal(requests.mock.callCount(), 3);
});

test("WebDAV 手动删除先删正文再删清单，中断后可幂等重试并拒绝无效清单", async (t) => {
    const dav = new Dav("https://test.invalid/", "test", "test", "PC");
    const single = await manifest(new Blob(["single"]), 1700000000000, 1);
    const multi: Manifest = {
        ...single,
        version: 2,
        bytes: 1024 * 1024 + 5,
        parts: 2,
    };
    const deleted: string[] = [];
    let failSecond = true;
    t.mock.method(globalThis, "fetch", async (url: URL | string, init?: RequestInit) => {
        assert.equal(init?.method, "DELETE");
        const name = new URL(String(url)).pathname.split("/").pop()!;
        if (failSecond && name.endsWith(".002")) {
            failSecond = false;
            return new Response(null, { status: 503 });
        }
        if (deleted.includes(name)) {
            return new Response(null, { status: 404 });
        }
        deleted.push(name);
        return new Response(null, { status: 204 });
    });

    let progress = 0;
    await assert.rejects(
        deleteVersion(dav, { ...single, parts: 0 }, () => progress++),
        /清单无效/
    );
    assert.deepEqual(deleted, []);
    assert.equal(progress, 0);

    await assert.rejects(
        deleteVersion(dav, multi, () => progress++),
        /503/
    );
    assert.deepEqual(deleted, [multi.id + ".json.gz.001"]);
    assert.equal(progress, 1);

    await deleteVersion(dav, multi, () => progress++);
    assert.deepEqual(deleted, [multi.id + ".json.gz.001", multi.id + ".json.gz.002", multi.id + ".manifest.json"]);
    assert.equal(progress, 3);

    deleted.length = 0;
    await deleteVersion(dav, single, () => progress++);
    assert.deepEqual(deleted, [single.id + ".json.gz", single.id + ".manifest.json"]);
    assert.equal(progress, 4);
});

test("按上次成功的毫秒时间判断，不跨零点提前执行", (t) => {
    const last = new Date(2026, 11, 25, 23, 59).getTime();
    let now = last + 60000;
    t.mock.method(Date, "now", () => now);
    assert.ok(due(1));
    assert.ok(!due(0));
    assert.ok(!due(1, last));
    now = last + day;
    assert.ok(!due(1, last));
    now++;
    assert.ok(due(1, last));
    assert.ok(!due(3, last));
    now += 2 * day;
    assert.ok(due(3, last));
    assert.ok(!due(0, last));
});
test("快照保留删除标记，去掉内部操作 ID；截断、重复键均不能作为 gzip 导入", async () => {
    const deleted = { bvid: row.bvid, p: 3, status: "deleted", updatedAt: 500, revision: 2 };
    await replace({ ...row, operationId: "test" }, deleted);
    const data = (await snapshot())!;
    assert.equal(data.records, 1);
    const load = (file: Blob) => readFile(new File([file], "backup.json.gz"));
    assert.deepEqual(
        (await load(data.file)).source.rows.map((v) => v.record),
        [row, deleted]
    );
    await assert.rejects(load(data.file.slice(0, -2)));
    const compressed = (records: unknown[]) =>
        gzip(
            new Blob([
                JSON.stringify({
                    ...backupHeader,
                    exportedAt: 1,
                    settings: extensionDefaults,
                    up: { records: [] },
                    history: { records },
                }),
            ])
        );
    await assert.rejects(load(await compressed([row, row])), /重复/);
    await assert.rejects(load(await compressed([deleted, deleted])), /重复/);
    await assert.rejects(load(await compressed([{ ...row, p: deleted.p }, deleted])), /重复/);
    await assert.rejects(load(await compressed([{ ...deleted, revision: 0 }])), /无效/);
    await assert.rejects(load(await compressed([row, { ...row, p: 0 }])), /无效/);
    await replace(deleted);
    const onlyDeleted = (await snapshot())!;
    assert.equal(onlyDeleted.records, 0);
    assert.deepEqual(
        (await load(onlyDeleted.file)).source.rows.map((v) => v.record),
        [deleted]
    );
    await replace();
    assert.equal(await snapshot(), undefined);
});

test("WebDAV 分卷按编号合并，与整包共用导入断点，拒绝缺卷、重卷和混选", async () => {
    const file = await gzip(
        new Blob([
            JSON.stringify({
                ...backupHeader,
                exportedAt: 1,
                settings: extensionDefaults,
                up: { records: [] },
                history: { records: [row] },
            }),
        ])
    );
    const one = new File([file.slice(0, 50)], "backup.json.gz.001");
    const two = new File([file.slice(50, 100)], "backup.json.gz.002");
    const three = new File([file.slice(100)], "backup.json.gz.003");
    const full = new File([file], "backup.json.gz");
    assert.deepEqual(await readFile([three, one, two]), await readFile(full));
    await assert.rejects(readFile(one), /选齐/);
    await assert.rejects(readFile([one, three]), /缺失/);
    await assert.rejects(readFile([one, two]), /不完整/);
    await assert.rejects(readFile([one, one, two]), /重复/);
    await assert.rejects(readFile([one, new File([two], "other.json.gz.002")]), /不同备份/);
    await assert.rejects(readFile([full, one]), /同一份/);
});

test("v1 压缩快照逐项过滤设置，拒绝缺失或结构错误的设置分区", async (t) => {
    await replace();
    const settings = {
        ...extensionDefaults,
        [schemeKey]: "dark",
        [themeKey]: "sky-soda",
        [panelPositionKey]: { left: 42, top: 18.5 },
    };
    t.mock.method(local, "get", async () => ({
        ...settings,
        [panelPositionKey]: { ...settings[panelPositionKey], extra: true },
        "bilirefill:changed": { eventId: "test" },
        password: "secret",
        webdav: { address: "https://test.invalid" },
    }));
    const data = (await snapshot())!;
    assert.equal(data.records, 0);
    const load = (blob: Blob) => readFile(new File([blob], "backup.json.gz"));
    const input = JSON.parse(await (await unzip(data.file)).text());
    assert.equal(input.version, 1);
    assert.deepEqual(input.settings, settings);
    assert.deepEqual((await load(data.file)).source.settings, settings);
    const readSettings = async (settings: unknown) =>
        (await load(await gzip(new Blob([JSON.stringify({ ...input, settings })])))).source;
    for (const invalid of [null, undefined, [], "broken"]) {
        await assert.rejects(readSettings(invalid), /扩展设置/);
    }
    const mixed = await readSettings({
        [schemeKey]: "light",
        [themeKey]: "unknown",
        [panelPositionKey]: { left: 0, top: 1, password: "secret" },
        rememberCreator: false,
        rememberAISubtitle: 1,
        defaultPlaybackRate: 99,
        webdav: { password: "secret" },
        ["__proto__"]: { password: "secret" },
    });
    assert.deepEqual(mixed.settings, { [schemeKey]: "light", rememberCreator: false });
    assert.equal(mixed.skippedSettings, 6);
    assert.doesNotMatch(JSON.stringify(mixed), /secret/);
    const empty = await readSettings({ [schemeKey]: null, future: true });
    assert.equal(empty.settings, undefined);
    assert.equal(empty.skippedSettings, 2);
    assert.equal((await readSettings({})).settings, undefined);
});

test("WebDAV 与手动导出使用相同的 JSON，只有 UP 主偏好也能备份，损坏或重复的偏好不能混入快照", async (t) => {
    t.mock.method(Date, "now", () => 1234567890);
    const prefs = Array.from({ length: 501 }, (_, i) => ({
        mid: i + 1,
        name: "作者" + i,
        updatedAt: 1000,
        playbackRate: 1.5,
        aiSubtitle: true,
    }));
    const clear = () => creatorTransaction("readwrite", (store) => resultOf(store.clear()));
    t.after(async () => {
        await clear();
        await replace();
    });
    await replace();
    await creatorTransaction("readwrite", async (store) => {
        await Promise.all(prefs.map((pref) => resultOf(store.put(pref))));
    });
    const only = (await snapshot())!;
    assert.equal(only.records, prefs.length);
    const load = (file: Blob) => readFile(new File([file], "backup.json.gz"));
    const { source } = await load(only.file);
    assert.deepEqual(source.rows, []);
    assert.deepEqual(source.up?.rows, prefs);
    await replace(row);
    const manual = await exportBackup();
    const remote = (await snapshot())!;
    assert.equal(remote.records, prefs.length + 1);
    assert.equal(await (await unzip(remote.file)).text(), await manual.blob.text());
    await assert.rejects(buildBackup("webdav", manual.blob.size - 1), /超/);
    const corrupt = { mid: 999, name: "损坏", updatedAt: 2, playbackRate: 0 };
    for (const records of [[prefs[0], prefs[0]], [corrupt]]) {
        const file = await gzip(
            new Blob([
                JSON.stringify({
                    ...backupHeader,
                    exportedAt: 1,
                    settings: extensionDefaults,
                    history: { records: [row] },
                    up: { records },
                }),
            ])
        );
        await assert.rejects(load(file), /UP 主/);
    }
    await creatorTransaction("readwrite", (store) => resultOf(store.put(corrupt)));
    await assert.rejects(snapshot(), /UP 主偏好损坏/);
    assert.deepEqual((await exportBackup()).damaged, ["UP 999"]);
});

test("设备名称必须是单个目录名，不能用路径、编码或空白绕过", () => {
    assert.ok(validDevice("电脑_A-1"));
    for (const name of ["", " ", "..", "../电脑", "a/b", "a\\b", "%2e", "a?x", "a#b", "a".repeat(33)]) {
        assert.ok(!validDevice(name));
    }
});
class MemoryDav extends Dav {
    files = new Map<string, Blob>();
    writes: string[] = [];
    reads: string[] = [];
    constructor() {
        super("https://test.invalid/", "test", "test", "电脑");
    }
    override async list(path: string) {
        return new Map([...this.files.keys()].filter((k) => k.startsWith(path)).map((k) => [k.slice(path.length), false]));
    }
    override async sizes(path: string) {
        return new Map(
            [...this.files.entries()].filter(([k]) => k.startsWith(path)).map(([k, blob]) => [k.slice(path.length), blob.size])
        );
    }
    override async size(path: string) {
        const file = this.files.get(path);
        if (!file) {
            throw new DavError(404);
        }
        return file.size;
    }
    override async put(path: string, file: Blob) {
        this.writes.push(path);
        this.files.set(path, file);
        return new Blob();
    }
    override async get(path: string) {
        this.reads.push(path);
        const file = this.files.get(path);
        if (!file) {
            throw new DavError(404);
        }
        return file;
    }
    override async remove(path: string) {
        this.files.delete(path);
        return new Blob();
    }
}
test("断点写入前中断，续传复用已收到的片，并按原字节补齐缺失片", async () => {
    const dav = new MemoryDav();
    const file = new Blob([new Uint8Array(2 * 1024 * 1024 + 1)]);
    const meta = await manifest(file, Date.now(), 1);
    assert.equal(meta.parts, 3);
    await save({ pending: { payload: "bilirefill:1:bilirefill-history", meta, next: 0 }, snapshot: file });
    await assert.rejects(
        upload(dav, { meta, next: 0 }, file, false, async (next) => {
            if (next === 2) {
                throw Error("stop");
            }
            await save({ pending: { payload: "bilirefill:1:bilirefill-history", meta, next } });
        }),
        /stop/
    );
    const job = (await read("pending"))!;
    assert.equal(job.next, 1);
    const [one, two] = dav.writes;
    dav.files.delete(one!);
    await upload(dav, job, (await read("snapshot"))!, true, async () => {});
    assert.deepEqual(
        [...dav.files.keys()].sort(),
        [".json.gz.001", ".json.gz.002", ".json.gz.003", ".manifest.json"].map((suffix) => dav.folder + meta.id + suffix)
    );
    assert.equal(dav.writes.filter((k) => k === one).length, 2);
    assert.equal(dav.writes.filter((k) => k === two).length, 1);
    assert.equal((await download(dav, meta)).size, file.size);
    // 清单已提交，但本机未登记。
    const n = dav.writes.length;
    await upload(dav, job, file, true, async () => assert.fail());
    assert.equal(dav.writes.length, n);
    dav.files.set(two!, new Blob(["damaged"]));
    await assert.rejects(download(dav, meta), /损坏/);
    dav.files.delete(one!);
    await upload(dav, { meta, next: 3 }, file, true, async () => assert.fail());
    assert.deepEqual(dav.writes.slice(n), [one, two]);
    assert.equal((await download(dav, meta)).size, file.size);
});
async function versions(dav: Dav) {
    const next = await versionPages(dav);
    const results = [];
    for (;;) {
        const { items, more } = await next();
        results.push(...items);
        if (!more) {
            return results;
        }
    }
}

test("仅列出和轮换现行单文件及分卷，保留无法识别的远端文件", async () => {
    const dav = new MemoryDav();
    const file = new Blob([new Uint8Array(1024 * 1024 + 1)]);
    const legacy = { ...(await manifest(file, 1000, 1)), version: 1 as const };
    const prefix = dav.folder + legacy.id + ".json.gz.part-";
    dav.files.set(prefix + "0000", file.slice(0, -1));
    dav.files.set(prefix + "0001", file.slice(-1));
    dav.files.set(dav.folder + legacy.id + ".manifest.json", new Blob([JSON.stringify(legacy)]));
    const untouched = new Map(dav.files);
    const current = await manifest(file, 2000, 1);
    await upload(dav, { meta: current, next: 0 }, file, false, async () => {});
    assert.deepEqual(await versions(dav), [current]);
    assert.equal((await download(dav, current)).size, file.size);
    const single = await manifest(file.slice(0, -1), 3000, 1);
    await upload(dav, { meta: single, next: 0 }, file.slice(0, -1), false, async () => {});
    await prune(dav, 1, single);
    assert.deepEqual(await versions(dav), [single]);
    assert.equal(dav.files.size, untouched.size + 2);
    for (const [path, content] of untouched) {
        assert.equal(dav.files.get(path), content);
    }
});

test("仅按完整版本轮换，删除中断后下次补清，不碰其他文件", async (t) => {
    const dav = new MemoryDav();
    const file = await gzip(new Blob(["test"]));
    dav.files.set(dav.folder + "user.json.gz", file);
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
        const meta = await manifest(file, Date.now() - 100000 + i, 1);
        ids.push(meta.id);
        await upload(dav, { meta, next: 0 }, file, false, async () => {});
    }
    const incomplete = await manifest(file, Date.now(), 1);
    await dav.put(dav.folder + incomplete.id + ".json.gz", file);
    const all = await versions(dav);
    assert.equal(all.length, 8);
    const remove = dav.remove.bind(dav);
    const fault = t.mock.method(dav, "remove", async (path: string) => {
        await remove(path);
        throw new DavError(0);
    });
    const current = all[0]!;
    await prune(dav, 0, current);
    assert.equal(fault.mock.callCount(), 0);
    await assert.rejects(prune(dav, 7, current));
    fault.mock.restore();
    await prune(dav, 7, current);
    assert.deepEqual(
        (await versions(dav)).map((m) => m.id),
        ids.slice(1).reverse()
    );
    await prune(dav, 2, current);
    assert.deepEqual(
        (await versions(dav)).map((m) => m.id),
        ids.slice(-2).reverse()
    );
    assert.ok(dav.files.has(dav.folder + "user.json.gz"));
    assert.ok(dav.files.has(dav.folder + incomplete.id + ".json.gz"));
    assert.ok(![...dav.files.keys()].some((p) => p.includes(ids[0]!)));
    // 较早的快照刚续传成功，保留本次版本，也不清理可能由另一台设备发布的更新版本。
    const resumed = all[1]!;
    const get = t.mock.method(dav, "get");
    await prune(dav, 1, resumed);
    assert.ok(get.mock.calls.every(({ arguments: [path] }) => path.endsWith(".manifest.json")));
    assert.deepEqual(await versions(dav), [current, resumed]);
    assert.equal((await download(dav, resumed)).size, file.size);
});

test("WebDAV 轮换限并发读取清单，缺片版本不占名额，读取中断不提前删除", async (t) => {
    const dav = new MemoryDav();
    const file = await gzip(new Blob(["test"]));
    const metas: Manifest[] = [];
    for (let i = 0; i < 12; i++) {
        const meta = await manifest(file, 1000 + i, 1);
        metas.push(meta);
        await upload(dav, { meta, next: 0 }, file, false, async () => {});
    }
    const current = metas.at(-1)!;
    dav.files.delete(dav.folder + metas[10]!.id + ".json.gz");
    const get = dav.get.bind(dav);
    let active = 0;
    let peak = 0;
    let fail = true;
    t.mock.method(dav, "get", async (path: string) => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        if (fail && path.includes(metas[0]!.id)) {
            throw new DavError(503);
        }
        return get(path);
    });
    const before = [...dav.files.keys()];
    await assert.rejects(prune(dav, 7, current), DavError);
    assert.deepEqual([...dav.files.keys()], before);
    fail = false;
    await prune(dav, 7, current);
    assert.ok(peak > 1 && peak <= 4);
    assert.deepEqual(await versions(dav), [current, ...metas.slice(4, 10).reverse()]);
});

test("WebDAV 清理前目录缺少刚校验的分卷时不删除旧版", async () => {
    const dav = new MemoryDav();
    const file = new Blob([new Uint8Array(1024 * 1024 + 1)]);
    const old = await manifest(file, 1000, 1);
    const current = await manifest(file, 2000, 1);
    for (const meta of [old, current]) {
        await upload(dav, { meta, next: 0 }, file, false, async () => {}, true);
    }
    dav.files.delete(dav.folder + current.id + ".json.gz.002");
    const reads = dav.reads.length;
    await assert.rejects(prune(dav, 1, current), /停止清理/);
    assert.equal(dav.reads.length, reads);
    assert.deepEqual(await versions(dav), [old]);
    assert.equal((await download(dav, old)).size, file.size);
});

test("WebDAV 同目录并发保留 1 份，同毫秒的两个发布者不会互删", async () => {
    const dav = new MemoryDav();
    const file = await gzip(new Blob(["test"]));
    const pair = [await manifest(file, 1000, 1), await manifest(file, 1000, 1)];
    for (const meta of pair) {
        await upload(dav, { meta, next: 0 }, file, false, async () => {}, true);
    }
    await Promise.all(pair.map((meta) => prune(dav, 1, meta)));
    const kept = await versions(dav);
    assert.equal(kept.length, 1);
    const ids = pair.map((meta) => meta.id).sort();
    assert.equal(kept[0]!.id, ids[1]);
    assert.equal((await download(dav, kept[0]!)).size, file.size);
});

test("WebDAV 首次上传仅回读清单并通过 PROPFIND 核对大小，不整包下载；缺片或截断时失败", async (t) => {
    const dav = new MemoryDav();
    const file = new Blob([new Uint8Array(1024 * 1024 + 5)]);
    const meta = await manifest(file, Date.now(), 1);
    await upload(dav, { meta, next: 0 }, file, false, async () => {});
    assert.deepEqual(dav.reads, [dav.folder + meta.id + ".manifest.json"]);
    const broken = new MemoryDav();
    t.mock.method(broken, "sizes", async (path: string) => {
        const map = await MemoryDav.prototype.sizes.call(broken, path);
        map.set(meta.id + ".json.gz.002", 1);
        return map;
    });
    await assert.rejects(
        upload(broken, { meta, next: 0 }, file, false, async () => {}),
        /不完整或已损坏/
    );
    const missing = new MemoryDav();
    t.mock.method(missing, "sizes", async (path: string) => {
        const map = await MemoryDav.prototype.sizes.call(missing, path);
        map.delete(meta.id + ".json.gz.001");
        return map;
    });
    await assert.rejects(
        upload(missing, { meta, next: 0 }, file, false, async () => {}),
        /不完整或已损坏/
    );
});

test("WebDAV 断点已含清单，保留一份时补传后仍复查清单，普通校验不重复回读", async (t) => {
    const dav = new MemoryDav();
    const file = await gzip(new Blob(["resume"]));
    const meta = await manifest(file, 1000, 1);
    const job = { meta, next: 0 };
    const marker = dav.folder + meta.id + ".manifest.json";
    const body = dav.folder + meta.id + ".json.gz";
    await upload(dav, job, file, false, async () => {});
    dav.reads.length = 0;
    await upload(dav, job, file, true, async () => assert.fail());
    assert.deepEqual(dav.reads, [marker, body]);
    dav.files.delete(body);
    const put = dav.put.bind(dav);
    t.mock.method(dav, "put", async (path: string, blob: Blob) => {
        assert.equal(path, body);
        dav.files.delete(marker);
        return put(path, blob);
    });
    await assert.rejects(
        upload(dav, job, file, true, async () => assert.fail(), true),
        /清单回读失败/
    );
});

test("普通文件缺少大小时回读对应分片比对，verifyContent 可拦截等长损坏", async (t) => {
    const file = new Blob([new Uint8Array(1024 * 1024 + 5)]);
    const meta = await manifest(file, Date.now(), 1);
    const part2 = meta.id + ".json.gz.002";
    // 正文完好但服务端省略大小时，回读对应分片核对通过。
    const intact = new MemoryDav();
    t.mock.method(intact, "sizes", async (path: string) => {
        const map = new Map<string, number | undefined>(await MemoryDav.prototype.sizes.call(intact, path));
        map.set(part2, undefined);
        return map;
    });
    await upload(intact, { meta, next: 0 }, file, false, async () => {});
    assert.deepEqual(intact.reads, [intact.folder + meta.id + ".manifest.json", intact.folder + part2]);
    // 正文截短且服务端省略大小时，回读分片发现损坏并拒绝。
    const truncated = new MemoryDav();
    t.mock.method(truncated, "sizes", async (path: string) => {
        truncated.files.set(truncated.folder + part2, new Blob([new Uint8Array(4)]));
        const map = new Map<string, number | undefined>(await MemoryDav.prototype.sizes.call(truncated, path));
        map.set(part2, undefined);
        return map;
    });
    await assert.rejects(
        upload(truncated, { meta, next: 0 }, file, false, async () => {}),
        /不完整或已损坏/
    );
    // verifyContent=true（保留数量为 1）可拦截等长 1 字节篡改，恢复后续传成功。
    const flipped = new MemoryDav();
    const put = flipped.put.bind(flipped);
    let corruptOnce = true;
    t.mock.method(flipped, "put", async (path: string, blob: Blob) => {
        if (corruptOnce && path.endsWith(".002")) {
            corruptOnce = false;
            const bytes = new Uint8Array(await blob.arrayBuffer());
            bytes[0] = (bytes[0]! ^ 0xff) & 0xff;
            return put(path, new Blob([bytes]));
        }
        return put(path, blob);
    });
    await assert.rejects(
        upload(flipped, { meta, next: 0 }, file, false, async () => {}, true),
        /不完整或已损坏/
    );
    await upload(flipped, { meta, next: 2 }, file, true, async () => {}, true);
    assert.equal((await download(flipped, meta)).size, file.size);
});

test("目录列表超限时降级按路径 Depth: 0 单查，覆盖完整、缺片与畸形 XML 不降级", async (t) => {
    const file = new Blob([new Uint8Array(1024 * 1024 + 5)]);
    const meta = await manifest(file, Date.now(), 1);
    const okDav = new MemoryDav();
    const sizeCalls: string[] = [];
    t.mock.method(okDav, "sizes", async () => {
        throw new DavLimitError("目录响应重复或超限");
    });
    const origSize = okDav.size.bind(okDav);
    t.mock.method(okDav, "size", async (path: string) => {
        sizeCalls.push(path);
        return origSize(path);
    });
    await upload(okDav, { meta, next: 0 }, file, false, async () => {});
    assert.deepEqual(okDav.reads, [okDav.folder + meta.id + ".manifest.json"]);
    assert.deepEqual(sizeCalls, [
        okDav.folder + meta.id + ".manifest.json",
        okDav.folder + meta.id + ".json.gz.001",
        okDav.folder + meta.id + ".json.gz.002",
    ]);
    // 超限目录下缺片时必须失败。
    const missingDav = new MemoryDav();
    t.mock.method(missingDav, "sizes", async () => {
        missingDav.files.delete(missingDav.folder + meta.id + ".json.gz.002");
        throw new DavLimitError("目录响应重复或超限");
    });
    await assert.rejects(
        upload(missingDav, { meta, next: 0 }, file, false, async () => {}),
        /不完整或已损坏/
    );
    // 非超限错误（如畸形/重复 XML）不得降级绕过。
    const badXmlDav = new MemoryDav();
    let fallbackCalled = false;
    t.mock.method(badXmlDav, "sizes", async () => {
        throw new Error("目录响应重复或超限");
    });
    t.mock.method(badXmlDav, "size", async () => {
        fallbackCalled = true;
        return 0;
    });
    await assert.rejects(
        upload(badXmlDav, { meta, next: 0 }, file, false, async () => {}),
        /重复或超限/
    );
    assert.equal(fallbackCalled, false);
});

test("备份 JSON 直接由原生 JSON.parse 解析，不再受限于人工嵌套深度预扫", async () => {
    const deep = { a: { b: { c: { d: { e: 1 } } } } };
    assert.deepEqual(await json(new Blob([JSON.stringify(deep)])), deep);
});

test("WebDAV 并发由 Web Lock 互斥控制，异常中断后立即可重试且不残留持久锁", async (t) => {
    await save({ settings: undefined, pending: undefined, snapshot: undefined });
    await replace();
    let held = false;
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevChrome = globalThis.chrome;
    const locks = {
        async request<T>(_name: string, options: { ifAvailable?: boolean }, cb: (lock: object | null) => Promise<T>) {
            if (held && options.ifAvailable) {
                return cb(null);
            }
            held = true;
            try {
                return await cb({});
            } finally {
                held = false;
            }
        },
    };
    Object.defineProperty(globalThis, "navigator", { value: { locks }, configurable: true });
    Object.assign(globalThis, {
        chrome: {
            storage: { local, session: { get: async () => ({}) } },
            permissions: { contains: async () => false },
            alarms: { get: async () => undefined, create: async () => {}, clear: async () => {} },
            runtime: { getPlatformInfo: async () => ({}) },
        },
    });
    t.after(async () => {
        if (prevNavigator) {
            Object.defineProperty(globalThis, "navigator", prevNavigator);
        }
        Object.assign(globalThis, { chrome: prevChrome });
        await save({ settings: undefined, pending: undefined, snapshot: undefined });
    });
    const settings = {
        address: "https://nas.test/dav/",
        user: "u",
        device: "PC",
        secretKey: "k",
        remember: true,
        intervalDays: 1,
        keepCount: 7,
    };
    await saveConfiguration({ settings }, "p");
    // 正在持有互斥锁时，并发请求立即被拒绝。
    held = true;
    await assert.rejects(runBackup("k"), /正在备份、删除或修改配置/);
    held = false;
    // 第一次失败（无权限）后，Web Lock 已释放，第二次立即可再次尝试而非被 1 小时锁拦截。
    await assert.rejects(runBackup("k"), /访问权限/);
    await assert.rejects(runBackup("k"), /访问权限/);
    // 自动检查未到期且闹钟已就绪时，在 alarms.get 暂停期间不持有 Web Lock，不阻塞手动备份。
    await save({ settings: { ...settings, lastSuccess: Date.now() } });
    let releaseAlarm!: () => void;
    const alarmEntered = new Promise<void>((resolve) => {
        Object.assign(globalThis.chrome.alarms, {
            get: async () => {
                resolve();
                await new Promise<void>((done) => {
                    releaseAlarm = done;
                });
                return { name: "bilirefill-webdav", scheduledTime: 0, periodInMinutes: 60 };
            },
        });
    });
    const autoCheck = runBackup();
    await alarmEntered;
    assert.equal(held, false);
    await assert.rejects(runBackup("k"), /访问权限/);
    releaseAlarm();
    await autoCheck;
});

test("WebDAV 状态库复用持久连接，缺少设备或策略的配置不会触发自动备份请求", async (t) => {
    await save({ settings: undefined, pending: undefined, snapshot: undefined });
    const open = t.mock.method(indexedDB, "open");
    const requests = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
    const base = { address: "https://nas.test/dav/", user: "u", device: "PC", secretKey: "k" };
    const settings = { ...base, intervalDays: 1, keepCount: 7 };
    await save({ settings });
    assert.deepEqual(await readEntries("settings", "pending"), { settings, pending: undefined });
    for (const invalid of [
        { ...base, automatic: true },
        { ...settings, device: undefined },
        { ...settings, intervalDays: undefined },
        { ...settings, keepCount: undefined },
    ]) {
        await save({ settings: invalid as unknown as typeof settings });
        assert.equal(await read("settings"), undefined);
        assert.equal(await runBackup(), undefined);
    }
    assert.equal(requests.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    await save({ settings: undefined });
});

test("WebDAV 保存策略校验、仅停用判定与断点保留与清除覆盖全部状态分支", () => {
    validatePolicy(0, 0);
    validatePolicy(7, 3);
    assert.throws(() => validatePolicy(-1, 7), /非负整数/);
    assert.throws(() => validatePolicy(1.5, 7), /非负整数/);
    assert.throws(() => validatePolicy(1e12, 7), /间隔过大/);
    assert.throws(() => validatePolicy(1, -1), /非负整数/);

    const existing = {
        address: "https://nas.test/dav/",
        user: "u",
        device: "PC",
        secretKey: "old-key",
        remember: true,
        intervalDays: 1,
        keepCount: 7,
        lastSuccess: 1234,
    };
    const baseForm = {
        address: existing.address,
        user: existing.user,
        device: existing.device,
        password: "",
        remember: true,
        intervalDays: 0,
        keepCount: 5,
    };
    assert.equal(isDisableOnly(baseForm, existing), true);
    assert.equal(isDisableOnly({ ...baseForm, password: "new" }, existing), false);
    assert.equal(isDisableOnly({ ...baseForm, remember: false }, existing), false);
    assert.equal(isDisableOnly({ ...baseForm, intervalDays: 2 }, existing), false);
    assert.equal(isDisableOnly(baseForm, { ...existing, intervalDays: 0 }), false);

    const pending = {
        payload: "bilirefill:1:bilirefill-history",
        meta: {
            version: 2 as const,
            id: "id-1",
            createdAt: 1,
            bytes: 10,
            parts: 2,
            sha256: "a".repeat(64),
            records: 1,
            countScope: "visible" as const,
        },
        next: 1,
    };
    assert.throws(
        () =>
            planSettingsSave(
                existing,
                {
                    address: existing.address,
                    user: existing.user,
                    device: "Other",
                    remember: true,
                    intervalDays: 1,
                    keepCount: 7,
                    secretKey: "k2",
                },
                pending
            ),
        /更换设备/
    );

    const samePlanned = planSettingsSave(
        existing,
        {
            address: existing.address,
            user: existing.user,
            device: "PC",
            remember: false,
            intervalDays: 2,
            keepCount: 3,
            secretKey: "k2",
        },
        pending
    );
    assert.equal(samePlanned.needsConfirm, false);
    assert.equal(samePlanned.changes.settings?.lastSuccess, 1234);
    assert.equal(samePlanned.changes.settings.remember, false);
    assert.ok(!("password" in samePlanned.changes.settings));
    assert.equal("pending" in samePlanned.changes, false);

    const changedPlanned = planSettingsSave(
        existing,
        {
            address: "https://other.test/dav/",
            user: "u",
            device: "PC",
            remember: true,
            intervalDays: 1,
            keepCount: 7,
            secretKey: "k4",
        },
        pending
    );
    assert.equal(changedPlanned.needsConfirm, true);
    assert.equal(changedPlanned.changes.pending, undefined);
    assert.equal(changedPlanned.changes.snapshot, undefined);
    assert.equal(changedPlanned.changes.settings?.lastSuccess, undefined);

    const initial = planSettingsSave(undefined, existing, pending);
    assert.equal(initial.needsConfirm, false);
    assert.deepEqual(initial.changes, {
        settings: { ...existing, lastSuccess: undefined },
        pending: undefined,
        snapshot: undefined,
    });

    assert.equal(removableOrigin(undefined), undefined);
    assert.equal(removableOrigin("https://dav.example.test:8443/dav/"), "https://dav.example.test/*");
    assert.equal(removableOrigin("https://dav.example.test/dav/", "https://other.test/dav/"), "https://dav.example.test/*");
    assert.equal(removableOrigin("https://dav.example.test/dav/", "https://DAV.EXAMPLE.TEST:8443/new/"), undefined);
    for (const protectedAddress of ["https://api.bilibili.com/dav/", "https://hdslb.com/dav/", "https://i0.hdslb.com/dav/"]) {
        assert.equal(removableOrigin(protectedAddress), undefined);
        assert.equal(removableOrigin(protectedAddress, "https://other.test/dav/"), undefined);
    }
});
