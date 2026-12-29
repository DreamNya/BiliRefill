import assert from "node:assert/strict";
import test from "node:test";
import { fresh, freshCover, missingTTL, usage } from "../../src/history/cache";
import { formatCacheSize } from "../../src/history/cache-dialog";
import { day, defaults, maximum, MiB, parseSettings } from "../../src/history/cache-settings";
import { createDurationBackfill, resolvedDurationDraft } from "../../src/history/duration";
import { createMedia } from "../../src/history/media";
import { collectVisible, restoreExpired, updateCards } from "../../src/history/media-cards";
import { parseCards, coverURL, type Video } from "../../src/history/metadata";
import { retryTime } from "../../src/history/network";
import type { View } from "../../src/history/protocol";
import type { HistoryDraft, HistoryRecord } from "../../src/shared/history";
import type { Reply, WriteData } from "../../src/shared/protocol";

test("资料默认 7 天、封面默认 30 天，拒绝异常时间戳", () => {
    const now = Date.UTC(2026, 11, 24);
    const boundary = now - 168 * 3600000;
    assert.equal(fresh(boundary + 1, now), true);
    assert.equal(freshCover(boundary, now), true);
    assert.equal(freshCover(now - 30 * day + 1, now), true);
    assert.equal(freshCover(now - 30 * day, now), false);
    for (const stamp of [boundary, boundary - 1, now + 1, NaN, Infinity]) {
        assert.equal(fresh(stamp, now), false);
    }
});

test("缓存设置仅接受范围内整数，异常字段独立回退到默认值", () => {
    assert.deepEqual(parseSettings(null), { metadataDays: 7, coverDays: 30, coverMiB: 10 });
    assert.deepEqual(parseSettings({ metadataDays: 30, coverDays: 365, coverMiB: 100 }), maximum);
    assert.deepEqual(parseSettings({ metadataDays: 31, coverDays: 366, coverMiB: 101 }), defaults);
    for (const value of [0, -1, 1.5, "2", NaN, Infinity]) {
        assert.deepEqual(parseSettings({ metadataDays: value, coverDays: 1, coverMiB: value }), { ...defaults, coverDays: 1 });
    }
});

test("缓存大小格式化在 1 MiB 边界不显示 1024 KiB", () => {
    assert.equal(formatCacheSize(0), "0 KiB");
    assert.equal(formatCacheSize(1), "1 KiB");
    assert.equal(formatCacheSize(1024), "1 KiB");
    assert.equal(formatCacheSize(1023 * 1024), "1023 KiB");
    assert.equal(formatCacheSize(1023 * 1024 + 1), "1.0 MiB");
    assert.equal(formatCacheSize(MiB - 1), "1.0 MiB");
    assert.equal(formatCacheSize(MiB), "1.0 MiB");
    assert.equal(formatCacheSize(10 * MiB), "10.0 MiB");
});

test("缓存裁剪遇到缺失时间戳条目时先过滤再排序，不误删较新的有效缓存", async (t) => {
    const now = Date.UTC(2026, 11, 24);
    t.mock.method(Date, "now", () => now);
    const size = 6 * MiB;
    const entries = new Map<string, Request>([
        [
            "https://i1.hdslb.com/old",
            new Request("https://i1.hdslb.com/old", {
                headers: { "x-bilirefill-time": String(now - 2 * day), "x-bilirefill-size": String(size) },
            }),
        ],
        [
            "https://i1.hdslb.com/broken",
            new Request("https://i1.hdslb.com/broken", {
                headers: { "x-bilirefill-size": String(MiB) },
            }),
        ],
        [
            "https://i1.hdslb.com/new",
            new Request("https://i1.hdslb.com/new", {
                headers: { "x-bilirefill-time": String(now - day), "x-bilirefill-size": String(size) },
            }),
        ],
    ]);
    const storage = new Map<string, string>();
    const mocks: Record<string, unknown> = {
        localStorage: {
            getItem: (k: string) => storage.get(k) ?? null,
            setItem: (k: string, v: string) => void storage.set(k, v),
            removeItem: (k: string) => void storage.delete(k),
        },
        navigator: {
            locks: {
                request: (_name: string, opts: unknown, cb?: (lock: object) => unknown) =>
                    Promise.resolve((typeof opts === "function" ? opts : cb!)({})),
            },
        },
        caches: {
            keys: async () => ["bilirefill-covers-v1"],
            open: async () => ({
                keys: async () => [...entries.values()],
                delete: async (req: Request) => entries.delete(req.url),
            }),
        },
    };
    const descriptors = Object.fromEntries(Object.keys(mocks).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    t.after(() => {
        for (const [k, desc] of Object.entries(descriptors)) {
            if (desc) {
                Object.defineProperty(globalThis, k, desc);
            } else {
                Reflect.deleteProperty(globalThis, k);
            }
        }
    });
    for (const [k, value] of Object.entries(mocks)) {
        Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    }

    const result = await usage();
    assert.deepEqual(result, { metadata: { bytes: 0, count: 0 }, covers: { bytes: size, count: 1 } });
    assert.deepEqual([...entries.keys()], ["https://i1.hdslb.com/new"]);
});

test("按请求的 BV 匹配乱序资料，忽略额外条目和异常字段", () => {
    const ids = ["BV1GJ411x7h7", "BV17x411w7KC"];
    const { videos: cards, missing } = parseCards(
        {
            b: { bvid: ids[1], title: " 标题 ", owner: { mid: 123, name: "作者" }, pic: "//i1.hdslb.com/bfs/archive/abc.jpg" },
            a: { bvid: ids[0], owner: { mid: -1, name: "甲" }, pic: "https://example.org/a.jpg" },
            c: { bvid: "BV1xx411c7mD", title: "其他视频" },
            d: null,
        },
        ids
    );
    assert.equal(cards.size, 2);
    assert.equal(cards.get(ids[1]!)?.title, "标题");
    assert.equal(cards.get(ids[1]!)?.ownerMid, 123);
    assert.equal(cards.get(ids[0]!)?.ownerMid, null);
    assert.equal(cards.get(ids[0]!)?.pic, "");
    assert.equal(cards.get(ids[1]!)?.pic, "https://i1.hdslb.com/bfs/archive/abc.jpg@480w_270h_1c.webp");
    assert.equal(missing.size, 0);
});

test("仅缺失的 BV 冷却 24 小时，已返回但字段无效的 BV 不计入", () => {
    const ids = ["BV1GJ411x7h7", "BV17x411w7KC"];
    const { videos, missing } = parseCards({ a: { bvid: ids[0], title: " " } }, ids);
    assert.equal(videos.size, 0);
    assert.deepEqual([...missing], [ids[1]]);
    assert.deepEqual([...parseCards([], ids).missing], ids);
    assert.throws(() => parseCards(null, ids), /格式无效/);
    assert.equal(fresh(0, 86400000 - 1, missingTTL), true);
    assert.equal(fresh(0, 86400000, missingTTL), false);
});

test("已展示的卡片只补缺图，图片失败冷却到期后重新核对资料", (t) => {
    let now = 1000;
    t.mock.method(Date, "now", () => now);
    const bvid = "BV1GJ411x7h7";
    const other = "BV17x411w7KC";
    const video = parseCards({ a: { bvid, title: "标题", pic: "//i1.hdslb.com/bfs/archive/a.jpg" } }, [bvid]).videos.get(bvid)!;
    const cover = (id: string, hasImage: boolean) =>
        ({
            closest: () => ({ dataset: { bvid: id } }),
            querySelector: () => (hasImage ? { dataset: {} } : null),
        }) as unknown as HTMLElement;
    const complete = cover(bvid, true);
    const missing = cover(bvid, false);
    const unseen = cover(other, false);
    const container = { querySelectorAll: () => [complete, missing, unseen] } as unknown as HTMLElement;
    const applied = new WeakMap([
        [complete, video],
        [missing, video],
    ]);
    const failed = new Map<string, { until: number }>();
    const visible = () => true;
    const scan = () => collectVisible(container, visible, applied, failed);
    const { cards, pending, reused } = scan();
    assert.deepEqual([...pending], [other]);
    assert.deepEqual(reused, [video]);
    assert.deepEqual(updateCards(cards, reused, visible, applied).get(video.pic), [missing]);
    failed.set(video.pic, { until: 2000 });
    assert.equal(scan().cards.has(bvid), false);
    now = 2000;
    assert.ok(scan().pending.has(bvid));
    assert.equal(applied.has(missing), false);
    assert.equal(applied.get(complete), video);
});

test("restoreExpired 仅回退已过期卡片的本地标题与 UP 主占位，保留未过期卡片", (t) => {
    let now = 1000;
    t.mock.method(Date, "now", () => now);
    const bvid = "BV1GJ411x7h7";
    const video = parseCards({ a: { bvid, title: "远程标题", owner: { name: "远程 UP", mid: 1 } } }, [bvid]).videos.get(bvid)!;
    const label = { dataset: { local: "本地标题", remote: "true" } as Record<string, string>, textContent: "远程标题" };
    let ownerNodes: unknown[] = ["remote-anchor"];
    const owner = { replaceChildren: (...nodes: unknown[]) => void (ownerNodes = nodes) };
    const card = { querySelector: (sel: string) => (sel === ".title" ? label : sel === ".owner" ? owner : null) };
    const cover = { closest: () => card } as unknown as HTMLElement;
    const applied = new WeakMap([[cover, video]]);
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    t.after(() => {
        if (origDoc) {
            Object.defineProperty(globalThis, "document", origDoc);
        } else {
            Reflect.deleteProperty(globalThis, "document");
        }
    });
    Object.defineProperty(globalThis, "document", {
        value: { createElement: (tag: string) => ({ tag, className: "", textContent: "" }) },
        configurable: true,
        writable: true,
    });

    restoreExpired(new Map([[bvid, [cover]]]), applied);
    assert.equal(label.textContent, "远程标题");
    assert.equal(applied.has(cover), true);

    now += 7 * day;
    restoreExpired(new Map([[bvid, [cover]]]), applied);
    assert.equal(label.textContent, "本地标题");
    assert.equal("remote" in label.dataset, false);
    assert.deepEqual(ownerNodes, [{ tag: "span", className: "name", textContent: "暂无 UP 主信息" }]);
    assert.equal(applied.has(cover), false);
});

test("updateCards 依据 DOM 图片记录的 coverUrl 复用同图、替换新图并移除已无封面的旧图", () => {
    const bvid = "BV1GJ411x7h7";
    const urlA = "https://i1.hdslb.com/bfs/archive/a.jpg@480w_270h_1c.webp";
    const urlB = "https://i1.hdslb.com/bfs/archive/b.jpg@480w_270h_1c.webp";
    const label = { dataset: { local: "本地标题" } as Record<string, string>, textContent: "本地标题" };
    const owner = { firstElementChild: null, replaceChildren() {} };
    const card = { querySelector: (sel: string) => (sel === ".title" ? label : sel === ".owner" ? owner : null) };
    const state: { image: { dataset: { coverUrl: string }; remove: () => void } | null } = { image: null };
    const setImg = (url: string) => {
        state.image = { dataset: { coverUrl: url }, remove: () => void (state.image = null) };
    };
    const cover = {
        closest: () => card,
        querySelector: () => state.image,
    } as unknown as HTMLElement;
    const cards = new Map([[bvid, [cover]]]);
    const video = (pic: string): Video => ({
        bvid,
        title: "远程标题",
        ownerName: "",
        ownerMid: null,
        pic,
        videos: 1,
        duration: 60,
        fetchedAt: 1000,
    });

    // 1. applied 为空（如离线过期已回退），新资料地址与现有 DOM 图片一致：复用原图，不重复排队。
    setImg(urlA);
    assert.equal(updateCards(cards, [video(urlA)], () => true, new WeakMap()).size, 0);
    assert.equal(state.image?.dataset.coverUrl, urlA);

    // 2. applied 为空，新资料更换封面地址：移除旧图并排队加载新封面。
    setImg(urlA);
    const changed = updateCards(cards, [video(urlB)], () => true, new WeakMap());
    assert.equal(state.image, null);
    assert.deepEqual(changed.get(urlB), [cover]);

    // 3. applied 为空，新资料不再包含封面地址：移除旧图且不排队加载。
    setImg(urlB);
    const cleared = updateCards(cards, [video("")], () => true, new WeakMap());
    assert.equal(state.image, null);
    assert.equal(cleared.size, 0);
});

test("封面仅允许可信的 HTTPS 缩略图地址", () => {
    const url = "http://i2.hdslb.com/bfs/archive/a.jpg";
    const expected = "https://i2.hdslb.com/bfs/archive/a.jpg@480w_270h_1c.webp";
    assert.equal(coverURL(url), expected);
    assert.equal(coverURL(expected), expected);
    for (const value of [
        url + ".svg",
        url.replace(".com", ".com.invalid"),
        url.replace("archive", "other"),
        url + "?id=1",
        null,
    ]) {
        assert.equal(coverURL(value), "");
    }
});

test("Retry-After 支持秒数与 HTTP 日期，缺失或无效时至少等待一分钟", () => {
    const now = Date.UTC(2026, 11, 24);
    assert.equal(retryTime("12", now), now + 12000);
    assert.equal(retryTime(new Date(now + 90000).toUTCString(), now), now + 90000);
    for (const value of [null, "bad", "0"]) {
        assert.equal(retryTime(value, now), now + 60000);
    }
});

test("封面下载期间保持在途状态：同屏滚动不中断且延后补扫，翻屏重置可中止在途封面请求", async (t) => {
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    const rect = (top: number) => ({ top, left: 0, bottom: top + 100, right: 200, width: 200, height: 100 });
    const viewport = Object.assign(new EventTarget(), { getBoundingClientRect: () => rect(0) });
    const makeCard = (bvid: string, visible: () => boolean) => {
        const title = { dataset: {} as Record<string, string>, textContent: "" };
        const owner = { replaceChildren() {} };
        const card = {
            dataset: { bvid },
            querySelector: (sel: string) => (sel === ".title" ? title : sel === ".owner" ? owner : null),
        };
        const images: unknown[] = [];
        return {
            getBoundingClientRect: () => rect(visible() ? 0 : 900),
            closest: () => card,
            querySelector: () => images[0] ?? null,
            prepend: (img: unknown) => images.unshift(img),
        };
    };
    const bvidA = "BV1GJ411x7h7";
    const bvidB = "BV17x411w7KC";
    let showB = false;
    const coverA = makeCard(bvidA, () => true);
    const coverB = makeCard(bvidB, () => showB);
    const container = {
        inert: false,
        contains: () => true,
        querySelectorAll: () => [coverA, coverB],
    } as unknown as HTMLElement;

    const storage = new Map<string, string>();
    const cacheEntries = new Map<string, Response>();
    const apiCalls: string[] = [];
    const coverRequests: Array<{ url: string; signal: AbortSignal; finish: () => void }> = [];
    const win = Object.assign(new EventTarget(), {
        setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms === 200 ? 15 : ms),
        clearTimeout,
    });
    const doc = Object.assign(new EventTarget(), {
        hidden: false,
        querySelector: (sel: string) => (sel === "#viewport" ? viewport : null),
        createElement: () => ({ className: "", textContent: "", href: "", target: "", rel: "", addEventListener() {} }),
    });
    const mocks: Record<string, unknown> = {
        document: doc,
        window: win,
        innerHeight: 600,
        innerWidth: 800,
        HTMLAnchorElement: class {},
        IntersectionObserver: class {
            observe() {}
            disconnect() {}
        },
        localStorage: {
            getItem: (k: string) => storage.get(k) ?? null,
            setItem: (k: string, v: string) => void storage.set(k, v),
            removeItem: (k: string) => void storage.delete(k),
        },
        navigator: {
            onLine: true,
            locks: {
                request: (_name: string, opts: unknown, cb?: (lock: object) => unknown) =>
                    Promise.resolve((typeof opts === "function" ? opts : cb!)({})),
            },
        },
        caches: {
            match: async (key: string) => cacheEntries.get(key)?.clone(),
            open: async () => ({
                keys: async () => [],
                put: async (req: Request, res: Response) => void cacheEntries.set(req.url, res.clone()),
            }),
        },
        chrome: { permissions: { contains: async () => true } },
        createImageBitmap: async () => ({ close() {} }),
        Image: class {
            dataset = {};
            alt = "";
            src = "";
            async decode() {}
        },
        fetch: async (url: string, init?: RequestInit) => {
            const signal = init?.signal as AbortSignal;
            if (url.includes("article/cards")) {
                const ids = url.split("=")[1]!.split(",");
                apiCalls.push(ids.join(","));
                const data = Object.fromEntries(
                    ids.map((id) => [
                        id,
                        {
                            bvid: id,
                            title: "标题" + id,
                            owner: { mid: 1, name: "UP" },
                            pic: "//i1.hdslb.com/bfs/archive/" + id + ".jpg",
                        },
                    ])
                );
                return Response.json({ code: 0, data });
            }
            await new Promise<void>((resolve, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
                coverRequests.push({ url, signal, finish: resolve });
            });
            return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/webp" } });
        },
    };
    const descriptors = Object.fromEntries(Object.keys(mocks).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    t.after(() => {
        for (const [k, desc] of Object.entries(descriptors)) {
            if (desc) {
                Object.defineProperty(globalThis, k, desc);
            } else {
                Reflect.deleteProperty(globalThis, k);
            }
        }
    });
    for (const [k, value] of Object.entries(mocks)) {
        Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    }

    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const received: string[][] = [];
    const media = createMedia(
        container,
        () => true,
        () => {},
        (videos) => received.push(videos.map((v) => v.bvid))
    );
    media.observe();
    viewport.dispatchEvent(new Event("scroll"));
    await wait(40);
    assert.deepEqual(apiCalls, [bvidA]);
    assert.deepEqual(received, [[bvidA]]);
    assert.equal(coverRequests.length, 1);

    // 封面下载在途期间同屏滚动：不中止当前封面请求，也不提前并发启动下一轮扫描。
    showB = true;
    now += 4000;
    viewport.dispatchEvent(new Event("scroll"));
    await wait(40);
    assert.equal(coverRequests[0]!.signal.aborted, false);
    assert.deepEqual(apiCalls, [bvidA]);

    // 首批封面下载完成后自动接续补扫新露出的卡片 B。
    coverRequests[0]!.finish();
    await wait(45);
    assert.deepEqual(apiCalls, [bvidA, bvidB]);
    assert.deepEqual(received, [[bvidA], [bvidB]]);
    assert.equal(coverRequests.length, 2);
    assert.equal(coverRequests[1]!.signal.aborted, false);

    // 资料请求已返回、封面仍在下载时翻屏 reset()，必须能立即 abort 在途封面请求。
    media.reset();
    assert.equal(coverRequests[1]!.signal.aborted, true);
});

test("单 P 资料可回填估算或缺失时长，多 P、已有准确时长及异常缩短均跳过", () => {
    const bvid = "BV1GJ411x7h7";
    const baseRecord: HistoryRecord = {
        bvid,
        p: 1,
        cid: null,
        title: "旧标题",
        partTitle: null,
        status: "watched",
        positionSec: 120,
        durationSec: 240,
        durationSource: "estimated",
        updatedAt: 1700000000000,
        legacyPercent: 50,
        legacyTime: "2024-02-29 01:02:03",
        revision: 3,
    };
    const baseVideo: Video = {
        bvid,
        title: "远程标题",
        ownerName: "作者",
        ownerMid: 1,
        pic: "",
        videos: 1,
        duration: 212,
        fetchedAt: 1000,
    };
    const upgraded = resolvedDurationDraft(baseRecord, 1, baseVideo);
    assert.deepEqual(upgraded, {
        bvid,
        p: 1,
        cid: null,
        title: "旧标题",
        partTitle: null,
        status: "watched",
        positionSec: 120,
        durationSec: 212,
        updatedAt: 1700000000000,
        legacyPercent: 50,
        legacyTime: "2024-02-29 01:02:03",
    });
    assert.equal("durationSource" in upgraded!, false);
    assert.equal("revision" in upgraded!, false);

    // 缺失时长（已观看、已访问）及带小数秒进度在同一整秒内均可补齐。
    assert.equal(
        resolvedDurationDraft({ ...baseRecord, durationSec: null, durationSource: undefined }, 1, baseVideo)?.durationSec,
        212
    );
    assert.equal(
        resolvedDurationDraft(
            {
                bvid,
                p: 1,
                cid: null,
                title: null,
                partTitle: null,
                status: "visited",
                positionSec: null,
                durationSec: null,
                updatedAt: 1000,
                revision: 1,
            },
            1,
            baseVideo
        )?.durationSec,
        212
    );
    assert.equal(resolvedDurationDraft({ ...baseRecord, positionSec: 212.6, durationSec: 250 }, 1, baseVideo)?.durationSec, 212);

    // 已有准确时长、多 P、缺少分 P 数或时长、视频缩短至小于观看位置均不覆盖。
    const accurate: HistoryRecord = { ...baseRecord };
    delete accurate.durationSource;
    assert.equal(resolvedDurationDraft(accurate, 1, baseVideo), null);
    assert.equal(resolvedDurationDraft(baseRecord, 2, baseVideo), null);
    assert.equal(resolvedDurationDraft({ ...baseRecord, p: 2 }, 1, baseVideo), null);
    assert.equal(resolvedDurationDraft(baseRecord, 1, { ...baseVideo, videos: 2 }), null);
    assert.equal(resolvedDurationDraft(baseRecord, 1, { ...baseVideo, videos: null }), null);
    assert.equal(resolvedDurationDraft(baseRecord, 1, { ...baseVideo, duration: null }), null);
    assert.equal(resolvedDurationDraft(baseRecord, 1, { ...baseVideo, duration: 119 }), null);
});

test("时长回填按版本去重，提交成功或冲突时触发同步，非冲突失败静默忽略且重置后可重试", async () => {
    const bvid = "BV1GJ411x7h7";
    const video: Video = {
        bvid,
        title: "远程",
        ownerName: "作者",
        ownerMid: 1,
        pic: "",
        videos: 1,
        duration: 300,
        fetchedAt: 1000,
    };
    let record: HistoryRecord = {
        bvid,
        p: 1,
        cid: null,
        title: "本地",
        partTitle: null,
        status: "watched",
        positionSec: 100,
        durationSec: 200,
        durationSource: "estimated",
        updatedAt: 1000,
        legacyPercent: 50,
        revision: 1,
    };
    const makeView = (): View => ({
        groups: [{ date: "2026-12-24", count: 1, items: [{ record, partCount: 1 }] }],
        matched: 1,
        start: 0,
        end: 1,
        row: 0,
        rows: 1,
    });
    const saves: Array<{ record: HistoryDraft; expectedRevision: number }> = [];
    const verified: Array<{ bvid: string; p: number; revision: number }> = [];
    let nextReply: Reply<WriteData> = { ok: true, data: { revision: 2 } };
    const backfill = createDurationBackfill(
        {
            savePart: async (draft, expectedRevision) => {
                saves.push({ record: draft, expectedRevision });
                return nextReply;
            },
        },
        makeView,
        (key) => verified.push(key)
    );

    // 同一版本连续触发只提交一次。
    backfill.apply([video]);
    backfill.apply([video]);
    await Promise.resolve();
    assert.equal(saves.length, 1);
    assert.equal(saves[0]!.expectedRevision, 1);
    assert.equal(saves[0]!.record.durationSec, 300);
    assert.deepEqual(verified, [{ bvid, p: 1, revision: 2 }]);

    // 版本推进后仍为估算时长，冲突时用当前版本触发复核。
    record = { ...record, revision: 2 };
    nextReply = { ok: false, error: { code: "CONFLICT", message: "conflict" } };
    backfill.apply([video]);
    await Promise.resolve();
    assert.equal(saves.length, 2);
    assert.deepEqual(verified, [
        { bvid, p: 1, revision: 2 },
        { bvid, p: 1, revision: 2 },
    ]);

    // 重置后可重试，其他存储错误不触发同步也不抛异常。
    backfill.reset();
    nextReply = { ok: false, error: { code: "STORAGE_UNAVAILABLE", message: "down" } };
    backfill.apply([video]);
    await Promise.resolve();
    assert.equal(saves.length, 3);
    assert.equal(verified.length, 2);
});
