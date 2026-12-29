import { build } from "esbuild";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { chromium } from "playwright-core";
import { devId } from "../../scripts/extension-id.mjs";
import { loadMedia, stopWorker } from "./helpers.mjs";

// 只启动 Playwright 独立安装的 Chromium，不使用 Windows 日常浏览器。
const channel = "chromium";
const key = { bvid: "BV1xx411c7mD", p: 2 };
const draft = {
    ...key,
    cid: null,
    status: "watched",
    title: null,
    partTitle: null,
    updatedAt: 1000,
    durationSec: 180,
    positionSec: 90,
};

async function setup(t, deviceScaleFactor = 1, dav = false) {
    const root = await mkdtemp(join(tmpdir(), "bilirefill-browser-"));
    const dir = join(root, "extension");
    const profile = join(root, "profile");
    const launch = () =>
        chromium.launchPersistentContext(profile, {
            channel,
            deviceScaleFactor,
            headless: true,
            timeout: 20000,
            args: ["--disable-extensions-except=" + dir, "--load-extension=" + dir],
        });
    let context;
    t.after(async () => {
        await context?.close();
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    });
    // 只在临时扩展副本添加测试页，沿用开发版清单、后台及其权限。
    await cp("dist/dev", dir, { recursive: true });
    if (dav) {
        const path = join(dir, "manifest.json");
        const manifest = JSON.parse(await readFile(path, "utf8"));
        manifest.host_permissions = ["https://dav.example.test/*"];
        if (dav === "interrupt") {
            // 只在临时副本挂起回包交付，不阻塞 CDP 的 Fetch 拦截队列。
            const entry = join(dir, "background.js");
            await writeFile(
                entry,
                `const testFetch=globalThis.fetch;
            globalThis.fetch=async(...args)=>{
                const response=await testFetch(...args);
                if(response.headers.has("X-Test-Lost-Reply")) {
                    return new Promise(()=>{});
                }
                return response;
            };\n` + (await readFile(entry, "utf8"))
            );
        }
        await writeFile(path, JSON.stringify(manifest));
    }
    await writeFile(join(dir, "test.html"), '<!doctype html><script src="client.js"></script>');
    await build({
        stdin: {
            contents: `
                import {HistoryClient} from "./src/content/history-client";
                import {startCards} from "./src/content/cards";
                globalThis.client = new HistoryClient();
                globalThis.startCards = startCards;
            `,
            resolveDir: process.cwd(),
        },
        bundle: true,
        outfile: join(dir, "client.js"),
    });
    context = await launch();
    const worker =
        context.serviceWorkers().find((w) => w.url().endsWith("/background.js")) ??
        (await context.waitForEvent("serviceworker", { predicate: (w) => w.url().endsWith("/background.js"), timeout: 10000 }));
    assert.equal(new URL(worker.url()).hostname, devId);
    const url = new URL("test.html", worker.url()).href;
    const a = await context.newPage();
    await a.goto(url);
    const restart = async (beforeOpen) => {
        await context.close();
        context = await launch();
        await beforeOpen?.(context);
        const reopened = await context.newPage();
        await reopened.goto(url);
        return reopened;
    };
    return { context, worker, a, url, restart, dir };
}

async function seedMetadata(page, entries) {
    await page.evaluate(async (entries) => {
        const cache = await globalThis.caches.open("bilirefill-metadata-v1");
        for (const data of entries) {
            const url = "https://api.bilibili.com/x/article/cards?ids=" + data.bvid;
            const body = new globalThis.Blob([JSON.stringify(data)], { type: "application/json" });
            const headers = { "x-bilirefill-time": String(data.fetchedAt), "x-bilirefill-size": String(body.size) };
            await cache.put(new globalThis.Request(url, { headers }), new globalThis.Response(body, { headers }));
        }
    }, entries);
}

test("哔哩续杯读取本机历史、删除标记和进度条偏好", async (t) => {
    const { a, url } = await setup(t);
    const record = { ...draft, revision: 3 };
    // 直接准备持久化数据，不依赖当前扩展的写入实现。
    await a.evaluate(async (record) => {
        await globalThis.chrome.storage.local.set({ "bilirefill:showProgress": false });
        await new Promise((resolve, reject) => {
            const request = globalThis.indexedDB.open("bilirefill-history", 1);
            request.onupgradeneeded = () => request.result.createObjectStore("records", { keyPath: ["bvid", "p"] });
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const tx = db.transaction("records", "readwrite");
                const store = tx.objectStore("records");
                store.put({ ...record, operationId: "old-save" });
                store.put({ bvid: record.bvid, p: 10, status: "deleted", updatedAt: 2000, revision: 2 });
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error);
                db.close();
            };
        });
    }, record);
    const read = (p) => a.evaluate((k) => globalThis.client.getPart(k), { ...key, p });
    assert.deepEqual((await read(key.p)).data, { record, revision: 3 });
    assert.deepEqual((await read(10)).data, { record: null, revision: 2 });
    await a.goto(new URL("popup.html", url).href);
    await a.locator("#progress:enabled").waitFor();
    assert.equal(await a.getByRole("checkbox", { name: "显示封面进度条" }).isChecked(), false);
    assert.equal(await a.getByRole("heading").innerText(), "哔哩续杯（BiliRefill）");
    assert.ok(await a.locator(".bilirefill-progress").isHidden());
    assert.ok(await a.locator(".bilirefill-badge").isVisible());
});

test("弹窗的关于面板可原地开关，GitHub 仓库链接在同一窗口的新标签页打开", async (t) => {
    const { a, url, context } = await setup(t);
    const repository = "https://github.com/DreamNya/BiliRefill";
    await context.route("https://**", (route) => route.fulfill({ body: "offline" }));
    await a.setViewportSize({ width: 344, height: 600 });
    const popup = new URL("popup.html", url).href;
    await a.goto(popup);
    await a.check("#rememberCreator");
    const open = a.getByRole("button", { name: "关于", exact: true });
    const panel = a.getByRole("dialog", { name: "关于哔哩续杯" });
    const count = context.pages().length;
    assert.ok(await a.evaluate(() => globalThis.document.body.offsetHeight <= 600));
    await open.click();
    assert.ok(await panel.evaluate((el) => el.matches(":modal") && el.scrollHeight <= el.clientHeight));
    assert.equal(
        await panel.locator("#aboutVersion").innerText(),
        await a.evaluate(() => globalThis.chrome.runtime.getManifest().version)
    );
    assert.equal(context.pages().length, count);
    assert.equal(a.url(), popup);
    await a.keyboard.press("Escape");
    assert.ok(await panel.isHidden());
    assert.ok(await open.evaluate((el) => el === globalThis.document.activeElement));
    await open.press("Enter");
    await panel.getByRole("button", { name: "关闭关于" }).click();
    assert.ok(await panel.isHidden());
    await open.click();
    await a.mouse.click(5, 5);
    assert.ok(await panel.isHidden());
    assert.ok(await a.isChecked("#rememberCreator"));

    await open.click();
    const windowCount = () => a.evaluate(async () => (await globalThis.chrome.windows.getAll()).length);
    const before = await windowCount();
    const [target] = await Promise.all([
        context.waitForEvent("page", { timeout: 5000 }),
        panel.getByRole("link", { name: "GitHub 仓库" }).click(),
    ]);
    await target.waitForURL(repository, { timeout: 5000 });
    assert.equal(await windowCount(), before);
    assert.equal(a.url(), popup);
});

test("弹窗、历史页和迁移页随系统切换日夜插图，窄屏下预检不遮挡操作", async (t) => {
    const { a, url, context } = await setup(t);
    await context.setOffline(true);
    for (const page of ["popup", "history", "webdav", "transfer"]) {
        await a.setViewportSize({ width: page === "popup" ? 344 : 320, height: 600 });
        await a.goto(new URL(page + ".html", url).href);
        for (const colorScheme of ["light", "dark"]) {
            await a.emulateMedia({ colorScheme });
            const image = await a.locator(".coast:visible").evaluate((el) => globalThis.getComputedStyle(el).backgroundImage);
            assert.ok(image.includes(colorScheme === "light" ? "coast-day.webp" : "coast-night.webp"));
            assert.ok(await a.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
        }
    }
    const name = "bilirefill-" + "历史记录".repeat(10) + ".json";
    await a.locator("#file").setInputFiles({
        name,
        mimeType: "application/json",
        buffer: Buffer.from(
            JSON.stringify({
                format: "bilirefill",
                version: 1,
                exportedAt: 2000,
                settings: {
                    "bilirefill:showProgress": true,
                    "bilirefill:badgeTheme": "classic",
                    "bilirefill:colorScheme": "system",
                    "bilirefill:historyPanelPosition": null,
                    rememberCreator: false,
                    defaultPlaybackRate: 1,
                    rememberAISubtitle: false,
                },
                history: { records: [{ ...draft, revision: 1 }] },
                up: { records: [] },
            })
        ),
    });
    await a.locator("#apply:enabled").waitFor();
    assert.equal(await a.locator("#filename").innerText(), name);
    assert.ok(await a.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
    await a.locator("#apply").click();
    await a.getByText(/导入完成，实际写入 1 条/).waitFor();
    assert.ok(await a.getByRole("status").evaluate((el) => el.getBoundingClientRect().bottom <= globalThis.innerHeight));
});

test("四个扩展页在主脚本加载前就应用缓存主题，缓存不会写回扩展设置", async (t) => {
    const { a, url, dir } = await setup(t);
    await a.emulateMedia({ colorScheme: "light" });
    await a.evaluate(() => globalThis.localStorage.setItem("bilirefill:colorScheme", "dark"));
    for (const name of ["popup", "history", "webdav", "transfer"]) {
        // 在临时副本中去掉 defer 入口，单独验证首屏脚本和样式。
        const html = await readFile(join(dir, name + ".html"), "utf8");
        const firstPaint = html.replace(`<script src="${name}.js" defer></script>`, "");
        assert.notEqual(firstPaint, html);
        await writeFile(join(dir, name + "-init.html"), firstPaint);
        await a.goto(new URL(name + "-init.html", url).href);
        assert.equal(await a.locator("html").evaluate((el) => globalThis.getComputedStyle(el).colorScheme), "dark");
        assert.match(
            await a.locator(".coast:visible").evaluate((el) => globalThis.getComputedStyle(el).backgroundImage),
            /coast-night/
        );
    }
    await a.goto(new URL("popup.html", url).href);
    await a.locator("#toggleScheme:enabled").waitFor();
    assert.deepEqual(await a.evaluate(() => globalThis.chrome.storage.local.get("bilirefill:colorScheme")), {});
    assert.equal(await a.locator("html").getAttribute("data-scheme"), "system");
});

test("弹窗按系统配色循环三态，扩展页同步显示并能从备份恢复主题", async (t) => {
    const { a: popup, url, context } = await setup(t);
    await context.setOffline(true);
    const options = await context.newPage();
    const pages = [popup, options, await context.newPage(), await context.newPage()];
    const names = ["popup", "transfer", "history", "webdav"];
    for (const [index, page] of pages.entries()) {
        page.setDefaultTimeout(5000);
        await page.setViewportSize({ width: page === popup ? 344 : 320, height: 600 });
        await page.emulateMedia({ colorScheme: "light" });
        await page.goto(new URL(names[index] + ".html", url).href);
    }
    assert.equal(await options.locator("#toggleScheme, #systemScheme").count(), 0);
    async function checkScheme(scheme, effective = scheme) {
        for (const page of pages) {
            await page.locator(`html[data-scheme="${scheme}"]`).waitFor();
            const image = await page.locator(".coast:visible").evaluate((el) => globalThis.getComputedStyle(el).backgroundImage);
            assert.ok(image.includes(effective === "dark" ? "coast-night.webp" : "coast-day.webp"));
            assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
        }
        assert.equal(await popup.evaluate(() => globalThis.localStorage.getItem("bilirefill:colorScheme")), scheme);
    }
    const toggle = popup.locator("#toggleScheme");
    async function checkIcon(icon) {
        await toggle.locator("svg." + icon).waitFor();
        assert.equal(await toggle.locator("svg:visible").count(), 1);
    }
    await checkIcon("moon");
    await popup.getByRole("button", { name: /自动.*切换到夜间/ }).click();
    await checkScheme("dark");
    await checkIcon("sun");
    await popup.reload();
    await checkScheme("dark");
    const [download] = await Promise.all([options.waitForEvent("download"), options.click("#backup")]);
    const buffer = await readFile(await download.path());
    assert.equal(JSON.parse(buffer).settings["bilirefill:colorScheme"], "dark");
    await popup.getByRole("button", { name: /夜间.*切换到日间/ }).press("Enter");
    await checkScheme("light");
    await checkIcon("system");
    await toggle.click();
    await checkScheme("system", "light");
    await checkIcon("moon");
    for (const page of pages) {
        await page.emulateMedia({ colorScheme: "dark" });
    }
    await checkIcon("sun");
    await popup.getByRole("button", { name: /自动.*切换到日间/ }).click();
    await checkScheme("light");
    await checkIcon("moon");
    await toggle.click();
    await checkScheme("dark");
    await checkIcon("system");
    await popup.getByRole("button", { name: /夜间.*切换到自动/ }).click();
    await checkScheme("system", "dark");
    await checkIcon("sun");

    await options.locator("#file").setInputFiles({ name: "theme.json", mimeType: "application/json", buffer });
    await options.getByText(/界面主题 夜间/).waitFor();
    await options.click("#apply");
    await options.getByText(/导入完成，实际写入 1 条/).waitFor();
    await checkScheme("dark");
    await popup.emulateMedia({ colorScheme: "light" });
    await popup.reload();
    await checkScheme("dark");
});

test("弹窗单独打开观看历史，仅历史页启动专属 Worker，关页后释放", async (t) => {
    const { context, a, url } = await setup(t);
    await context.setOffline(true);
    await a.goto(new URL("popup.html", url).href);
    assert.equal(a.workers().length, 0);
    const [page] = await Promise.all([context.waitForEvent("page"), a.getByRole("link", { name: "观看历史" }).click()]);
    page.setDefaultTimeout(6000);
    await page.waitForURL(new URL("history.html", url).href);
    await page.getByRole("heading", { name: "观看历史", exact: true }).waitFor();
    await page.getByText(/全量读取本地观看历史/).waitFor();
    await page.getByText("还没有观看记录").waitFor();
    assert.equal(await page.locator('a[href="transfer.html"]').count(), 0);
    for (const width of [1280, 320]) {
        await page.setViewportSize({ width, height: 720 });
        const brand = await page.locator("header .brand").boundingBox();
        const banner = await page.locator("header .hero").boundingBox();
        assert.ok(banner.x >= brand.x + brand.width && banner.x + banner.width <= width);
        assert.ok(Math.abs(banner.y + banner.height / 2 - (brand.y + brand.height / 2)) < 1);
    }
    assert.deepEqual(
        page.workers().map((worker) => worker.url()),
        [new URL("history-worker.js", url).href]
    );
    assert.equal(await page.evaluate(() => globalThis.opener === null), true);
    const closed = page.workers()[0].waitForEvent("close", { timeout: 6000 });
    await page.close();
    await closed;
    assert.equal(a.isClosed(), false);
    assert.ok(await a.getByRole("link", { name: "备份、迁移与恢复" }).isVisible());
});

test("独立历史页离线读取三万条记录，筛选和分 P 详情使用内存快照，刷新后重读", async (t) => {
    const { context, a, url } = await setup(t);
    await context.setOffline(true);
    a.setDefaultTimeout(10000);
    await a.setViewportSize({ width: 1600, height: 900 });
    const errors = [];
    a.on("pageerror", (e) => errors.push(e.message));
    a.on("request", (r) => {
        if (/^https?:/.test(r.url())) {
            errors.push(r.url());
        }
    });
    await a.evaluate(async (draft) => {
        await new Promise((resolve, reject) => {
            const request = globalThis.indexedDB.open("bilirefill-history", 1);
            request.onupgradeneeded = () => request.result.createObjectStore("records", { keyPath: ["bvid", "p"] });
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const tx = db.transaction("records", "readwrite");
                const store = tx.objectStore("records");
                const base = { ...draft, revision: 1, p: 1, updatedAt: new Date(2026, 11, 24, 0, 1).getTime() };
                for (let i = 0; i < 29997; i++) {
                    const record = { ...base, bvid: "BV" + String(i).padStart(10, "0"), title: "本地记录 " + i };
                    if (i === 999) {
                        store.put({ ...record, revision: 0 });
                    } else if (i === 1999) {
                        store.put({ bvid: record.bvid, p: 1, revision: 2, updatedAt: base.updatedAt, status: "deleted" });
                    } else if (i === 29996) {
                        store.put({ ...record, title: null, durationSec: null, legacyPercent: 100 });
                    } else {
                        store.put(record);
                    }
                }
                store.put({ ...base, partTitle: "旧集 <img src=x>", updatedAt: new Date(2025, 11, 31, 23, 59).getTime() });
                store.put({ ...base, p: 2, partTitle: "新集", updatedAt: base.updatedAt + 1000 });
                store.put({ ...base, bvid: "BVzzzzzzzzzz", title: "最后一条", status: "visited", positionSec: null });
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error);
                db.close();
            };
        });
    }, draft);
    await a.addInitScript(() => {
        globalThis.loadingMessages = [];
        const observer = new globalThis.MutationObserver((changes) => {
            for (const change of changes) {
                if (change.target.id === "message") {
                    globalThis.loadingMessages.push(change.target.textContent);
                }
            }
        });
        observer.observe(globalThis.document, { childList: true, subtree: true });
    });
    await a.goto(new URL("history.html", url).href);
    await a.getByText("29,997 个视频 · 29,998 条有效分 P 记录").waitFor();
    const loading = await a.evaluate(() => globalThis.loadingMessages);
    assert.ok(loading.includes("已读取 999 条有效分 P 记录…"));
    assert.ok(loading.includes("已读取 1,998 条有效分 P 记录…"));
    assert.ok(loading.includes("已读取 29,998 条有效分 P 记录…"));
    assert.ok(loading.includes("共 29,998 条有效分 P 记录，正在整理时间轴…"));
    assert.doesNotMatch(loading.join(" "), /30,000|29,999/);
    await a.getByText(/已跳过 1 条损坏记录/).waitFor();
    await a.getByText("2026/12/24（29997个）").waitFor();
    assert.equal(await a.locator(".card").count(), 10);
    const viewport = a.locator("#viewport");
    await viewport.focus();
    await a.keyboard.press("PageDown");
    await a.getByText(/第 11–20 项/).waitFor();
    await viewport.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await a.getByText("已到最早记录").waitFor();
    await a.getByText("最后一条").waitFor();
    assert.equal(await a.locator(".card").count(), 7);
    await a.keyboard.press("Home");
    await a.getByText(/第 1–10 项/).waitFor();
    const search = a.getByRole("searchbox");
    await search.fill("不存在");
    await a.getByText("没有找到符合条件的观看记录").waitFor();
    await search.fill("旧集");
    await a.getByText("2025/12/31（1个）").waitFor();
    const video = "https://www.bilibili.com/video/" + draft.bvid + "/";
    assert.equal(await a.locator(".card a").getAttribute("href"), video);
    assert.equal(await a.locator(".card .subtitle").count(), 0);
    assert.equal(await a.locator(".meta .name").innerText(), "暂无 UP 主信息");
    assert.match(await a.locator(".meta time").innerText(), /^\d\d:\d\d$/);
    assert.equal(await a.locator("img").count(), 0);
    await a.getByRole("button", { name: "2 条分 P" }).click();
    await a.getByText(/不符合当前筛选/).waitFor();
    assert.equal(await a.locator("dialog a").count(), 2);
    assert.deepEqual(await a.locator("dialog a").evaluateAll((links) => links.map((link) => link.href)), [video, video + "?p=2"]);
    await a.keyboard.press("Escape");
    await search.fill(draft.bvid.toLowerCase());
    await a.getByText("2026/12/24（1个）").waitFor();
    assert.equal(await a.locator(".card a").getAttribute("href"), video + "?p=2");
    await a.getByLabel("展示方式").selectOption("part");
    await a.getByText(/共 2 条分 P 记录/).waitFor();
    assert.equal(await a.locator(".card").count(), 2);
    await a.getByLabel("日期范围").selectOption("custom");
    await a.getByLabel("结束日期").fill("2025-12-31");
    await a.getByText(/共 1 条分 P 记录/).waitFor();
    await a.getByLabel("开始日期").fill("2026-01-01");
    await a.getByText(/结束日期不能早于/).waitFor();
    await a.getByRole("button", { name: "清除筛选" }).click();
    await a.getByText("2026/12/24（29997个）").waitFor();
    await a.getByLabel("观看状态").selectOption("finished");
    await a.locator(".card .title").filter({ hasText: "BV0000029996" }).waitFor();
    assert.equal(await a.locator(".card .duration").innerText(), "01:30");
    await a.getByLabel("观看状态").selectOption("visited");
    await a.getByText("最后一条").waitFor();
    // 测试库中移除最后一条，切换筛选仍然能查到旧快照，只有点击刷新才重新读取。
    await a.evaluate(async () => {
        await new Promise((resolve, reject) => {
            const request = globalThis.indexedDB.open("bilirefill-history", 1);
            request.onsuccess = () => {
                const db = request.result;
                const tx = db.transaction("records", "readwrite");
                tx.objectStore("records").delete(["BVzzzzzzzzzz", 1]);
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error);
                db.close();
            };
        });
    });
    await search.fill("无匹配");
    await a.getByText("没有找到符合条件的观看记录").waitFor();
    await search.fill("最后");
    await a.getByText("最后一条").waitFor();
    await a.getByRole("button", { name: "刷新历史" }).click();
    await a.getByText("没有找到符合条件的观看记录").waitFor();
    assert.ok(await a.evaluate(() => globalThis.loadingMessages.includes("共 29,997 条有效分 P 记录，正在整理时间轴…")));
    await a.setViewportSize({ width: 320, height: 600 });
    await a.getByRole("button", { name: "清除筛选" }).click();
    await a.getByText(/第 1–1 项/).waitFor();
    assert.ok(await a.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
    assert.deepEqual(errors, []);
});

test("观看历史按视频时长筛选，支持单边分钟数、日期叠加、校验和重置", async (t) => {
    const { context, a, url } = await setup(t);
    a.setDefaultTimeout(5000);
    await context.setOffline(true);
    await a.evaluate(async (draft) => {
        for (const [i, durationSec] of [null, 150, 600, 3600, 3601].entries()) {
            await globalThis.client.savePart(
                {
                    ...draft,
                    bvid: "BV" + String(i).padStart(10, "0"),
                    title: "视频 " + i,
                    updatedAt: new Date(2026, 11, i < 3 ? 23 : 24).getTime(),
                    durationSec,
                },
                0
            );
        }
        await globalThis.client.savePart(
            {
                ...draft,
                bvid: "BV1WSUCzBErE",
                p: 1,
                updatedAt: new Date(2026, 11, 23, 12).getTime(),
                durationSec: null,
                positionSec: 7715,
                legacyPercent: 100,
                legacyTime: "2026-12-23 12:00:00",
            },
            0
        );
    }, draft);
    await a.goto(new URL("history.html", url).href);
    const duration = a.getByLabel("视频时长");
    const min = a.getByLabel("最短时长");
    const max = a.getByLabel("最长时长");
    const count = (n) =>
        a
            .locator("#matches")
            .filter({ hasText: "共 " + n + " 个视频" })
            .waitFor();
    await count(6);
    await duration.selectOption("short");
    await a.locator(".card").getByText("视频 1").waitFor();
    await count(1);
    await duration.selectOption("medium");
    await count(2);
    await duration.selectOption("long");
    await a.locator(".card").getByText("视频 4").waitFor();
    await count(2);
    await a.getByText("2026/12/23（1个）").waitFor();
    const legacy = a.locator('.card[data-bvid="BV1WSUCzBErE"]');
    assert.equal(await legacy.locator(".bilirefill-badge").textContent(), "已观看 02:08:35 · 100%");
    assert.ok(await min.isHidden());
    await duration.selectOption("custom");
    await count(6);
    await min.fill("120");
    await count(1);
    assert.ok(await legacy.isVisible());
    await min.fill("");
    await count(6);
    await max.fill("2.5");
    await count(1);
    await min.fill("10");
    await a.getByText("最长时长不能小于最短时长。").waitFor();
    await max.fill("");
    await count(4);
    await max.fill("60");
    await count(2);
    await a.getByLabel("日期范围").selectOption("custom");
    await a.getByLabel("结束日期").fill("2026-12-23");
    await count(1);
    assert.equal(await a.locator(".card .title").innerText(), "视频 2");
    await min.fill("-1");
    await a.getByText("请输入大于或等于 0 的分钟数。").waitFor();
    await a.setViewportSize({ width: 320, height: 600 });
    assert.ok(await a.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
    await a.getByRole("button", { name: "清除筛选" }).click();
    await count(6);
    assert.ok(await min.isHidden());
    assert.equal(await duration.inputValue(), "");
    assert.equal(await min.inputValue(), "");
    assert.equal(await max.inputValue(), "");
});

test("时间轴滚动只准备下一屏，跨日留空，缩放保留锚点，缓存仅供当前屏使用", async (t) => {
    const { context, a, url } = await setup(t);
    a.setDefaultTimeout(6000);
    await context.setOffline(true);
    await a.setViewportSize({ width: 1600, height: 960 });
    await a.evaluate(async (draft) => {
        const db = await new Promise((resolve, reject) => {
            const request = globalThis.indexedDB.open("bilirefill-history", 1);
            request.onupgradeneeded = () => request.result.createObjectStore("records", { keyPath: ["bvid", "p"] });
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const tx = db.transaction("records", "readwrite");
        for (let i = 1; i <= 23; i++) {
            tx.objectStore("records").put({
                ...draft,
                revision: 1,
                bvid: "BV" + String(i).padStart(10, "0"),
                p: 1,
                title: "视频 " + i,
                updatedAt: new Date(2026, 11, i <= 12 ? 24 : i <= 15 ? 23 : 22, 18, 59 - i).getTime(),
            });
        }
        await new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error);
        });
        db.close();
    }, draft);
    await seedMetadata(
        a,
        [1, 2, 11].map((i) => ({
            bvid: "BV" + String(i).padStart(10, "0"),
            ownerName: "示例作者" + i,
            fetchedAt: Date.now() - (i === 2 ? 7 * 86400000 : 0),
        }))
    );
    await a.addInitScript(() => {
        globalThis.requests = [];
        globalThis.lookups = [];
        const send = globalThis.Worker.prototype.postMessage;
        globalThis.Worker.prototype.postMessage = function (message, ...args) {
            globalThis.requests.push(message.type);
            return send.call(this, message, ...args);
        };
        const match = globalThis.caches.match.bind(globalThis.caches);
        globalThis.caches.match = (key, ...args) => {
            globalThis.lookups.push(key);
            return match(key, ...args);
        };
    });
    await a.goto(new URL("history.html", url).href);
    const viewport = a.locator("#viewport");
    const mounted = async () => a.locator(".card .title").allTextContents();
    await a.getByText("示例作者1", { exact: true }).waitFor();
    assert.equal(await a.locator(".name").nth(1).innerText(), "暂无 UP 主信息");
    await a.waitForFunction(() => globalThis.requests.includes("PREPARE"));
    await delay(180);
    assert.deepEqual(await a.evaluate(() => globalThis.requests), ["INIT", "QUERY", "PREPARE"]);
    assert.equal(await a.evaluate(() => globalThis.lookups.length), 10);
    assert.equal((await mounted()).length, 10);
    await viewport.hover();
    await a.mouse.wheel(0, 100);
    await a.getByText("示例作者11", { exact: true }).waitFor();
    assert.deepEqual(await mounted(), ["视频 11", "视频 12", "视频 13", "视频 14", "视频 15"]);
    assert.deepEqual(await a.locator(".date").allTextContents(), ["2026/12/24（12个）", "2026/12/23（3个）"]);
    assert.equal(await a.evaluate(() => globalThis.requests.includes("WINDOW")), false);
    await a.keyboard.press("PageDown");
    await a.getByText("已到最早记录").waitFor();
    assert.equal((await mounted()).length, 8);
    await a.keyboard.press("PageUp");
    await a.getByText("示例作者11", { exact: true }).waitFor();
    await a.setViewportSize({ width: 720, height: 560 });
    await a.waitForFunction(
        () => globalThis.requests.includes("LAYOUT") && globalThis.document.querySelectorAll(".card").length === 2
    );
    assert.ok((await mounted()).includes("视频 11"));
    assert.ok(await viewport.evaluate((el) => el.querySelector("#timeline").offsetHeight <= el.clientHeight));
    await a.keyboard.press("End");
    await a.getByText("已到最早记录").waitFor();
    assert.ok((await mounted()).includes("视频 23"));
    await a.getByRole("searchbox").fill("视频 12");
    await a.getByText("2026/12/24（1个）").waitFor();
    assert.deepEqual(await mounted(), ["视频 12"]);
    assert.equal(await viewport.evaluate((el) => el.scrollTop), 0);
});

test("历史页在 175% 缩放下保留五列两行，降低窗口高度时等比缩小封面", async (t) => {
    const { context, a, url } = await setup(t, 1.75);
    a.setDefaultTimeout(6000);
    await context.setOffline(true);
    // 2560×1440 扣除系统和浏览器工具栏后，截图的页面区域为 2560×1165。
    await a.setViewportSize({ width: 1463, height: 666 });
    await a.evaluate(async (draft) => {
        for (let i = 0; i < 18; i++) {
            await globalThis.client.savePart(
                {
                    ...draft,
                    bvid: "BV" + String(i).padStart(10, "0"),
                    title: "测试长标题需要占满两行且不会挤掉下方的作者和观看时间 " + i,
                    updatedAt: new Date(2026, 11, i < 10 ? 24 : 23, 12, 59 - i).getTime(),
                },
                0
            );
        }
    }, draft);
    await a.goto(new URL("history.html", url).href);
    await a.getByText(/第 1–10 项/).waitFor();
    async function checkGrid(count) {
        const cards = await a.locator(".card").evaluateAll((nodes) =>
            nodes.map((node) => {
                const { top, width, height } = node.querySelector(".cover").getBoundingClientRect();
                const bottom = node.querySelector(".meta").getBoundingClientRect().bottom;
                const viewport = node.closest("#viewport").getBoundingClientRect();
                return {
                    top,
                    width,
                    height,
                    visible: top >= viewport.top && bottom <= Math.min(viewport.bottom, globalThis.innerHeight),
                };
            })
        );
        assert.equal(cards.length, count);
        assert.equal(new Set(cards.map((card) => card.top)).size, 2);
        assert.equal(cards.filter((card) => card.top === cards[0].top).length, 5);
        assert.ok(cards.every((card) => card.visible && Math.abs((card.width * 9) / 16 - card.height) < 1));
        return cards[0].width;
    }
    const initial = await checkGrid(10);
    const firstDay = a.locator(".day").first();
    assert.equal(await firstDay.evaluate((day) => globalThis.getComputedStyle(day).paddingTop), "15px");
    await a.keyboard.press("PageDown");
    await a.getByText(/第 11–18 项/).waitFor();
    await checkGrid(8);
    await a.setViewportSize({ width: 1463, height: 640 });
    await a.waitForFunction((width) => {
        const timeline = globalThis.document.querySelector("#timeline");
        return !timeline.inert && timeline.querySelector(".cover")?.getBoundingClientRect().width < width;
    }, initial);
    assert.ok((await checkGrid(8)) < initial);
    await a.setViewportSize({ width: 1600, height: 960 });
    await a.waitForFunction((width) => {
        const timeline = globalThis.document.querySelector("#timeline");
        return !timeline.inert && timeline.querySelector(".cover")?.getBoundingClientRect().width > width;
    }, initial);
    assert.ok((await checkGrid(8)) > initial);
});

const mediaId = (i) => "BV" + String(i).padStart(10, "0");

test("时间轴 30 万项在窄屏、高屏和缩放下可拖到底，End 吸附后可反向翻页和删除末屏", async (t) => {
    const browser = await chromium.launch({ channel });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const html = await readFile("extension/history.html", "utf8");
    await page.setContent(html.replace(/<script.*?script>|<link[^>]*>/g, ""));
    await page.addStyleTag({ path: "dist/dev/history.css" });
    const bundle = await build({
        entryPoints: ["src/history/scroll.ts"],
        bundle: true,
        write: false,
        globalName: "timelineScroll",
    });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => {
        const g = globalThis;
        g.document.querySelector("form").hidden = false;
        g.timelineScroll.bindScroll((row) => (g.row = row));
    });
    for (const [width, height, zoom] of [
        [390, 844, 1],
        [1920, 1600, 1],
        [1280, 720, 1.75],
    ]) {
        await page.setViewportSize({ width, height });
        const { last, lines } = await page.evaluate((zoom) => {
            const g = globalThis;
            g.document.body.style.zoom = zoom;
            g.timelineScroll.resetScroll();
            const { columns, lines } = g.timelineScroll.measure();
            const rows = Math.ceil(300000 / columns);
            g.timelineScroll.setRange({ rows, row: 0 });
            g.row = 0;
            const box = g.document.querySelector("#viewport");
            box.scrollTop = box.scrollHeight;
            return { last: Math.floor((rows - 1) / lines) * lines, lines };
        }, zoom);
        await delay(300);
        assert.equal(await page.evaluate(() => globalThis.row), last);
        await page.keyboard.press("PageUp");
        assert.equal(await page.evaluate(() => globalThis.row), last - lines);
        await page.keyboard.press("End");
        await delay(300);
        assert.equal(await page.evaluate(() => globalThis.row), last);
        await page.evaluate(
            ({ last, lines }) => {
                globalThis.row = last - lines;
                globalThis.timelineScroll.setRange({ rows: last, row: last - lines });
            },
            { last, lines }
        );
        await delay(300);
        assert.equal(await page.evaluate(() => globalThis.row), last - lines);
    }
});

async function mediaPage(t, count) {
    const { context, a, url } = await setup(t);
    a.setDefaultTimeout(8500);
    await a.setViewportSize({ width: 1600, height: 960 });
    await a.evaluate(
        async ({ draft, ids }) => {
            for (const [index, bvid] of ids.entries()) {
                const record = {
                    ...draft,
                    bvid,
                    p: 1,
                    title: "本地 " + (index + 1),
                    updatedAt: new Date(2026, 11, 24, 12, 0, 59 - index).getTime(),
                };
                await globalThis.client.savePart(record, 0);
                if (index === 0) {
                    await globalThis.client.savePart({ ...record, p: 2, updatedAt: record.updatedAt + 1 }, 0);
                }
            }
        },
        { draft, ids: Array.from({ length: count }, (_, i) => mediaId(i + 1)) }
    );
    await context.route(/^https?:/, (route) => route.abort());
    await context.addInitScript(() => {
        const g = globalThis;
        const permissions = g.chrome.permissions;
        permissions.contains = async () => g.localStorage.granted === "yes";
        permissions.request = async ({ origins }) => {
            if (!g.approve || origins.join() !== "https://api.bilibili.com/*,https://*.hdslb.com/*") {
                return false;
            }
            g.localStorage.granted = "yes";
            return true;
        };
        permissions.remove = async () => {
            g.localStorage.granted = "no";
            return true;
        };
        g.api = [];
        g.covers = [];
        g.peak = 0;
        let active = 0;
        const now = Date.now;
        Date.now = () => now() + Number(g.localStorage.shift || 0);
        g.fetch = async (url, options) => {
            const wait = (ms) => new Promise((resolve) => g.setTimeout(resolve, ms));
            if (url.startsWith("https://api.bilibili.com/x/article/cards?ids=")) {
                const ids = url.split("=")[1].split(",");
                const batch = { ids, start: Date.now(), credentials: options.credentials, policy: options.referrerPolicy };
                g.api.push(batch);
                await wait(400);
                batch.end = Date.now();
                options.signal.throwIfAborted();
                if (g.limited) {
                    return new g.Response("", { status: g.limited, headers: { "Retry-After": "2" } });
                }
                const data = {};
                for (const id of [...ids].reverse()) {
                    if (id === g.missing) {
                        continue;
                    }
                    const n = Number(id.slice(2));
                    data[id] = {
                        bvid: id,
                        title: "远程 <b>" + n + "</b>",
                        owner: { name: "作者 " + n, mid: n },
                        pic: "http://i1.hdslb.com/bfs/archive/" + id + ".jpg",
                    };
                }
                return g.Response.json({ code: 0, data });
            }
            g.covers.push(url);
            g.peak = Math.max(g.peak, ++active);
            await wait(40);
            active--;
            options.signal.throwIfAborted();
            if (g.invalid) {
                return new g.Response("invalid", { headers: { "Content-Type": "image/webp" } });
            }
            const canvas = new g.OffscreenCanvas(8, 8);
            canvas.getContext("2d").fillRect(0, 0, 8, 8);
            return new g.Response(await canvas.convertToBlob({ type: "image/webp" }));
        };
    });
    await a.goto(new URL("history.html", url).href);
    await a.locator(".card").first().waitFor();
    return { a, context };
}

async function allowMedia(page) {
    await page.evaluate(() => {
        globalThis.approve = true;
    });
    await page.locator("#online").click();
    await page.getByText("关闭联网加载").waitFor();
}

test("历史页复用顶层提示，联网更新后读取最新纯文本，支持键盘和回收", async (t) => {
    const { a } = await mediaPage(t, 12);
    const card = a.locator(".card").first();
    const title = card.locator(".title");
    const tip = a.getByRole("tooltip");
    await title.hover();
    assert.equal(await tip.textContent(), "本地 1");
    assert.ok(await tip.evaluate((el) => el.matches(":popover-open")));
    await a.keyboard.press("Escape");
    await tip.waitFor({ state: "detached" });
    await allowMedia(a);
    await card.locator(".owner a").waitFor();
    await title.hover();
    assert.equal(await tip.textContent(), "远程 <b>1</b>");
    assert.equal(await tip.locator("b").count(), 0);
    await card.locator(".name").hover();
    assert.equal(await tip.textContent(), "作者 1");
    await card.locator("time").hover();
    assert.match(await tip.textContent(), /\d+\/\d+\/\d+ \d+:\d+:\d+/);
    await a.keyboard.press("Tab");
    const remove = card.locator(".delete-part");
    await remove.focus();
    assert.equal(await tip.textContent(), await remove.getAttribute("aria-label"));
    assert.equal(await card.locator("[title]").count(), 0);
    await card.evaluate((el) => el.remove());
    await tip.waitFor({ state: "detached" });
});

test("联网资料只请求稳定可见的 BV，快速翻屏跳过中间屏，封面至多三并发", async (t) => {
    const { a } = await mediaPage(t, 30);
    await a.locator("#online").click();
    await a.getByText(/未获得联网权限/).waitFor();
    await delay(350);
    assert.deepEqual(await a.evaluate(() => globalThis.api), []);
    await allowMedia(a);
    await a.locator(".cover img").nth(9).waitFor();
    assert.equal(await a.locator(".card .title").first().textContent(), "远程 <b>1</b>");
    assert.equal(await a.locator(".title b").count(), 0);
    assert.equal(await a.locator(".owner a").first().getAttribute("href"), "https://space.bilibili.com/1");
    assert.equal(await a.locator(".owner a").first().textContent(), "作者 1");
    assert.match(await a.locator(".card a").first().getAttribute("href"), /\?p=2$/);
    await a.keyboard.press("PageDown");
    await a.getByText("本地 11", { exact: true }).waitFor();
    await delay(350);
    await a.keyboard.press("PageDown");
    await a.getByText("本地 21", { exact: true }).waitFor();
    await a.locator(".cover img").nth(9).waitFor();
    const { api, covers, peak } = await a.evaluate(() => ({
        api: globalThis.api,
        covers: globalThis.covers,
        peak: globalThis.peak,
    }));
    const ids = (start) => Array.from({ length: 10 }, (_, i) => mediaId(i + start));
    assert.deepEqual(
        api.map((b) => b.ids),
        [ids(1), ids(21)]
    );
    assert.equal(api[0].credentials, "omit");
    assert.equal(api[0].policy, "no-referrer");
    assert.ok(api[1].start - api[0].end >= 3000);
    assert.ok(peak > 0 && peak <= 3);
    assert.deepEqual(
        covers.sort(),
        [...ids(1), ...ids(21)].map((id) => "https://i1.hdslb.com/bfs/archive/" + id + ".jpg@480w_270h_1c.webp").sort()
    );
    await a.locator("#online").click();
    await a.getByText("本地 21", { exact: true }).waitFor();
    await a.keyboard.press("PageUp");
    await delay(450);
    assert.equal(await a.evaluate(() => globalThis.api.length), 2);
});

test("联网资料同屏滚动保留作者焦点，不重读资料，缺图和过期可刷新", async (t) => {
    const { a } = await mediaPage(t, 1);
    await allowMedia(a);
    const image = a.locator(".cover img");
    await image.waitFor();
    await a.locator(".owner a").focus();
    await a.evaluate(() => {
        const g = globalThis;
        g.author = g.document.activeElement;
        g.reads = 0;
        const match = g.caches.match.bind(g.caches);
        g.caches.match = (key, options) => {
            if (options?.cacheName === "bilirefill-metadata-v1") {
                g.reads++;
            }
            return match(key, options);
        };
        g.scan = () => g.document.querySelector("#viewport").dispatchEvent(new g.Event("scroll"));
    });
    for (let i = 0; i < 3; i++) {
        await a.evaluate(() => globalThis.scan());
        await delay(320);
    }
    await image.evaluate((img) => img.remove());
    await a.evaluate(() => globalThis.scan());
    await image.waitFor();
    assert.deepEqual(await a.evaluate(() => [globalThis.reads, globalThis.author === globalThis.document.activeElement]), [
        0,
        true,
    ]);
    await a.evaluate(() => {
        globalThis.localStorage.shift = String(7 * 86400000);
        globalThis.scan();
    });
    await a.waitForFunction(() => globalThis.api.length === 2 && globalThis.api[1].end);
    await delay(250);
    assert.ok(await a.evaluate(() => globalThis.author === globalThis.document.activeElement && globalThis.reads > 0));
});

test("七天后按 BV 刷新可见资料，复用未过期封面，清除后保留本地历史", async (t) => {
    const { a } = await mediaPage(t, 7);
    await seedMetadata(
        a,
        ["BV0000000001", "BV0000000002"].map((bvid) => ({ bvid, title: "已缓存", fetchedAt: Date.now() }))
    );
    await a.evaluate(async () => {
        // 只有正文中的时间戳，缺少缓存头，第三个 BV 仍应重新查询。
        const bvid = "BV0000000003";
        const cache = await globalThis.caches.open("bilirefill-metadata-v1");
        await cache.put(
            "https://api.bilibili.com/x/article/cards?ids=" + bvid,
            globalThis.Response.json({ bvid, title: "无缓存头", fetchedAt: Date.now() })
        );
        await globalThis.caches.open("unrelated");
    });
    await a.locator("#mode").selectOption("part");
    await a.locator(".card").nth(7).waitFor();
    await allowMedia(a);
    await a.locator(".cover img").nth(4).waitFor();
    assert.deepEqual(await a.evaluate(() => globalThis.api[0].ids), [3, 4, 5, 6, 7].map(mediaId));
    await a.reload();
    await a.locator(".cover img").nth(4).waitFor();
    assert.deepEqual(await a.evaluate(() => [globalThis.api.length, globalThis.covers.length]), [0, 0]);
    await a.evaluate(() => {
        globalThis.localStorage.shift = String(7 * 86400000);
    });
    await a.locator("#mode").selectOption("part");
    await a.locator(".cover img").nth(7).waitFor();
    assert.deepEqual(await a.evaluate(() => globalThis.api[0].ids), [1, 2, 3, 4, 5, 6, 7].map(mediaId));
    assert.equal(await a.evaluate(() => globalThis.covers.length), 2);
    await a.locator("#manage").click();
    await a
        .locator("#metadata-size")
        .getByText(/约 [1-9].*\/ 10 MiB/)
        .waitFor();
    await a
        .locator("#cover-size")
        .getByText(/约 [1-9].*\/ 10 MiB/)
        .waitFor();
    assert.equal(await a.locator("#metadata-count").textContent(), "7 条");
    assert.equal(await a.locator("#cover-count").textContent(), "7 张");
    await a.locator("#clear-media").click();
    await a.getByText(/缓存已清除/).waitFor();
    assert.equal(await a.locator("#metadata-count").textContent(), "0 条");
    assert.equal(await a.locator("#cover-count").textContent(), "0 张");
    await a.keyboard.press("Escape");
    await delay(400);
    assert.deepEqual(await a.evaluate(() => globalThis.caches.keys()), ["unrelated"]);
    assert.equal(await a.locator(".cover img").count(), 0);
    assert.equal(await a.locator(".card").count(), 8);
    assert.equal(await a.locator(".title").first().textContent(), "本地 1");
});

test("缓存管理验证范围、同步设置，降低上限立即保留较新的封面，清理后偏好仍在", async (t) => {
    const { a, context } = await mediaPage(t, 1);
    const b = await context.newPage();
    await b.goto(a.url());
    await b.locator("#manage").click();
    await b.getByText("约 0 KiB / 10 MiB").first().waitFor();
    await a.locator("#manage").click();
    const values = (page) => page.locator("#cache-settings input").evaluateAll((fields) => fields.map((f) => f.valueAsNumber));
    const save = async () => {
        await a.locator("#cache-save").click();
        await a.getByText("缓存设置已保存。").waitFor();
    };
    await a.locator("#cover-size").getByText("约 0 KiB / 10 MiB").waitFor();
    assert.deepEqual(await values(a), [7, 30, 10]);
    for (const [field, invalid, valid] of [
        ["metadata-days", "31", "30"],
        ["cover-days", "0", "365"],
        ["cover-limit", "101", "100"],
    ]) {
        const input = a.locator("#" + field);
        await input.fill(invalid);
        await a.locator("#cache-save").click();
        assert.equal(await input.evaluate((el) => el.validity.valid), false);
        await input.fill(valid);
    }
    await save();
    await b.getByText("约 0 KiB / 100 MiB").waitFor();
    assert.deepEqual(await values(b), [30, 365, 100]);
    await a.keyboard.press("Escape");
    await a.evaluate(async () => {
        const cache = await globalThis.caches.open("bilirefill-covers-v1");
        const size = 600 * 1024;
        for (const age of [50, 40]) {
            const headers = { "x-bilirefill-time": String(Date.now() - age * 86400000), "x-bilirefill-size": String(size) };
            const key = new globalThis.Request("https://i1.hdslb.com/" + age, { headers });
            await cache.put(key, new globalThis.Response(new Uint8Array(size), { headers }));
        }
    });
    await a.reload();
    await a.locator("#manage").click();
    await a.getByText("约 1.2 MiB / 100 MiB").waitFor();
    assert.equal(await a.locator("#cover-count").textContent(), "2 张");
    assert.deepEqual(await values(a), [30, 365, 100]);
    // 弹窗打开后再写入损坏时间戳条目，确保与容量淘汰发生在同一次扫描中。
    await a.evaluate(async () => {
        const cache = await globalThis.caches.open("bilirefill-covers-v1");
        const size = 600 * 1024;
        await cache.delete("https://i1.hdslb.com/40");
        await cache.put(
            new globalThis.Request("https://i1.hdslb.com/broken", { headers: { "x-bilirefill-size": String(size) } }),
            new globalThis.Response(new Uint8Array(size), { headers: { "x-bilirefill-size": String(size) } })
        );
        const headers = { "x-bilirefill-time": String(Date.now() - 40 * 86400000), "x-bilirefill-size": String(size) };
        await cache.put(
            new globalThis.Request("https://i1.hdslb.com/40", { headers }),
            new globalThis.Response(new Uint8Array(size), { headers })
        );
    });
    await a.locator("#cover-limit").fill("1");
    await save();
    await a.getByText("约 600 KiB / 1 MiB").waitFor();
    assert.equal(await a.locator("#cover-count").textContent(), "1 张");
    assert.deepEqual(
        await a.evaluate(async () => (await (await globalThis.caches.open("bilirefill-covers-v1")).keys()).map((r) => r.url)),
        ["https://i1.hdslb.com/40"]
    );
    await a.locator("#cache-defaults").click();
    assert.deepEqual(await values(a), [7, 30, 10]);
    await save();
    await a.locator("#cover-size").getByText("约 0 KiB / 10 MiB").waitFor();
    assert.equal(await a.locator("#cover-count").textContent(), "0 张");
    await a.locator("#cover-limit").fill("13");
    await save();
    await a.locator("#clear-media").click();
    await a.getByText(/缓存已清除/).waitFor();
    await b.locator("#cache-status").getByText("其他页面已清除缓存。").waitFor();
    assert.equal(await b.locator("#cover-count").textContent(), "0 张");
    await a.reload();
    await a.locator("#manage").click();
    await a.getByText("约 0 KiB / 13 MiB").waitFor();
    assert.deepEqual(await values(a), [7, 30, 13]);
});

test("单张封面超过当前容量上限时仍可展示当前屏，不写入缓存也不清空已有封面", async (t) => {
    const { a } = await mediaPage(t, 1);
    await a.locator("#manage").click();
    await a.locator("#cover-limit").fill("1");
    await a.locator("#cache-save").click();
    await a.getByText("缓存设置已保存。").waitFor();
    await a.keyboard.press("Escape");
    await a.evaluate(async () => {
        const g = globalThis;
        const cache = await g.caches.open("bilirefill-covers-v1");
        const size = 64 * 1024;
        const headers = { "x-bilirefill-time": String(Date.now()), "x-bilirefill-size": String(size) };
        await cache.put(
            new g.Request("https://i1.hdslb.com/existing", { headers }),
            new g.Response(new Uint8Array(size), { headers })
        );
        const origFetch = g.fetch;
        g.fetch = async (url, options) => {
            if (url.startsWith("https://i1.hdslb.com/")) {
                g.covers.push(url);
                const canvas = new g.OffscreenCanvas(8, 8);
                canvas.getContext("2d").fillRect(0, 0, 8, 8);
                const png = await canvas.convertToBlob({ type: "image/png" });
                const padded = new g.Blob([png, new Uint8Array(1_200_000)], { type: "image/png" });
                return new g.Response(padded);
            }
            return origFetch(url, options);
        };
    });
    await allowMedia(a);
    await a.locator(".cover img").waitFor();
    const keys = await a.evaluate(async () => {
        const cache = await globalThis.caches.open("bilirefill-covers-v1");
        return (await cache.keys()).map((r) => r.url);
    });
    assert.deepEqual(keys, ["https://i1.hdslb.com/existing"]);
});

test("封面写满 1 MiB 后为新下载预留空间，按写入时间淘汰到 90% 以内", async (t) => {
    const { a } = await mediaPage(t, 3);
    await a.locator("#manage").click();
    await a.locator("#cover-limit").fill("1");
    await a.locator("#cache-save").click();
    await a.getByText("缓存设置已保存。").waitFor();
    await a.keyboard.press("Escape");
    await a.evaluate(async () => {
        const cache = await globalThis.caches.open("bilirefill-covers-v1");
        const size = 64 * 1024;
        for (let i = 0; i < 16; i++) {
            const headers = { "x-bilirefill-time": String(Date.now() - i * 60000), "x-bilirefill-size": String(size) };
            const key = new globalThis.Request("https://i1.hdslb.com/" + i, { headers });
            await cache.put(key, new globalThis.Response(new Uint8Array(size), { headers }));
        }
    });
    await a.locator("#manage").click();
    await a.getByText("约 1.0 MiB / 1 MiB").waitFor();
    await a.keyboard.press("Escape");
    await allowMedia(a);
    await a.locator(".cover img").nth(2).waitFor();
    const keys = await a.evaluate(async () => {
        const cache = await globalThis.caches.open("bilirefill-covers-v1");
        return (await cache.keys()).map((r) => r.url);
    });
    assert.equal(keys.length, 14 + 3);
    assert.ok(keys.includes("https://i1.hdslb.com/13"));
    assert.ok(!keys.includes("https://i1.hdslb.com/14") && !keys.includes("https://i1.hdslb.com/15"));
    assert.equal(keys.filter((url) => url.endsWith(".webp")).length, 3);
});

test("封面有效期短于资料时，当前屏到期只重新加载封面，缩短资料有效期立即清理", async (t) => {
    const { a } = await mediaPage(t, 1);
    await allowMedia(a);
    await a.locator(".cover img").waitFor();
    await a.locator("#manage").click();
    await a.locator("#cover-days").fill("1");
    await a.locator("#metadata-days").fill("15");
    await a.locator("#cache-save").click();
    await a.getByText("缓存设置已保存。").waitFor();
    await a.evaluate(() => {
        globalThis.localStorage.shift = String(8 * 86400000);
    });
    await a.keyboard.press("Escape");
    await a.waitForFunction(() => globalThis.covers.length === 2);
    await a.locator(".cover img").waitFor();
    assert.equal(await a.evaluate(() => globalThis.api.length), 1);
    await a.locator("#manage").click();
    await a.locator("#metadata-days").fill("2");
    await a.locator("#cache-save").click();
    await a.getByText("缓存设置已保存。").waitFor();
    assert.equal(await a.locator("#metadata-size").textContent(), "约 0 KiB / 10 MiB");
    assert.equal(await a.locator("#metadata-count").textContent(), "0 条");
    assert.equal(await a.locator("#cover-count").textContent(), "1 张");
    assert.match(await a.locator("#cover-size").textContent(), /约 [1-9]/);
    await a.keyboard.press("Escape");
    await a.waitForFunction(() => globalThis.api.length === 2 && globalThis.api[1].end);
    assert.equal(await a.evaluate(() => globalThis.covers.length), 2);
});

test("离线缩短缓存期限后立即移除过期封面并恢复本地标题与 UP 主占位", async (t) => {
    const { a } = await mediaPage(t, 1);
    await allowMedia(a);
    await a.locator(".cover img").waitFor();
    assert.equal(await a.locator(".title").first().textContent(), "远程 <b>1</b>");
    assert.equal(await a.locator(".owner a").first().textContent(), "作者 1");
    await a.evaluate(() => {
        globalThis.localStorage.shift = String(3 * 86400000);
        Object.defineProperty(globalThis.navigator, "onLine", { value: false, configurable: true });
    });
    await a.locator("#manage").click();
    await a.locator("#metadata-days").fill("1");
    await a.locator("#cover-days").fill("1");
    await a.locator("#cache-save").click();
    await a.getByText("缓存设置已保存。").waitFor();
    assert.equal(await a.locator("#metadata-count").textContent(), "0 条");
    assert.equal(await a.locator("#cover-count").textContent(), "0 张");
    await a.keyboard.press("Escape");
    await a.locator(".title").getByText("本地 1", { exact: true }).waitFor();
    assert.equal(await a.locator(".cover img").count(), 0);
    assert.equal(await a.locator(".owner .name").first().textContent(), "暂无 UP 主信息");
    assert.equal(await a.locator(".owner a").count(), 0);
    assert.equal(await a.evaluate(() => globalThis.api.length), 1);
    assert.equal(await a.evaluate(() => globalThis.covers.length), 1);
});

test("离线仅缩短资料有效期后恢复联网：同图复用、换图替换、无图移除", async (t) => {
    const { a } = await mediaPage(t, 1);
    await a.evaluate(() => {
        const g = globalThis;
        g.picMode = "a";
        const origFetch = g.fetch;
        g.fetch = async (url, options) => {
            if (url.startsWith("https://api.bilibili.com/x/article/cards?ids=")) {
                const ids = url.split("=")[1].split(",");
                const batch = { ids, start: Date.now() };
                g.api.push(batch);
                const pic = g.picMode === "none" ? "" : "http://i1.hdslb.com/bfs/archive/" + ids[0] + "_" + g.picMode + ".jpg";
                batch.end = Date.now();
                return g.Response.json({
                    code: 0,
                    data: {
                        [ids[0]]: {
                            bvid: ids[0],
                            title: "远程 " + g.picMode,
                            owner: { name: "作者 " + g.picMode, mid: 1 },
                            pic,
                        },
                    },
                });
            }
            if (url.startsWith("https://i1.hdslb.com/")) {
                g.covers.push(url);
                const size = url.includes("_b.") ? 16 : 8;
                const canvas = new g.OffscreenCanvas(size, size);
                canvas.getContext("2d").fillRect(0, 0, size, size);
                return new g.Response(await canvas.convertToBlob({ type: "image/webp" }));
            }
            return origFetch(url, options);
        };
    });
    const setOnline = (online) =>
        a.evaluate((value) => {
            Object.defineProperty(globalThis.navigator, "onLine", { value, configurable: true });
            globalThis.window.dispatchEvent(new globalThis.Event(value ? "online" : "offline"));
        }, online);
    const imgWidth = () => a.locator(".cover img").evaluate((el) => el.naturalWidth);

    // 1. 初始联网获取资料与封面 A（8x8）。
    await allowMedia(a);
    await a.locator(".cover img").waitFor();
    assert.equal(await imgWidth(), 8);
    assert.equal(await a.locator(".title").first().textContent(), "远程 a");

    // 2. 离线后仅缩短资料有效期至 1 天（封面保持 30 天）：回退本地标题，保留有效封面 A。
    await a.evaluate(() => {
        globalThis.localStorage.shift = String(3 * 86400000);
    });
    await setOnline(false);
    await a.locator("#manage").click();
    await a.locator("#metadata-days").fill("1");
    await a.locator("#cache-save").click();
    await a.getByText("缓存设置已保存。").waitFor();
    assert.equal(await a.locator("#metadata-count").textContent(), "0 条");
    assert.equal(await a.locator("#cover-count").textContent(), "1 张");
    await a.keyboard.press("Escape");
    await a.locator(".title").getByText("本地 1", { exact: true }).waitFor();
    assert.equal(await a.locator(".owner .name").first().textContent(), "暂无 UP 主信息");
    assert.equal(await imgWidth(), 8);

    // 3. 恢复联网且封面地址不变：更新资料但不重复下载封面 A。
    await setOnline(true);
    await a.locator(".title").getByText("远程 a", { exact: true }).waitFor();
    assert.equal(await imgWidth(), 8);
    assert.equal(await a.evaluate(() => globalThis.covers.length), 1);

    // 4. 资料再次过期并离线回退后，恢复联网且封面地址变为 B（16x16）：替换为封面 B。
    await a.evaluate(() => {
        globalThis.localStorage.shift = String(5 * 86400000);
    });
    await setOnline(false);
    await a.evaluate(() => globalThis.document.dispatchEvent(new globalThis.Event("visibilitychange")));
    await a.locator(".title").getByText("本地 1", { exact: true }).waitFor();
    assert.equal(await imgWidth(), 8);
    await a.evaluate(() => {
        globalThis.picMode = "b";
    });
    await setOnline(true);
    await a.locator(".title").getByText("远程 b", { exact: true }).waitFor();
    await a.waitForFunction(() => globalThis.document.querySelector(".cover img")?.naturalWidth === 16);
    assert.equal(await a.evaluate(() => globalThis.covers.length), 2);

    // 5. 资料再次过期并离线回退后，恢复联网且新资料无有效封面：移除旧封面 B 且不下载。
    await a.evaluate(() => {
        globalThis.localStorage.shift = String(7 * 86400000);
    });
    await setOnline(false);
    await a.evaluate(() => globalThis.document.dispatchEvent(new globalThis.Event("visibilitychange")));
    await a.locator(".title").getByText("本地 1", { exact: true }).waitFor();
    assert.equal(await imgWidth(), 16);
    await a.evaluate(() => {
        globalThis.picMode = "none";
    });
    await setOnline(true);
    await a.locator(".title").getByText("远程 none", { exact: true }).waitFor();
    assert.equal(await a.locator(".cover img").count(), 0);
    assert.equal(await a.evaluate(() => globalThis.covers.length), 2);
});

test("缓存异常与无障碍：清缓存失败不误报、并发同步保留失败提示、统计失败退出不确定态、高对比度进度条可见", async (t) => {
    const { a, context } = await mediaPage(t, 1);
    // 1. 首次统计失败后，进度条应退出不确定状态。
    await a.evaluate(() => {
        const g = globalThis;
        g.origKeys = g.caches.keys.bind(g.caches);
        g.caches.keys = async () => {
            throw new Error("boom");
        };
    });
    await a.locator("#manage").click();
    await a.locator("#cache-status").getByText("暂时无法统计缓存占用。").waitFor();
    assert.deepEqual(
        await a
            .locator("#usage progress")
            .evaluateAll((bars) => bars.map((bar) => ({ hasValue: bar.hasAttribute("value"), value: bar.value, max: bar.max }))),
        [
            { hasValue: true, value: 0, max: 1 },
            { hasValue: true, value: 0, max: 1 },
        ]
    );
    // 2. 高对比度模式下，两条进度条使用系统色边框与填充，保持可见。
    await a.emulateMedia({ forcedColors: "active" });
    const bars = await a.locator("#usage progress").evaluateAll((els) =>
        els.map((el) => {
            const style = globalThis.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return {
                adjust: style.forcedColorAdjust,
                border: style.borderTopWidth + " " + style.borderTopStyle,
                width: rect.width,
                height: rect.height,
            };
        })
    );
    for (const bar of bars) {
        assert.equal(bar.adjust, "none");
        assert.equal(bar.border, "1px solid");
        assert.ok(bar.width > 0 && bar.height >= 7);
    }
    await a.emulateMedia({ forcedColors: "none" });
    await a.evaluate(async () => {
        const g = globalThis;
        g.caches.keys = g.origKeys;
        const cache = await g.caches.open("bilirefill-covers-v1");
        const size = 64 * 1024;
        const headers = { "x-bilirefill-time": String(Date.now()), "x-bilirefill-size": String(size) };
        await cache.put(
            new g.Request("https://i1.hdslb.com/keep", { headers }),
            new g.Response(new Uint8Array(size), { headers })
        );
    });
    await a.keyboard.press("Escape");
    await a.locator("#manage").click();
    await a.locator("#cover-count").getByText("1 张").waitFor();

    // 3. 跨标签页清缓存部分失败：进行中不提前清零，失败后两页均反映真实剩余并提示失败。
    const b = await context.newPage();
    await b.goto(a.url());
    await b.locator("#manage").click();
    await b.locator("#cover-count").getByText("1 张").waitFor();
    await a.evaluate(() => {
        const g = globalThis;
        g.origDelete = g.caches.delete.bind(g.caches);
        g.caches.delete = async (name) => {
            if (name === "bilirefill-covers-v1") {
                await new Promise((_resolve, reject) => {
                    g.failDelete = () => reject(new Error("delete-failed"));
                });
            }
            return g.origDelete(name);
        };
    });
    await a.evaluate(() => {
        globalThis.failDelete = null;
    });
    await a.locator("#clear-media").click();
    await a.waitForFunction(() => typeof globalThis.failDelete === "function");
    // 删除尚未完成，B 页不能误报已清除。
    assert.equal(await b.locator("#cover-count").textContent(), "1 张");
    assert.equal(await b.locator("#cache-status").textContent(), "");
    await a.evaluate(() => globalThis.failDelete());
    await a.locator("#cache-status").getByText("清除缓存失败，请稍后重试。").waitFor();
    assert.equal(await a.locator("#cover-count").textContent(), "1 张");
    await b.locator("#cache-status").getByText("其他页面清除缓存失败，已刷新当前占用。").waitFor();
    assert.equal(await b.locator("#cover-count").textContent(), "1 张");

    // 3.5 跨标签页清缓存失败且 B 页同时统计失败：提示不包含“已刷新当前占用”。
    await b.evaluate(() => {
        const g = globalThis;
        g.origKeys = g.caches.keys.bind(g.caches);
        g.caches.keys = async () => {
            throw new Error("keys-failed");
        };
    });
    await a.evaluate(() => {
        globalThis.failDelete = null;
    });
    await a.locator("#clear-media").click();
    await a.waitForFunction(() => typeof globalThis.failDelete === "function");
    await a.evaluate(() => globalThis.failDelete());
    await b.locator("#cache-status").getByText("其他页面清除缓存失败，暂时无法统计缓存占用。").waitFor();
    assert.doesNotMatch(await b.locator("#cache-status").textContent(), /已刷新当前占用/);
    await b.evaluate(() => {
        globalThis.caches.keys = globalThis.origKeys;
    });

    // 4. 清缓存失败期间另一页修改设置：同步设置的同时保留清除失败提示。
    await a.evaluate(() => {
        globalThis.failDelete = null;
    });
    await a.locator("#clear-media").click();
    await a.waitForFunction(() => typeof globalThis.failDelete === "function");
    await b.locator("#cover-limit").fill("17");
    await b.locator("#cache-save").click();
    await a.waitForFunction(async () => {
        const data = await globalThis.chrome.storage.local.get("bilirefill:history-cache");
        return data["bilirefill:history-cache"]?.coverMiB === 17;
    });
    await a.evaluate(() => globalThis.failDelete());
    await b.getByText("缓存设置已保存。").waitFor();
    await a.locator("#cache-status").getByText("清除缓存失败，已同步其他页面的设置。").waitFor();
    assert.equal(await a.locator("#cover-limit").evaluate((el) => el.valueAsNumber), 17);
    await a.locator("#cover-size").getByText("/ 17 MiB").waitFor();

    // 5. 保存设置失败期间另一页修改设置：同步设置的同时保留保存失败提示。
    await a.evaluate(() => {
        const g = globalThis;
        g.caches.delete = g.origDelete;
        const origSet = g.chrome.storage.local.set.bind(g.chrome.storage.local);
        g.origSet = origSet;
        g.failSet = null;
        g.chrome.storage.local.set = () =>
            new Promise((_resolve, reject) => {
                g.failSet = () => reject(new Error("set-failed"));
            });
    });
    await a.locator("#cover-limit").fill("25");
    await a.locator("#cache-save").click();
    await a.waitForFunction(() => typeof globalThis.failSet === "function");
    await b.locator("#cover-limit").fill("19");
    await b.locator("#cache-save").click();
    await b.getByText("缓存设置已保存。").waitFor();
    await a.evaluate(() => globalThis.failSet());
    await a.locator("#cache-status").getByText("本次保存失败，已同步其他页面的设置。").waitFor();
    assert.equal(await a.locator("#cover-limit").evaluate((el) => el.valueAsNumber), 19);
    await a.locator("#cover-size").getByText("/ 19 MiB").waitFor();
});

test("联网资料缺失的 BV 静默保留本地卡片，刷新后仍冷却 24 小时，到期只补查缺失项", async (t) => {
    const { a } = await mediaPage(t, 2);
    await a.evaluate((id) => {
        globalThis.missing = id;
    }, mediaId(2));
    await allowMedia(a);
    await a.locator(".cover img").first().waitFor();
    assert.deepEqual(await a.evaluate(() => globalThis.api[0].ids), [mediaId(1), mediaId(2)]);
    assert.ok(await a.locator("#feedback").isHidden());
    assert.ok(await a.locator("#retry-media").isHidden());
    assert.equal(await a.locator(".title").last().textContent(), "本地 2");
    await a.locator("#manage").click();
    // 另一个 BV 只写入了缺失标记，不能算作资料。
    await a.locator("#metadata-count").getByText("1 条").waitFor();
    assert.equal(await a.locator("#cover-count").textContent(), "1 张");
    await a.keyboard.press("Escape");
    await a.evaluate(() => {
        globalThis.localStorage.shift = String(23 * 3600000);
    });
    await a.reload();
    await a.getByText("作者 1", { exact: true }).waitFor();
    await delay(350);
    assert.equal(await a.evaluate(() => globalThis.api.length), 0);
    assert.equal(await a.locator(".title").last().textContent(), "本地 2");
    await a.evaluate(() => {
        globalThis.localStorage.shift = String(24 * 3600000);
        globalThis.document.dispatchEvent(new globalThis.Event("visibilitychange"));
    });
    await a.getByText("作者 2", { exact: true }).waitFor();
    assert.deepEqual(await a.evaluate(() => globalThis.api.map((batch) => batch.ids)), [[mediaId(2)]]);
});

test("联网资料受限后停止自动请求，手动重试仍限速，异常封面和缺失项不影响本地浏览", async (t) => {
    const { a } = await mediaPage(t, 12);
    await a.evaluate(() => {
        globalThis.limited = 429;
    });
    await allowMedia(a);
    await a.getByText(/请求受限/).waitFor();
    assert.ok(await a.locator("#retry-media").isDisabled());
    await a.keyboard.press("End");
    await a.getByText("本地 11", { exact: true }).waitFor();
    await a.getByText(/联网加载已暂停/).waitFor();
    await delay(350);
    assert.equal(await a.evaluate(() => globalThis.api.length), 1);
    await a.evaluate(() => {
        globalThis.limited = 0;
        globalThis.invalid = true;
        globalThis.missing = "BV0000000012";
        globalThis.Cache.prototype.put = async () => {
            throw new globalThis.DOMException("quota", "QuotaExceededError");
        };
    });
    await a.locator("#retry-media").click();
    await a.getByText("作者 11", { exact: true }).waitFor();
    await a.waitForFunction(() => globalThis.covers.length === 1);
    const api = await a.evaluate(() => globalThis.api);
    assert.equal(api.length, 2);
    assert.ok(api[1].start - api[0].end >= 3000);
    await delay(200);
    assert.equal(await a.locator(".cover img").count(), 0);
    assert.equal(await a.locator(".title").last().textContent(), "本地 12");
    assert.ok(await a.locator("#feedback").isHidden());
    assert.ok(await a.locator("#retry-media").isHidden());
    // 缓存配额不足时，解除下一次限流也不能清掉缺失 BV 的页面内冷却。
    await a.evaluate(() => {
        const g = globalThis;
        g.localStorage.shift = String(2 * 3600000);
        g.invalid = false;
        g.missing = null;
        g.limited = 412;
        g.document.dispatchEvent(new g.Event("visibilitychange"));
    });
    await a.getByText(/联网加载已暂停/).waitFor();
    await a.evaluate(() => {
        globalThis.limited = 0;
    });
    await a.locator("#retry-media").click();
    await a.locator(".cover img").first().waitFor();
    assert.deepEqual(await a.evaluate(() => globalThis.api.slice(2).map((batch) => batch.ids)), [[mediaId(11)], [mediaId(11)]]);
    await a.keyboard.press("Home");
    await a.getByText("本地 1", { exact: true }).waitFor();
});

test("联网资料在两个历史页之间共享冷却与暂停状态，隐藏页不会补发排队请求", async (t) => {
    const { a, context } = await mediaPage(t, 25);
    await allowMedia(a);
    await a.waitForFunction(() => globalThis.api.length === 1);
    const other = await context.newPage();
    other.setDefaultTimeout(8000);
    await other.setViewportSize({ width: 1600, height: 960 });
    await other.goto(a.url());
    await other.locator(".card").nth(9).waitFor();
    await other.keyboard.press("End");
    await other.getByText("本地 21", { exact: true }).waitFor();
    await other.evaluate(() => {
        globalThis.limited = 412;
    });
    await a.keyboard.press("PageDown");
    await a.getByText("本地 11", { exact: true }).waitFor();
    await delay(350);
    await a.evaluate(() => {
        const g = globalThis;
        Object.defineProperty(g.document, "hidden", { value: true, configurable: true });
        g.document.dispatchEvent(new g.Event("visibilitychange"));
    });
    await other.getByText(/请求受限/).waitFor();
    const first = await a.evaluate(() => globalThis.api);
    const second = await other.evaluate(() => globalThis.api);
    assert.equal(first.length, 1);
    assert.equal(second.length, 1);
    assert.ok(second[0].start - first[0].end >= 3000);
    assert.deepEqual(second[0].ids, [21, 22, 23, 24, 25].map(mediaId));
    await a.evaluate(() => {
        const g = globalThis;
        delete g.document.hidden;
        g.document.dispatchEvent(new g.Event("visibilitychange"));
    });
    await a.getByText(/请求受限|联网加载已暂停/).waitFor();
    await delay(400);
    assert.equal(await a.evaluate(() => globalThis.api.length), 1);
});

test("联网资料忽略被裁掉的第二行，超时与连续筛选后只重查最终可见项", async (t) => {
    const { a } = await mediaPage(t, 20);
    await a.locator("#viewport").evaluate((el) => {
        el.style.height = "220px";
    });
    await a.evaluate(() => {
        const g = globalThis;
        const timeout = g.AbortSignal.timeout.bind(g.AbortSignal);
        g.AbortSignal.timeout = (ms) => {
            g.timeout = ms;
            return timeout(g.api.length ? ms : 25);
        };
    });
    await allowMedia(a);
    await a.waitForFunction(() => globalThis.api[0]?.end);
    assert.ok(await a.locator("#feedback").isHidden());
    assert.ok(await a.locator("#retry-media").isHidden());
    assert.equal(await a.evaluate(() => globalThis.timeout), 8000);
    assert.deepEqual(await a.evaluate(() => globalThis.api[0].ids), [1, 2, 3, 4, 5].map(mediaId));
    await a.getByRole("searchbox").fill("本地 13");
    await a.getByText("本地 13", { exact: true }).waitFor();
    await delay(300);
    await a.getByRole("searchbox").fill("本地 18");
    await a.getByText("作者 18", { exact: true }).waitFor();
    const api = await a.evaluate(() => globalThis.api);
    assert.equal(api.length, 2);
    assert.ok(api[1].start - api[0].end >= 3000);
    assert.deepEqual(api[1].ids, [mediaId(18)]);
});

test("历史页联网或命中缓存取得准确时长后回填估算与缺失记录，跳过多 P、异常缩短与已实测记录", async (t) => {
    const { context, a, url } = await setup(t);
    a.setDefaultTimeout(8500);
    await a.setViewportSize({ width: 1600, height: 960 });
    const ids = [1, 2, 3, 4, 5, 6].map(mediaId);
    const baseTime = new Date(2026, 11, 24, 12, 0).getTime();
    await a.evaluate(
        async ({ draft, ids, baseTime }) => {
            const rows = [
                {
                    ...draft,
                    bvid: ids[0],
                    p: 1,
                    cid: null,
                    title: "旧估算单P",
                    positionSec: 100,
                    durationSec: 200,
                    durationSource: "estimated",
                    legacyPercent: 50,
                    legacyTime: "2026-12-24 12:00:59",
                    updatedAt: baseTime + 59000,
                },
                {
                    ...draft,
                    bvid: ids[1],
                    p: 1,
                    cid: null,
                    title: "旧估算多P",
                    positionSec: 100,
                    durationSec: 200,
                    durationSource: "estimated",
                    legacyPercent: 50,
                    updatedAt: baseTime + 58000,
                },
                {
                    ...draft,
                    bvid: ids[2],
                    p: 1,
                    cid: null,
                    title: "旧估算已缩短",
                    positionSec: 300,
                    durationSec: 600,
                    durationSource: "estimated",
                    legacyPercent: 50,
                    updatedAt: baseTime + 57000,
                },
                {
                    ...draft,
                    bvid: ids[3],
                    p: 1,
                    title: "已实测时长",
                    positionSec: 90,
                    durationSec: 180,
                    updatedAt: baseTime + 56000,
                },
                {
                    ...draft,
                    bvid: ids[4],
                    p: 1,
                    cid: null,
                    title: "缺失时长旧记录",
                    positionSec: 60,
                    durationSec: null,
                    legacyPercent: 0,
                    updatedAt: baseTime + 55000,
                },
                {
                    ...draft,
                    bvid: ids[5],
                    p: 1,
                    cid: null,
                    title: "缓存命中的估算单P",
                    positionSec: 50,
                    durationSec: 100,
                    durationSource: "estimated",
                    legacyPercent: 50,
                    updatedAt: baseTime + 54000,
                },
            ];
            for (const row of rows) {
                await globalThis.client.savePart(row, 0);
            }
        },
        { draft, ids, baseTime }
    );
    await seedMetadata(a, [
        {
            bvid: ids[5],
            title: "缓存标题 6",
            ownerName: "缓存作者 6",
            ownerMid: 6,
            pic: "",
            videos: 1,
            duration: 250,
            fetchedAt: Date.now(),
        },
    ]);
    await context.route(/^https?:/, (route) => route.abort());
    await context.addInitScript((ids) => {
        const g = globalThis;
        const permissions = g.chrome.permissions;
        permissions.contains = async () => g.localStorage.granted === "yes";
        permissions.request = async () => {
            g.localStorage.granted = "yes";
            return true;
        };
        permissions.remove = async () => {
            g.localStorage.granted = "no";
            return true;
        };
        g.api = [];
        const meta = {
            [ids[0]]: { videos: 1, duration: 250 },
            [ids[1]]: { videos: 2, duration: 500 },
            [ids[2]]: { videos: 1, duration: 120 },
            [ids[3]]: { videos: 1, duration: 185 },
            [ids[4]]: { videos: 1, duration: 300 },
        };
        g.fetch = async (url, options) => {
            if (url.startsWith("https://api.bilibili.com/x/article/cards?ids=")) {
                const reqIds = url.split("=")[1].split(",");
                g.api.push(reqIds);
                const data = {};
                for (const id of reqIds) {
                    const info = meta[id];
                    if (!info) {
                        continue;
                    }
                    data[id] = {
                        bvid: id,
                        title: "远程 " + id,
                        owner: { name: "作者 " + id, mid: Number(id.slice(2)) },
                        pic: "http://i1.hdslb.com/bfs/archive/" + id + ".jpg",
                        videos: info.videos,
                        duration: info.duration,
                    };
                }
                return g.Response.json({ code: 0, data });
            }
            options.signal.throwIfAborted();
            const canvas = new g.OffscreenCanvas(8, 8);
            canvas.getContext("2d").fillRect(0, 0, 8, 8);
            return new g.Response(await canvas.convertToBlob({ type: "image/webp" }));
        };
    }, ids);
    const page = await context.newPage();
    page.setDefaultTimeout(8500);
    await page.setViewportSize({ width: 1600, height: 960 });
    await page.goto(new URL("history.html", url).href);
    const card = (bvid) => page.locator(`.card[data-bvid="${bvid}"]`);

    // 离线打开时，已缓存的单 P 准确时长也会自动回填数据库并去掉「约」。
    await card(ids[5])
        .locator(".duration")
        .filter({ hasText: /^00:50\/04:10$/ })
        .waitFor();
    await card(ids[5]).locator(".bilirefill-badge").filter({ hasText: "20%" }).waitFor();
    assert.equal(await card(ids[0]).locator(".duration").textContent(), "01:40/约03:20");

    // 开启联网加载：API 仅查询未缓存的 5 条，回填单 P 估算与缺失记录，原地更新进度且保留封面和标题。
    await page.locator("#online").click();
    await page.getByText("关闭联网加载").waitFor();
    await card(ids[0])
        .locator(".duration")
        .filter({ hasText: /^01:40\/04:10$/ })
        .waitFor();
    await card(ids[0]).locator(".bilirefill-badge").filter({ hasText: "40%" }).waitFor();
    await card(ids[0]).locator(".cover img").waitFor();
    assert.equal(await card(ids[0]).locator(".title").textContent(), "远程 " + ids[0]);
    await card(ids[4])
        .locator(".duration")
        .filter({ hasText: /^01:00\/05:00$/ })
        .waitFor();
    await card(ids[4]).locator(".bilirefill-badge").filter({ hasText: "20%" }).waitFor();
    assert.deepEqual(await page.evaluate(() => globalThis.api), [ids.slice(0, 5)]);

    // 多 P、缩短后小于已看位置、已有实测时长均保持原记录不变。
    assert.equal(await card(ids[1]).locator(".duration").textContent(), "01:40/约03:20");
    assert.equal(await card(ids[2]).locator(".duration").textContent(), "05:00/约10:00");
    assert.equal(await card(ids[3]).locator(".duration").textContent(), "01:30/03:00");
    assert.ok(!(await page.locator("#refresh").evaluate((el) => el.classList.contains("pending"))));

    // 核对 IndexedDB 持久化结果，关闭联网并刷新后仍展示准确时长。
    const stored = await a.evaluate(
        async (ids) => Promise.all(ids.map(async (bvid) => (await globalThis.client.getPart({ bvid, p: 1 })).data.record)),
        ids
    );
    assert.equal(stored[0].durationSec, 250);
    assert.equal(stored[0].durationSource, undefined);
    assert.equal(stored[0].revision, 2);
    assert.equal(stored[0].updatedAt, baseTime + 59000);
    assert.equal(stored[0].legacyPercent, 50);
    assert.equal(stored[1].durationSec, 200);
    assert.equal(stored[1].durationSource, "estimated");
    assert.equal(stored[1].revision, 1);
    assert.equal(stored[2].durationSec, 600);
    assert.equal(stored[2].durationSource, "estimated");
    assert.equal(stored[2].revision, 1);
    assert.equal(stored[3].durationSec, 180);
    assert.equal(stored[3].revision, 1);
    assert.equal(stored[4].durationSec, 300);
    assert.equal(stored[4].durationSource, undefined);
    assert.equal(stored[4].revision, 2);
    assert.equal(stored[5].durationSec, 250);
    assert.equal(stored[5].durationSource, undefined);
    assert.equal(stored[5].revision, 2);

    await page.locator("#online").click();
    await page.getByText("允许联网加载资料和封面").waitFor();
    await page.reload();
    await card(ids[0])
        .locator(".duration")
        .filter({ hasText: /^01:40\/04:10$/ })
        .waitFor();
    await card(ids[4])
        .locator(".duration")
        .filter({ hasText: /^01:00\/05:00$/ })
        .waitFor();
    await card(ids[5])
        .locator(".duration")
        .filter({ hasText: /^00:50\/04:10$/ })
        .waitFor();
});

test("历史页删除按确认时的版本提交，冲突保留新进度，多 P 重选代表且其他页面同步", async (t) => {
    const { context, a, url } = await setup(t);
    await context.setOffline(true);
    const time = new Date(2026, 11, 24, 11, 30).getTime();
    const save = (p, age, revision, positionSec) =>
        a.evaluate(
            ([row, version]) => globalThis.client.savePart(row, version),
            [
                {
                    ...draft,
                    p,
                    updatedAt: time - age * 86400000 + revision,
                    title: "测试视频",
                    partTitle: "第" + p + "集",
                    positionSec,
                },
                revision,
            ]
        );
    const read = (p) => a.evaluate((k) => globalThis.client.getPart(k), { ...key, p });
    for (const p of [1, 2, 3]) {
        assert.ok((await save(p, 3 - p, 0, 90)).ok);
    }
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(new URL("history.html", url).href);
    const card = page.locator(".card");
    const confirm = page.locator("#delete-confirm");
    await card.getByRole("button", { name: "删除 P3 的观看记录" }).click();
    await page.getByText("删除 P3 的观看记录？").waitFor();
    assert.ok((await save(3, 0, 1, 135)).ok);
    await card.locator(".bilirefill-badge").filter({ hasText: "75%" }).waitFor();
    await confirm.click();
    await page.getByText(/记录已改变，本次未删除/).waitFor();
    assert.equal((await read(3)).data.record.positionSec, 135);
    assert.ok(await confirm.isDisabled());
    await page.keyboard.press("Escape");
    await card.locator(".delete-part").click();
    await page.getByRole("button", { name: "取消" }).click();
    assert.equal((await read(3)).data.revision, 2);
    await card.locator(".delete-part").click();
    await confirm.click();
    await page.getByText("2026/12/23（1个）").waitFor();
    await page.getByText("1 个视频 · 2 条有效分 P 记录").waitFor();
    assert.match(await card.locator(".video").getAttribute("href"), /\?p=2$/);
    assert.deepEqual((await read(3)).data, { record: null, revision: 3 });
    assert.equal((await save(3, 0, 2, 165)).error.code, "CONFLICT");
    await card.locator(".details").hover();
    assert.equal(await page.getByRole("tooltip").textContent(), "2 条分 P");
    await card.locator(".details").click();
    const remove = page.locator("#parts").getByRole("button", { name: "删除 P1 的观看记录" });
    await remove.hover();
    assert.equal(await page.locator("#part-dialog").getByRole("tooltip").textContent(), "删除 P1 的观看记录");
    await remove.click();
    await confirm.click();
    await page.getByText("1 个视频 · 1 条有效分 P 记录").waitFor();
    assert.equal((await read(1)).data.record, null);
    assert.equal((await read(2)).data.record.partTitle, "第2集");
    await page.locator(".card .details").waitFor({ state: "detached" });
    await a.evaluate((k) => globalThis.client.deletePart(k, 1), key);
    await page.getByText("还没有观看记录").waitFor();
    assert.equal(await card.count(), 0);
    assert.ok((await save(1, 0, 2, 10)).ok);
    await page.getByText("有新的观看记录，点击刷新").waitFor();
    await page.locator("#refresh").click();
    await page.getByText("2026/12/24（1个）").waitFor();
    assert.equal(await card.count(), 1);
});

test("历史页读库期间合并通知，恢复复核可见进度，新增与跨日更新等主动刷新", async (t) => {
    const { context, a, url } = await setup(t);
    await context.setOffline(true);
    const time = new Date(2026, 11, 24, 12).getTime();
    const save = (revision, positionSec, overrides = {}) =>
        a.evaluate(
            ([row, v]) => globalThis.client.savePart(row, v),
            [{ ...draft, title: "原记录", updatedAt: time + revision, positionSec, ...overrides }, revision]
        );
    await save(0, 90);
    const page = await context.newPage();
    page.setDefaultTimeout(6500);
    await page.addInitScript(() => {
        const g = globalThis;
        g.messages = [];
        const proto = g.Worker.prototype;
        const post = proto.postMessage;
        proto.postMessage = function (data, ...args) {
            g.messages.push(data);
            return post.call(this, data, ...args);
        };
        const original = Object.getOwnPropertyDescriptor(proto, "onmessage");
        Object.defineProperty(proto, "onmessage", {
            ...original,
            set(callback) {
                original.set.call(this, (event) => {
                    if (event.data.type === "READY" && !g.releaseReady) {
                        g.releaseReady = () => callback(event);
                    } else {
                        callback(event);
                    }
                });
            },
        });
    });
    await page.goto(new URL("history.html", url).href);
    await page.waitForFunction(() => !!globalThis.releaseReady);
    await save(1, 108);
    await save(2, 135);
    await delay(150);
    assert.equal(await page.evaluate(() => globalThis.messages.length), 1);
    await page.evaluate(() => globalThis.releaseReady());
    const badge = page.locator(".bilirefill-badge");
    await badge.filter({ hasText: "75%" }).waitFor();
    assert.equal(await page.locator(".card .duration").innerText(), "02:15/03:00");
    assert.deepEqual(await page.evaluate(() => globalThis.messages.filter((m) => m.type === "SYNC").map((m) => m.keys)), [
        [{ ...key, revision: 3 }],
    ]);
    await page.evaluate(() => {
        const g = globalThis;
        Object.defineProperty(g.document, "hidden", { value: true, configurable: true });
        g.document.dispatchEvent(new g.Event("visibilitychange"));
    });
    await save(3, 180);
    await delay(180);
    assert.match(await badge.textContent(), /75%/);
    await page.evaluate(() => {
        const g = globalThis;
        delete g.document.hidden;
        g.document.dispatchEvent(new g.Event("visibilitychange"));
    });
    await badge.filter({ hasText: "100%" }).waitFor();
    assert.equal(await page.locator(".card .duration").innerText(), "03:00");
    await save(4, 171, { updatedAt: time + 86400000 });
    await page.getByText("有新的观看记录，点击刷新").waitFor();
    await save(0, 90, { bvid: "BV0000000099", title: "新增记录", updatedAt: time + 2 * 86400000 });
    await delay(250);
    assert.deepEqual(await page.locator(".title").allTextContents(), ["原记录"]);
    assert.equal(await page.locator(".date").textContent(), "2026/12/24（1个）");
    await page.locator("#refresh").click();
    await page.getByText("新增记录").waitFor();
    assert.deepEqual(await page.locator(".date").allTextContents(), ["2026/12/26（1个）", "2026/12/25（1个）"]);
    await page.evaluate(() => {
        const g = globalThis;
        g.dispatchEvent(new g.PageTransitionEvent("pagehide", { persisted: true }));
        g.dispatchEvent(new g.PageTransitionEvent("pageshow", { persisted: true }));
    });
    await page.getByText("新增记录").waitFor();
    assert.equal(await page.evaluate(() => globalThis.messages.filter((m) => m.type === "INIT").length), 3);
    await a.evaluate(async (k) => {
        await globalThis.chrome.storage.local.set({
            "bilirefill:changed": { ...k, revision: 999, operation: "save", eventId: "missed", operationId: "late" },
        });
    }, key);
    await page.getByText("同步失败，点击刷新").waitFor();
    assert.equal(await page.locator(".card").count(), 2);
});

function davFixture(t, mode = true) {
    const files = new Map([["/dav/", null]]);
    const writes = [];
    let fault = 0;
    async function init(reopened) {
        const { context, a, url, worker, restart } = reopened
            ? { context: reopened.context(), a: reopened, url: reopened.url() }
            : await setup(t, 1, mode);
        const handle = async (route) => {
            const req = route.request();
            const path = new URL(req.url()).pathname;
            const method = req.method();
            const headers = await req.allHeaders();
            if (headers.authorization !== "Basic " + Buffer.from("demo:pass").toString("base64")) {
                return route.fulfill({ status: 401 });
            }
            assert.ok(!headers.cookie && !headers["content-encoding"]);
            const action = typeof fault === "function" ? await fault(method, path, headers, req) : fault;
            const respond = (status, body) =>
                route.fulfill({ status, body, headers: action === "lost" ? { "X-Test-Lost-Reply": "1" } : {} });
            if (action && typeof action === "object") {
                return respond(action.status, action.body);
            }
            if (action && action !== "lost") {
                return respond(typeof action === "number" ? action : 503);
            }
            if (method === "PROPFIND") {
                if (!files.has(path)) {
                    return respond(404);
                }
                const wantsSize = (req.postData() ?? "").includes("getcontentlength");
                let xml = '<d:multistatus xmlns:d="DAV:">';
                for (const [key, value] of files) {
                    if (
                        key !== path &&
                        (headers.depth === "0" ||
                            !key.startsWith(path) ||
                            key.slice(path.length).replace(/\/$/, "").includes("/"))
                    ) {
                        continue;
                    }
                    xml +=
                        "<d:response><d:href>" +
                        key +
                        "</d:href><d:propstat><d:prop><d:resourcetype>" +
                        (value === null ? "<d:collection/>" : "") +
                        "</d:resourcetype>" +
                        (wantsSize && value !== null ? "<d:getcontentlength>" + value.length + "</d:getcontentlength>" : "") +
                        "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>";
                }
                return respond(207, xml + "</d:multistatus>");
            }
            if (method === "GET") {
                if (!files.get(path)) {
                    return respond(404);
                }

                return respond(200, files.get(path));
            }
            writes.push(path);
            if (method === "DELETE") {
                assert.ok(files.get(path));
                files.delete(path);
                return respond(204);
            }
            if (method === "MKCOL") {
                files.set(path, null);
                return respond(201);
            }
            assert.equal(method, "PUT");
            if (path.endsWith(".gz")) {
                assert.equal(headers["content-type"], "application/gzip");
            }
            files.set(path, req.postDataBuffer());
            return respond(201);
        };
        const attach = (ctx) => ctx.route("https://dav.example.test/**", handle);
        if (!reopened) {
            await attach(context);
        }
        const p = await context.newPage();
        p.setDefaultTimeout(4500);
        p.on("dialog", (d) => d.accept());
        p.on("pageerror", (e) => assert.fail(e));
        await p.goto(new URL("webdav.html", url).href);
        await p.locator("#config").evaluate((el) => (el.open = true));
        await p.fill("#address", "https://dav.example.test/dav/");
        await p.fill("#user", "demo");
        await p.fill("#password", "pass");
        if (!reopened) {
            await p.fill("#device", "PC");
        }
        const click = async (selector) => {
            await p.locator(selector).first().click();
            await p.locator("main:not([inert])").waitFor();
            const error = await p.locator("#feedback .error").allTextContents();
            assert.deepEqual(error, [], selector + " " + error.join());
        };
        return { a, p, click, worker, restart: () => restart(attach), context };
    }
    return {
        files,
        writes,
        init,
        setFault(value) {
            fault = value;
        },
    };
}
test("工具页只读预检、报告、跨页通知、备份下载与另一配置恢复", async (t) => {
    const { context, url, a } = await setup(t);
    await context.setOffline(true);
    await context.route(/^https?:/, (route) => route.fulfill({ path: "tests/fixtures/search.html", contentType: "text/html" }));
    const search = await context.newPage();
    await search.goto("https://search.bilibili.com/all?keyword=bilirefill");
    const popup = await context.newPage();
    await popup.goto(new URL("popup.html", url).href);
    const [tool] = await Promise.all([
        context.waitForEvent("page"),
        popup.getByRole("link", { name: "备份、迁移与恢复" }).click(),
    ]);
    tool.setDefaultTimeout(6000);
    await tool.waitForURL(new URL("transfer.html", url).href);
    assert.equal(tool.workers().length, 0);
    const entry = {
        name: "Bilibili视频观看历史记录",
        namespace: "Bilibili-video-History",
        storage: {
            data: {
                [key.bvid + "?p=2"]: "o" + JSON.stringify(["已观看", "01:30", "50%", "2022-08-07 12:01:30", "<img src=x>_标题"]),
                [key.bvid + "?p=3"]: ["已观看", null, null, "2022-08-07 12:01:30", "损坏"],
            },
        },
    };
    const file = {
        name: "tm.txt",
        mimeType: "text/plain",
        buffer: Buffer.from(JSON.stringify({ scripts: [{ name: "其他", storage: { data: { secret: 1 } } }, entry] })),
    };
    await tool.locator("#file").setInputFiles(file);
    await tool.locator("#apply:enabled").waitFor();
    assert.equal(await tool.locator("#added").innerText(), "1");
    assert.equal(await tool.locator("#broken").innerText(), "1");
    assert.equal(await tool.locator("img").count(), 0);
    const read = (page) => page.evaluate((k) => globalThis.client.getPart(k), key);
    assert.equal((await read(a)).data.revision, 0);
    const download = async (selector) => {
        const [item] = await Promise.all([tool.waitForEvent("download"), tool.locator(selector).click()]);
        assert.match(item.suggestedFilename(), /^bilirefill-(backup|report|damaged)-.+\.json$/);
        return readFile(await item.path());
    };
    const issues = JSON.parse(await download("#report")).issues;
    assert.equal(issues.length, 1);
    assert.equal(issues[0].raw[4], "损坏");
    const history = await context.newPage();
    history.setDefaultTimeout(6000);
    await history.goto(new URL("history.html", url).href);
    await history.getByText("还没有观看记录").waitFor();
    await tool.locator("#apply").click();
    await tool.getByText(/导入完成，实际写入 1 条/).waitFor();
    await history.getByText("已导入观看记录，点击刷新").waitFor();
    assert.equal(await history.locator(".card").count(), 0);
    await history.locator("#refresh").click();
    await history.locator(".card").waitFor();
    assert.match(await tool.innerText("#source"), /其中 1 条时长为估算值/);
    assert.equal(await history.locator(".card .duration").innerText(), "01:30/约03:00");
    await history.getByLabel("视频时长").selectOption("custom");
    await history.getByLabel("最短时长").fill("4");
    await history.getByText("没有找到符合条件的观看记录").waitFor();
    await history.getByLabel("最短时长").fill("3");
    await history.locator(".card").waitFor();
    await search.locator(".bilirefill-badge").filter({ hasText: "50%" }).waitFor({ timeout: 5000 });
    const saved = await read(a);
    assert.equal(saved.data.record.positionSec, 90);
    assert.equal(saved.data.record.durationSec, 180);
    assert.equal(saved.data.record.durationSource, "estimated");
    await a.evaluate((k) => globalThis.client.deletePart({ ...k, p: 10 }, 0), key);
    const buffer = await download("#backup");
    await tool.getByRole("status").filter({ hasText: "包含 1 条观看记录和 0 条 UP 主偏好" }).waitFor();
    const backup = JSON.parse(buffer);
    assert.equal(backup.format, "bilirefill");
    assert.equal(backup.version, 1);
    assert.equal(backup.history.records.length, 2);
    assert.deepEqual(backup.up.records, []);
    const damagedReport = tool.getByRole("button", { name: "下载损坏记录清单" });
    assert.equal(await damagedReport.count(), 0);
    const putHistory = (value) =>
        tool.evaluate(
            (row) =>
                new Promise((resolve, reject) => {
                    const request = globalThis.indexedDB.open("bilirefill-history");
                    request.onerror = () => reject(request.error);
                    request.onsuccess = () => {
                        const db = request.result;
                        const tx = db.transaction("records", "readwrite");
                        tx.objectStore("records").put(row);
                        tx.oncomplete = () => resolve();
                        tx.onabort = () => reject(tx.error);
                        db.close();
                    };
                }),
            value
        );
    const removed = { bvid: key.bvid, p: 4, status: "deleted", updatedAt: 1000, revision: 0 };
    await putHistory(removed);
    assert.deepEqual(JSON.parse(await download("#backup")).history.records, backup.history.records);
    assert.doesNotMatch(await tool.getByRole("status").innerText(), /损坏/);
    assert.equal(await damagedReport.count(), 0);
    const bad = { bvid: key.bvid, p: 3, status: "bad" };
    await putHistory(bad);
    assert.deepEqual(JSON.parse(await download("#backup")).history.records, backup.history.records);
    await tool
        .getByRole("status")
        .filter({ hasText: /已跳过 1 条损坏记录.*请下载损坏记录清单/ })
        .waitFor();
    await damagedReport.waitFor();
    assert.deepEqual(JSON.parse(await download("#parts button")).damaged, [JSON.stringify([bad.bvid, bad.p])]);
    assert.deepEqual(
        (await drillRows(tool)).find((row) => row.p === bad.p),
        bad
    );
    await putHistory({ ...removed, p: bad.p, revision: 2 });
    await damagedReport.click();
    await tool.getByText("当前没有需要核对的损坏记录。").waitFor();
    assert.equal(await damagedReport.count(), 0);
    const fresh = await setup(t);
    await fresh.context.setOffline(true);
    const restore = await fresh.context.newPage();
    restore.setDefaultTimeout(6000);
    await restore.goto(new URL("transfer.html", fresh.url).href);
    await restore.locator("#file").setInputFiles({ name: "backup.json", mimeType: "application/json", buffer });
    await restore.locator("#apply:enabled").waitFor();
    assert.equal(await restore.locator("#scope input:checked").count(), 3);
    assert.match(await restore.innerText("#source"), /1 个视频 \/ 1 条有效分 P 记录/);
    assert.equal(await restore.innerText("#added"), "1");
    assert.equal(await restore.innerText("#skipped"), "0");
    assert.match(await restore.getByRole("status").innerText(), /待写入 1 条/);
    assert.equal(await restore.locator("#samples li").count(), 1);
    assert.match(await restore.innerText("#samples"), /P2 · .*标题/);
    await restore.locator("#apply").click();
    await restore.getByText(/导入完成，实际写入 1 条。所选范围本机共 1 条，抽查一致 1 \/ 1/).waitFor();
    assert.deepEqual(await read(fresh.a), saved);
    const deleted = await fresh.a.evaluate((k) => globalThis.client.getPart({ ...k, p: 10 }), key);
    assert.deepEqual(deleted.data, { record: null, revision: 1 });
    await restore.locator("#retry").click();
    await restore.getByText(/预检完成，待写入 0 条/).waitFor();
    assert.equal(await restore.locator("#skipped").innerText(), "1");
    assert.ok(await restore.locator("#apply").isDisabled());
});

test("工具页冲突、待处理项与下载报告排除已删除的分 P，下载前复查本机状态", async (t) => {
    const { context, url, a } = await setup(t);
    await context.setOffline(true);
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(new URL("transfer.html", url).href);
    const remove = (p, revision = 0) => a.evaluate(([k, rev]) => globalThis.client.deletePart(k, rev), [{ ...key, p }, revision]);
    assert.ok((await remove(2)).ok);
    assert.ok((await a.evaluate((r) => globalThis.client.savePart(r, 0), { ...draft, p: 4 })).ok);
    const part = (p) => ({ ...draft, p, revision: 1, title: "标题" + p });
    const deleted = (p) => ({ ...key, p, status: "deleted", updatedAt: 2000, revision: 2 });
    const conflict = (p) => [part(p), { ...part(p), positionSec: 45 }];
    const records = [part(2), part(3), deleted(3), deleted(4), ...conflict(5), ...conflict(6)];
    await page.locator("#file").setInputFiles({
        name: "mixed.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify({ history: { records } })),
    });
    await page.locator("#report:enabled").waitFor();
    assert.equal(await page.innerText("#conflicts"), "4");
    assert.equal(await page.locator("#issues li").count(), 4);
    assert.doesNotMatch(await page.innerText("#issues"), /:[234] ·/);
    assert.match(await page.getByRole("status").innerText(), /请核对 4 项报告/);
    assert.ok((await remove(6)).ok);
    const [item] = await Promise.all([page.waitForEvent("download"), page.click("#report")]);
    const text = await readFile(await item.path(), "utf8");
    assert.doesNotMatch(text, /deleted|标题[2346]/);
    assert.deepEqual(
        JSON.parse(text).issues.map((i) => i.raw),
        conflict(5)
    );
    assert.equal(await page.innerText("#conflicts"), "2");
    assert.equal(await page.locator("#issues li").count(), 2);
    assert.ok((await remove(5)).ok);
    await page.click("#report");
    await page.getByText("当前没有待处理项。").waitFor();
    assert.equal(await page.innerText("#conflicts"), "0");
    assert.equal(await page.locator("#issues li").count(), 0);
    assert.ok(await page.locator("#report").isHidden());
    await page.click("#retry");
    await page.getByText("预检完成，待写入 0 条。", { exact: true }).waitFor();
    assert.ok(await page.locator("#report").isHidden());
});

test("工具页按文件分区选择导入范围，手动备份始终包含历史和 UP 主偏好", async (t) => {
    const { context, url, a } = await setup(t);
    await context.setOffline(true);
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(new URL("transfer.html", url).href);
    const history = { records: [{ ...draft, revision: 1 }] };
    const preference = { mid: 123, name: "测试 UP", playbackRate: 1.5, aiSubtitle: true, updatedAt: 1 };
    const up = { records: [preference] };
    const readUp = () =>
        page.evaluate(async () => (await globalThis.chrome.runtime.sendMessage({ type: "GET_CREATOR", mid: 123 })).data);
    const readHistory = () => a.evaluate(async (k) => (await globalThis.client.getPart(k)).data.record, key);
    const selectFile = async (value) => {
        await page
            .locator("#file")
            .setInputFiles({ name: "backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)) });
        await page.locator("#preview").waitFor();
    };
    await selectFile({ history, up });
    assert.equal(await page.locator("#added").innerText(), "2");
    const selectHistory = page.getByRole("checkbox", { name: "观看历史" });
    const selectUp = page.getByRole("checkbox", { name: "UP 主偏好" });
    const selectSettings = page.getByRole("checkbox", { name: "扩展设置" });
    assert.ok((await selectHistory.isChecked()) && (await selectUp.isChecked()));
    assert.ok((await selectSettings.isDisabled()) && !(await selectSettings.isChecked()));
    await selectHistory.uncheck();
    await page.locator("#apply:enabled").waitFor();
    assert.equal(await page.locator("#added").innerText(), "1");
    assert.equal(await readUp(), null);
    await page.click("#apply");
    await page.getByText(/导入完成，实际写入 1 条/).waitFor();
    assert.deepEqual(await readUp(), preference);
    assert.equal(await readHistory(), null);
    await page.mouse.move(0, 0);
    await selectUp.uncheck();
    await page.getByText(/请至少勾选一项/).waitFor();
    assert.ok(await page.locator("#preview").isHidden());
    assert.ok(await page.locator("#apply").isDisabled());
    await selectHistory.check();
    await page.locator("#apply:enabled").waitFor();
    assert.equal(await page.locator("#skipped").innerText(), "0");
    await page.click("#apply");
    await page.getByText(/导入完成，实际写入 1 条/).waitFor();
    assert.deepEqual(await readHistory(), history.records[0]);
    const [item] = await Promise.all([page.waitForEvent("download"), page.click("#backup")]);
    const exported = JSON.parse(await readFile(await item.path()));
    assert.deepEqual(exported.history, history);
    assert.deepEqual(exported.up, up);
    await selectFile({ up });
    assert.equal(await page.locator("#scope input:checked").count(), 1);
    assert.ok((await selectUp.isChecked()) && (await selectHistory.isDisabled()));
    assert.equal(await page.locator("#skipped").innerText(), "1");
    assert.ok(await page.locator("#apply").isDisabled());
    await selectFile({ history });
    assert.ok((await selectHistory.isChecked()) && (await selectUp.isDisabled()));
    assert.equal(await page.locator("#skipped").innerText(), "1");
});

test("工具页跳过未知或无效设置，保留本机值并继续导入历史和 UP 主偏好", async (t) => {
    const { a, url } = await setup(t);
    const local = { "bilirefill:colorScheme": "dark", "bilirefill:showProgress": false, defaultPlaybackRate: 1.25 };
    await a.evaluate((values) => globalThis.chrome.storage.local.set(values), local);
    await a.goto(new URL("transfer.html", url).href);
    const history = { records: [{ ...draft, revision: 1 }] };
    const creator = { mid: 121, name: "测试", playbackRate: 1.5, updatedAt: 1 };
    const up = { records: [creator] };
    const select = (settings) =>
        a.locator("#file").setInputFiles({
            name: "backup.json",
            mimeType: "application/json",
            buffer: Buffer.from(JSON.stringify({ format: "bilirefill", version: 1, exportedAt: 2000, history, up, settings })),
        });
    const unknown = { "bvh:colorScheme": "light", "bvh:showProgress": true, webdav: { password: "secret" } };
    await select(unknown);
    await a.locator("#apply:enabled").waitFor();
    const settingsBox = a.locator('#scope input[value="settings"]');
    assert.ok(await settingsBox.isDisabled());
    assert.equal(await settingsBox.isChecked(), false);
    assert.match(await a.innerText("#source"), /已跳过 3 项未知或无效设置/);
    assert.equal(await a.innerText("#added"), "2");
    assert.equal(await a.innerText("#updated"), "0");
    await select({ ...unknown, defaultPlaybackRate: 99, rememberCreator: true });
    await a.locator("#settings-rule").waitFor();
    assert.ok(await settingsBox.isChecked());
    assert.match(await a.innerText("#source"), /已跳过 4 项未知或无效设置/);
    assert.match(await a.innerText("#settings-rule"), /UP 主记忆开启/);
    assert.doesNotMatch(await a.innerText("#settings-rule"), /默认倍速|界面主题|封面进度条|undefined/);
    assert.doesNotMatch(await a.innerText("#preview"), /secret/);
    await a.click("#apply");
    await a.getByText(/导入完成，实际写入 3 条/).waitFor();
    const keys = [...Object.keys(local), ...Object.keys(unknown), "rememberCreator"];
    assert.deepEqual(await a.evaluate((keys) => globalThis.chrome.storage.local.get(keys), keys), {
        ...local,
        rememberCreator: true,
    });
    assert.deepEqual(await drillRows(a), history.records);
    assert.deepEqual(
        await a.evaluate(async () => (await globalThis.chrome.runtime.sendMessage({ type: "GET_CREATOR", mid: 121 })).data),
        creator
    );
});

test("工具页可将扩展设置分别与观看历史、UP 主偏好组合导入", async (t) => {
    const { a, url } = await setup(t);
    await a.evaluate(() => globalThis.chrome.storage.local.set({ "bilirefill:colorScheme": "dark" }));
    await a.setViewportSize({ width: 320, height: 600 });
    await a.goto(new URL("transfer.html", url).href);
    const settings = {
        "bilirefill:badgeTheme": "strawberry",
        "bilirefill:colorScheme": "dark",
        "bilirefill:showProgress": false,
        "bilirefill:historyPanelPosition": null,
        rememberCreator: true,
        rememberAISubtitle: false,
        defaultPlaybackRate: 1.25,
    };
    const history = { records: [{ ...draft, revision: 1 }] };
    const up = { records: [{ mid: 121, name: "测试", playbackRate: 1.5, updatedAt: 1 }] };
    const restore = async (excluded) => {
        await a.locator("#file").setInputFiles({
            name: "mixed.json",
            mimeType: "application/json",
            buffer: Buffer.from(JSON.stringify({ history, up, settings })),
        });
        await a.locator("#preview").waitFor();
        assert.equal(await a.locator("#scope input:checked").count(), 3);
        assert.ok(await a.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
        await a.uncheck('#scope input[value="' + excluded + '"]');
        await a.locator("#apply:enabled").waitFor();
        assert.equal(await a.innerText("#added"), "1");
        assert.equal(await a.innerText("#updated"), "1");
        assert.equal(await a.innerText("#skipped"), "0");
        await a.click("#apply");
        await a.getByText(/导入完成，实际写入 2 条/).waitFor();
        assert.deepEqual(await a.evaluate((keys) => globalThis.chrome.storage.local.get(keys), Object.keys(settings)), settings);
        assert.equal(await a.locator("html").getAttribute("data-scheme"), "dark");
    };
    const readUp = () =>
        a.evaluate(async () => (await globalThis.chrome.runtime.sendMessage({ type: "GET_CREATOR", mid: 121 })).data);
    await restore("up");
    assert.deepEqual(await drillRows(a), history.records);
    assert.equal(await readUp(), null);
    settings.defaultPlaybackRate = 2;
    history.records[0].updatedAt++;
    history.records[0].positionSec = 135;
    await restore("history");
    assert.deepEqual(await readUp(), up.records[0]);
    assert.equal((await drillRows(a))[0].positionSec, draft.positionSec);
});

test("工具页默认预检全部分区，历史库不可用时取消勾选可继续，切换范围不重复读取文件", async (t) => {
    const { context, url } = await setup(t);
    await context.setOffline(true);
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(new URL("transfer.html", url).href);
    await page.evaluate(() => {
        const idb = globalThis.indexedDB;
        const open = idb.open.bind(idb);
        globalThis.historyReads = 0;
        idb.open = (name, version) => {
            if (name === "bilirefill-history") {
                globalThis.historyReads++;
                throw Error("模拟历史库不可用");
            }
            return open(name, version);
        };
    });
    const data = {
        history: { records: [{ ...draft, revision: 1 }] },
        up: { records: [{ mid: 121, name: "测试", playbackRate: 2, updatedAt: 0 }] },
    };
    await page
        .locator("#file")
        .setInputFiles({ name: "mixed.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(data)) });
    await page.getByText("模拟历史库不可用").waitFor();
    await page.evaluate(() => {
        globalThis.document.querySelector("#file").files[0].arrayBuffer = () => {
            throw Error("重复读取文件");
        };
    });
    await page.uncheck('#scope input[value="history"]');
    await page.click("#apply");
    await page.getByText(/导入完成，实际写入 1 条/).waitFor();
    assert.equal(await page.evaluate(() => globalThis.historyReads), 1);
});

test("工具页按批暂停，重开后仅续导原文件的剩余分 P", async (t) => {
    const { context, url, a } = await setup(t);
    await context.setOffline(true);
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(new URL("transfer.html", url).href);
    const records = Array.from({ length: 202 }, (_, i) => ({ ...draft, p: i + 1, revision: 1 }));
    const deleted = { bvid: key.bvid, p: 203, status: "deleted", updatedAt: 1000, revision: 2 };
    const file = {
        name: "bilirefill-backup-2025-01-01T00-00-00.000Z.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify({ history: { records: [deleted, ...records] } })),
    };
    await page.locator("#file").setInputFiles(file);
    await page.locator("#apply:enabled").waitFor();
    // 首批启动后立即点击暂停，保证请求发出时下一批还未开始。
    await page.locator("#apply").evaluate((button) => {
        button.click();
        button.ownerDocument.querySelector("#pause").click();
    });
    await page.getByText(/已暂停，已提交 99 条/).waitFor();
    assert.ok(
        await page.evaluate(() => Object.keys(globalThis.localStorage).some((key) => key.startsWith("bilirefill:transfer:")))
    );
    await page.reload();
    await page.locator("#file").setInputFiles(file);
    await page.getByText(/上次已提交 99 条.*待写入 103 条/).waitFor();
    assert.equal(await page.innerText("#skipped"), "99");
    assert.equal(await page.innerText("#added"), "103");
    await page.locator("#apply").click();
    await page.getByText(/导入完成，实际写入 103 条.*共 202 条/).waitFor();
    const reply = await a.evaluate((bvid) => globalThis.client.listParts(bvid), key.bvid);
    assert.deepEqual(reply.data, records);
});

// 在网页环境模拟播放器。换源测试可以让清单和地址按不同顺序更新。
function mockPlayer() {
    globalThis.manifestReads = 0;
    globalThis.player = {
        getManifest() {
            globalThis.manifestReads++;
            if (globalThis.manifestOverride !== undefined) {
                return globalThis.manifestOverride;
            }
            const url = new URL(globalThis.location.href);
            const p = Number(url.searchParams.get("p") ?? 1);
            return { bvid: url.pathname.split("/")[2], p, cid: 100 + p };
        },
    };
}

async function fixtures(t) {
    const { context, a } = await setup(t);
    // 拦截页面请求并使用脱敏片段，验证正式清单、内容脚本、后台和 IndexedDB。
    await context.setOffline(true);
    await context.addInitScript(mockPlayer);
    await context.route(/^https?:/, (route) => {
        const { hostname } = new URL(route.request().url());
        if (hostname === "www.bilibili.com" || hostname === "search.bilibili.com") {
            return route.fulfill({
                path: hostname.startsWith("www.") ? "tests/fixtures/video.html" : "tests/fixtures/search.html",
                contentType: "text/html",
            });
        }
        return route.abort();
    });
    const errors = [];
    context.on("page", (page) => {
        page.setDefaultTimeout(6000);
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("console", (message) => {
            if (message.text().includes("[BiliRefill]")) {
                errors.push(message.text());
            }
        });
    });
    const video = await context.newPage();
    const search = await context.newPage();
    await search.goto("https://search.bilibili.com/all?keyword=javascript");
    await video.goto("https://www.bilibili.com/video/" + key.bvid + "/?p=2");
    assert.equal(await search.title(), "搜索页结构样本");
    assert.equal(await video.title(), "分 P 播放页结构样本");
    const read = async (part = key) => {
        const reply = await a.evaluate((k) => globalThis.client.getPart(k), part);
        assert.ok(reply.ok, reply.error?.message);
        return reply.data;
    };
    const waitFor = async (part, expected) => {
        const deadline = Date.now() + 8000;
        for (;;) {
            const { record } = await read(part);
            if (Object.entries(expected).every(([field, value]) => record?.[field] === value)) {
                return;
            }
            if (Date.now() > deadline) {
                assert.fail("等待历史更新超时 " + JSON.stringify({ part, expected, record, errors }));
            }
            await delay(40);
        }
    };
    return { context, video, search, read, waitFor, errors };
}

test("MV3 双标签页同步、停止并唤醒后台、删除防复写和浏览器重启", async (t) => {
    const { context, worker, a, url, restart } = await setup(t);
    const b = await context.newPage();
    await b.goto(url);
    const read = (page) => page.evaluate((k) => globalThis.client.getPart(k), key);
    const waitForRevision = (revision) => b.waitForFunction((n) => globalThis.last?.revision === n, revision, { timeout: 5000 });
    await b.evaluate(
        (k) =>
            globalThis.client.observePart(k, (r) => {
                globalThis.last = r.data;
            }),
        key
    );
    await waitForRevision(0);
    const malformed = await a.evaluate((bvid) => globalThis.chrome.runtime.sendMessage({ type: "GET_PART", bvid }), key.bvid);
    assert.equal(malformed.error.code, "INVALID_REQUEST");
    const saved = await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    assert.equal(saved.data.revision, 1);
    await waitForRevision(1);
    assert.deepEqual(await b.evaluate(() => globalThis.last.record), { ...draft, revision: 1 });
    const summaries = await b.evaluate((k) => globalThis.client.getSummaries([{ bvid: k.bvid }, k, { ...k, p: 1 }]), key);
    assert.deepEqual(
        summaries.data.map((item) => item.partCount),
        [1, 1, 0]
    );
    await stopWorker(context, a, worker.url());
    assert.deepEqual(await read(b), saved);
    const deleted = await a.evaluate((k) => globalThis.client.deletePart(k, 1), key);
    assert.equal(deleted.data.revision, 2);
    await waitForRevision(2);
    assert.equal(await b.evaluate(() => globalThis.last.record), null);
    const stale = await b.evaluate((row) => globalThis.client.savePart(row, 1), draft);
    assert.equal(stale.error.code, "CONFLICT");
    const reopened = await restart();
    assert.deepEqual(await read(reopened), { ok: true, data: { record: null, revision: 2 } });
    const revisit = await reopened.evaluate((row) => globalThis.client.savePart(row, 2), draft);
    assert.equal(revisit.data.revision, 3);
});

async function play(page) {
    await page.locator(".bpx-player-video-wrap > video").evaluate(async (video) => {
        await video.play();
        await new Promise((resolve) => video.addEventListener("timeupdate", () => resolve(), { once: true }));
        video.pause();
    });
}

async function seek(page, position) {
    await page.locator(".bpx-player-video-wrap > video").evaluate(async (video, time) => {
        video.currentTime = time;
        await new Promise((resolve) => video.addEventListener("seeked", () => resolve(), { once: true }));
    }, position);
}

// 暂停时拖动不单独写库。用离页和恢复事件提交确定的测试位置。
async function seekAndLeave(page, position) {
    await seek(page, position);
    await page.evaluate(() => {
        globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pagehide", { persisted: true }));
        globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pageshow", { persisted: true }));
    });
}

test("UP 主偏好跟随主播放器，区分手动操作、临时倍速与延迟到达的 AI 中文字幕", async (t) => {
    const { video, search, errors } = await fixtures(t);
    const popup = await video.context().newPage();
    const worker = video.context().serviceWorkers()[0];
    await popup.goto(new URL("popup.html", worker.url()).href);
    const read = (mid = 123) =>
        popup.evaluate(async (mid) => (await globalThis.chrome.runtime.sendMessage({ type: "GET_CREATOR", mid })).data, mid);
    const waitRate = (rate) =>
        video.waitForFunction((rate) => globalThis.document.querySelector("video").playbackRate === rate, rate);
    const speed = video.getByRole("button", { name: "1.5x" });
    const ai = video.locator('[data-lan="ai-zh"]');
    const addAI = () =>
        video.evaluate(() => {
            globalThis.document
                .querySelector(".bpx-player-ctrl-subtitle")
                .insertAdjacentHTML(
                    "beforeend",
                    '<button class="bpx-player-ctrl-subtitle-language-item" data-lan="ai-zh">AI 中文</button>'
                );
        });
    await video.evaluate(() => {
        const doc = globalThis.document;
        doc.body.insertAdjacentHTML(
            "beforeend",
            '<div id="app"></div><h1 class="video-title">相同标题</h1><div class="up-info-container"><div class="up-detail-top"><a class="up-name" href="//space.bilibili.com/123/">甲</a></div></div>'
        );
        const videoData = { bvid: globalThis.location.pathname.split("/")[2], owner: { mid: 123, name: "甲", face: "private" } };
        globalThis.__INITIAL_STATE__ = { videoData };
        doc.querySelector("#app").__vue__ = { $store: { state: { videoData } } };
        const root = doc.querySelector(".bpx-docker-major");
        root.insertAdjacentHTML(
            "beforeend",
            `<button class="bpx-player-ctrl-playbackrate-menu-item" data-value="1.5">1.5x</button>
            <section class="test-controls"><div class="bpx-player-ctrl-subtitle">
                <button class="bpx-player-ctrl-subtitle-close-switch bpx-state-active">关闭字幕</button>
                <button class="bpx-player-ctrl-subtitle-language-item" data-lan="zh-CN">人工中文</button>
                <button class="bpx-player-ctrl-subtitle-language-item" data-lan="ai-en">AI 英文</button>
            </div></section>`
        );
        root.addEventListener("click", ({ target }) => {
            if (target.dataset.value) {
                doc.querySelector("video").playbackRate = Number(target.dataset.value);
            } else if (target.closest(".bpx-player-ctrl-subtitle")) {
                root.querySelector(".bpx-state-active")?.classList.remove("bpx-state-active");
                target.classList.add("bpx-state-active");
            }
        });
    });
    await loadMedia(video);
    assert.ok(await popup.locator("#creatorOptions").isHidden());
    await popup.check("#rememberCreator");
    assert.equal(await popup.isChecked("#rememberAISubtitle"), false);
    assert.deepEqual(
        await popup.locator("select option").evaluateAll((nodes) => nodes.map((node) => Number(node.value))),
        [0.5, 0.75, 1, 1.25, 1.5, 2]
    );
    await popup.selectOption("select", "1.25");
    await popup.check("#rememberAISubtitle");
    await waitRate(1.25);
    await video.locator("video").evaluate((v) => {
        v.playbackRate = 2;
        v.playbackRate = 1.25;
    });
    await video.getByText("AI 英文").click();
    await video.getByText("人工中文").click();
    await video.getByText("关闭字幕").click();
    await addAI();
    assert.equal(await read(), null);
    await speed.click();
    await ai.click();
    await popup.waitForFunction(async () => {
        const row = (await globalThis.chrome.runtime.sendMessage({ type: "GET_CREATOR", mid: 123 })).data;
        return row?.playbackRate === 1.5 && row.aiSubtitle;
    });
    await ai.evaluate((el) => el.remove());
    await video.getByText("关闭字幕").evaluate((el) => el.classList.add("bpx-state-active"));
    await loadMedia(video, true);
    await waitRate(1.5);
    await addAI();
    await video.locator('[data-lan="ai-zh"].bpx-state-active').waitFor();
    await popup.selectOption("select", "1.5");
    await popup.waitForFunction(async () => {
        const row = (await globalThis.chrome.runtime.sendMessage({ type: "GET_CREATOR", mid: 123 })).data;
        return row?.aiSubtitle && !("playbackRate" in row);
    });
    await popup.selectOption("select", "0.75");
    await waitRate(0.75);
    await video.getByText("关闭字幕").click();
    await popup.waitForFunction(
        async () => !(await globalThis.chrome.runtime.sendMessage({ type: "GET_CREATOR", mid: 123 })).data
    );
    await speed.click();
    await waitRate(1.5);
    // 清单先于 URL 和视频源切换，同一 BV/P 的不同 CID 也不能沿用已有绑定。
    await video.evaluate(() => {
        globalThis.manifestOverride = { bvid: globalThis.location.pathname.split("/")[2], p: 2, cid: 999 };
    });
    await speed.evaluate((button) => (button.dataset.value = "2"));
    await speed.click();
    assert.equal((await read()).playbackRate, 1.5);
    await video.evaluate(() => {
        globalThis.manifestOverride = undefined;
        globalThis.history.pushState(null, "", "/video/BV1xx411c7mB/?p=2");
        globalThis.document.querySelector("h1").textContent = "另一个标题";
    });
    await loadMedia(video);
    // 新 BV 已在播放，页面详情和作者区仍为旧 BV。点击不得被写到旧作者。
    await video.evaluate(() => (globalThis.document.querySelector("video").playbackRate = 2));
    await speed.click();
    assert.equal((await read()).playbackRate, 1.5);
    await speed.evaluate((button) => (button.dataset.value = "1.5"));
    await video.evaluate(() => {
        globalThis.document.querySelector("#app").__vue__.$store.state.videoData = {
            bvid: "BV1xx411c7mB",
            owner: { mid: 456, name: "乙" },
        };
    });
    await waitRate(0.75);
    assert.equal((await read()).playbackRate, 1.5);
    assert.equal(await read(456), null);
    await popup.uncheck("#rememberCreator");
    await popup.locator("#creatorOptions").waitFor({ state: "hidden" });
    await speed.click();
    await ai.click();
    await popup.check("#rememberCreator");
    await waitRate(0.75);
    await video.locator(".bpx-player-ctrl-subtitle-close-switch.bpx-state-active").waitFor();
    assert.equal(await read(456), null);
    // 播放器在同一个菜单上延迟恢复上一次字幕。
    await ai.evaluate((el) => el.click());
    await video.locator(".bpx-player-ctrl-subtitle-close-switch.bpx-state-active").waitFor();
    assert.equal(await read(456), null);
    await video.locator(".test-controls").evaluate((el) => {
        el.replaceWith(el.cloneNode(true));
    });
    await ai.click();
    await popup.waitForFunction(
        async () => (await globalThis.chrome.runtime.sendMessage({ type: "GET_CREATOR", mid: 456 })).data?.aiSubtitle
    );
    await speed.click();
    await popup.waitForFunction(
        async () => (await globalThis.chrome.runtime.sendMessage({ type: "GET_CREATOR", mid: 456 })).data?.playbackRate === 1.5
    );
    // 相同标题、同一作者、不同 BV，作者链接一直留在旧页。
    await video.evaluate(() => {
        globalThis.history.pushState(null, "", "/video/BV1xx411c7mC/?p=2");
        globalThis.document.querySelector("#app").__vue__.$store.state.videoData.bvid = "BV1xx411c7mC";
        globalThis.document.querySelector(".bpx-player-ctrl-subtitle-close-switch").click();
    });
    await loadMedia(video, true);
    await waitRate(1.5);
    await video.locator('[data-lan="ai-zh"].bpx-state-active').waitFor();
    assert.equal((await read(456)).name, "乙");
    assert.equal(await search.title(), "搜索页结构样本");
    assert.deepEqual(errors, []);
});

test("播放页与搜索页同步，重访保留上次位置，删除后所有已打开会话停写", async (t) => {
    const { context, video, search, read, waitFor, errors } = await fixtures(t);
    const insertEnding = () =>
        video.evaluate((bvid) => {
            const link = globalThis.document.createElement("a");
            link.href = "/video/" + bvid;
            link.className = "bpx-player-ending-related-item";
            const cover = globalThis.document.createElement("div");
            cover.className = "bpx-player-ending-related-item-img";
            link.append(cover);
            globalThis.document.body.append(link);
        }, key.bvid);
    await insertEnding();
    await search.evaluate(() => {
        const card = globalThis.document.querySelector(".bili-video-card");
        for (const p of [1, 2, 10]) {
            const clone = card.cloneNode(true);
            clone.querySelector("a").search = "?from=home&p=" + p;
            globalThis.document.body.append(clone);
        }
    });
    await loadMedia(video);
    await waitFor(key, { status: "visited", partTitle: "第二集", durationSec: 180, cid: 102 });
    await video.getByText("P2 · 已访问").waitFor({ state: "attached" });
    await search.getByText("P2 · 已访问", { exact: true }).first().waitFor({ state: "attached" });
    assert.equal(await search.locator(".bilirefill-mark").count(), 2);
    await seek(video, 14);
    assert.equal((await read()).revision, 1);
    await video.reload();
    await loadMedia(video);
    const visited = video.getByText("已访问", { exact: true });
    await visited.waitFor();
    const historyTime = async () =>
        video.evaluate((t) => new Date(t).toLocaleString("zh-CN", { hour12: false }), (await read()).record.updatedAt);
    await visited.hover();
    assert.equal(await video.getByRole("tooltip").textContent(), await historyTime());
    await video.mouse.move(4, 4);
    await play(video);
    assert.equal((await read()).record.status, "visited");
    await seekAndLeave(video, 90);
    await waitFor(key, { positionSec: 90 });
    await search.getByText("P2 · 已观看 01:30 · 50%").first().waitFor({ state: "attached" });
    assert.deepEqual(
        await search
            .locator(".bilirefill-progress")
            .evaluateAll((bars) => bars.map((bar) => bar.style.getPropertyValue("--bilirefill-width"))),
        ["50%", "50%"]
    );
    const second = await context.newPage();
    await second.goto(video.url());
    await loadMedia(second);
    await second.locator(".bilirefill-resume").waitFor();
    await video.reload();
    await loadMedia(video);
    const resume = video.getByRole("button", { name: "续播 01:30 · 50%" });
    await resume.waitFor();
    const area = video.locator(".bpx-player-video-area");
    await area.evaluate((node) => (node.style.cssText = "position:fixed; inset:0;"));
    const panel = video.locator(".bilirefill-panel");
    await video.waitForFunction(
        () => globalThis.document.querySelector(".bilirefill-panel").getBoundingClientRect().bottom <= globalThis.innerHeight - 64
    );
    await area.evaluate((node) => node.removeAttribute("style"));
    await video.waitForFunction(
        () => globalThis.document.querySelector(".bilirefill-panel").getBoundingClientRect().bottom > globalThis.innerHeight - 64
    );
    const settings = panel.getByRole("button", { name: "历史进度设置" });
    const remove = panel.locator(".bilirefill-delete");
    assert.ok(await remove.isHidden());
    const compact = await panel.boundingBox();
    const settingsBox = await settings.boundingBox();
    const resumeLabel = resume.locator(".bilirefill-extra");
    assert.equal(await resumeLabel.textContent(), "续播 ");
    assert.equal(await resumeLabel.evaluate((el) => el.getBoundingClientRect().width), 0);
    assert.equal(await resumeLabel.evaluate((el) => el.nextSibling.textContent), "01:30 · 50%");
    const leavePanel = async () => {
        await video.mouse.move(4, 4);
        await panel.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished)));
        assert.deepEqual(await panel.boundingBox(), compact);
    };
    assert.equal(await panel.evaluate((el) => el.getAnimations({ subtree: true }).length), 0);
    await panel.evaluate((el) => {
        el.addEventListener("transitionrun", (event) => {
            if (event.propertyName === "width") {
                el.dataset.transitionHeight = String(el.getBoundingClientRect().height);
            }
        });
    });
    await resume.hover();
    assert.equal(await video.getByRole("tooltip").textContent(), await historyTime());
    const expanded = await panel.boundingBox();
    assert.ok((await resumeLabel.boundingBox()).width > 0);
    assert.equal(await panel.getAttribute("data-transition-height"), String(compact.height));
    assert.ok(expanded.width > compact.width);
    assert.equal(expanded.height, compact.height);
    assert.deepEqual(await settings.boundingBox(), settingsBox);
    await leavePanel();
    await settings.click();
    await remove.hover();
    assert.equal(await video.getByRole("tooltip").textContent(), "左键双击删除当前分 P 的历史");
    const opened = await panel.boundingBox();
    assert.ok(opened.x >= 0 && opened.x < expanded.x);
    assert.equal(opened.x + opened.width, expanded.x + expanded.width);
    assert.deepEqual(await settings.boundingBox(), settingsBox);
    assert.ok((await remove.boundingBox()).x < settingsBox.x);
    await resume.click({ button: "right" });
    await remove.click({ button: "right" });
    await remove.click();
    await settings.click();
    await leavePanel();
    assert.ok(await remove.isHidden());
    assert.equal((await read()).record.positionSec, 90);
    await insertEnding();
    await video.getByText("P2 · 已观看 01:30 · 50%").waitFor({ state: "attached" });
    await play(video);
    await seekAndLeave(video, 25);
    await waitFor(key, { positionSec: 25 });
    await resume.click();
    await video.waitForFunction(() => {
        const media = globalThis.document.querySelector("video");
        return !media.paused && media.currentTime >= 90 && media.currentTime < 92;
    });
    await settings.click();
    await remove.dblclick();
    await video.locator(".bilirefill-panel").waitFor({ state: "detached" });
    await video.locator(".bilirefill-mark").waitFor({ state: "detached" });
    await second.locator(".bilirefill-panel").waitFor({ state: "detached" });
    await search.locator(".bilirefill-mark").first().waitFor({ state: "detached" });
    assert.equal(await search.locator(".bili-video-card").count(), 4);
    const deleted = await read();
    assert.equal(deleted.record, null);
    await loadMedia(video, true);
    await play(video);
    await play(second);
    await second.close();
    assert.deepEqual(await read(), deleted);
    await video.reload();
    await loadMedia(video);
    await waitFor(key, { status: "visited", revision: deleted.revision + 1 });
    assert.deepEqual(errors, []);
});

async function selectPart(page, p) {
    await page.evaluate((p) => {
        globalThis.document
            .querySelectorAll(".video-pod__item")
            .forEach((item, i) => item.classList.toggle("active", i + 1 === p));
    }, p);
}

test("历史续播位置超过当前视频时长时跳到片尾，不提示无法跳转或从头播放", async (t) => {
    const { video, waitFor, errors } = await fixtures(t);
    await loadMedia(video);
    await play(video);
    await seekAndLeave(video, 90);
    await waitFor(key, { positionSec: 90 });
    await video.reload();
    await loadMedia(video, false, 89.75);
    await video.locator(".bilirefill-resume").click();
    assert.equal(await video.locator(".bilirefill-status").textContent(), "");
    await video.waitForFunction(() => {
        const media = globalThis.document.querySelector("video");
        return !media.seeking && media.currentTime === media.duration && media.paused;
    });
    assert.deepEqual(errors, []);
});

test("视频页历史浮层随弹窗主题切换，杯中水位与续播进度一致", async (t) => {
    const { context, video, waitFor, read, errors } = await fixtures(t);
    await loadMedia(video);
    await play(video);
    await seekAndLeave(video, 90);
    await waitFor(key, { positionSec: 90 });
    await video.reload();
    await loadMedia(video);
    const panel = video.locator(".bilirefill-panel");
    const resume = panel.getByRole("button", { name: "续播 01:30 · 50%" });
    await resume.waitFor();
    const classic = await panel.boundingBox();
    const popup = await context.newPage();
    await popup.goto(new URL("popup.html", context.serviceWorkers()[0].url()).href);
    const theme = popup.getByRole("group", { name: "主题", exact: true });
    await theme.getByRole("button", { name: "莓莓气泡" }).click();
    await video.locator(".bilirefill-strawberry .bilirefill-panel").waitFor();
    const cup = resume.locator(".bilirefill-cup");
    const water = await cup.evaluate((el) => {
        const style = globalThis.getComputedStyle(el);
        return { level: style.getPropertyValue("--bilirefill-level"), layers: style.backgroundPositionY.split(", ").length };
    });
    assert.equal(water.level, "50%");
    assert.equal(water.layers, 3);
    const compact = await panel.boundingBox();
    const glass = await cup.boundingBox();
    assert.ok(glass.y < compact.y && glass.y + glass.height > compact.y + compact.height);
    const strawberryIcon = await cup.evaluate((el) => globalThis.getComputedStyle(el).backgroundImage);
    await theme.getByRole("button", { name: "晴空苏打" }).click();
    await video.locator(".bilirefill-sky-soda .bilirefill-panel").waitFor();
    assert.deepEqual(await panel.boundingBox(), compact);
    assert.deepEqual(await cup.boundingBox(), glass);
    assert.notEqual(await cup.evaluate((el) => globalThis.getComputedStyle(el).backgroundImage), strawberryIcon);
    assert.equal(await cup.evaluate((el) => globalThis.getComputedStyle(el).getPropertyValue("--bilirefill-level")), "50%");
    await resume.hover();
    const tooltip = video.getByRole("tooltip");
    const historyTime = await tooltip.textContent();
    const expanded = await panel.boundingBox();
    assert.ok(expanded.width > compact.width);
    assert.equal(expanded.height, compact.height);
    const settings = panel.locator(".bilirefill-settings");
    const remove = panel.locator(".bilirefill-delete");
    assert.ok(await settings.isHidden());
    await resume.click({ button: "right" });
    assert.ok(await remove.isHidden());
    await cup.hover();
    assert.equal(await tooltip.textContent(), historyTime + "\n右键弹出设置");
    await cup.click({ button: "right", position: { x: glass.width / 2, y: 3 } });
    await remove.hover();
    await tooltip.waitFor();
    const tip = await tooltip.boundingBox();
    assert.ok(tip.y + tip.height <= glass.y);
    assert.ok((await remove.boundingBox()).x < glass.x);
    assert.deepEqual(await cup.boundingBox(), glass);
    await cup.click({ button: "right" });
    await video.mouse.move(1, 1);
    await panel.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished)));
    await remove.waitFor({ state: "hidden" });
    await theme.getByRole("button", { name: "经典黑" }).click();
    await video.locator(".bilirefill-cup-theme").waitFor({ state: "detached" });
    assert.ok(await settings.isVisible());
    assert.ok(await cup.isHidden());
    assert.deepEqual(await panel.boundingBox(), classic);
    await video.mouse.move(classic.x + 2, classic.y + classic.height / 2);
    await video.mouse.down();
    await video.mouse.move(video.viewportSize().width - 5, 160, { steps: 5 });
    await video.mouse.up();
    await video.mouse.move(1, 1);
    await video.setViewportSize({ width: 540, height: 350 });
    await theme.getByRole("button", { name: "晴空苏打" }).click();
    await video.locator(".bilirefill-sky-soda .bilirefill-panel").waitFor();
    await video.waitForFunction(() => {
        const el = globalThis.document.querySelector(".bilirefill-panel");
        const rect = el.getBoundingClientRect();
        const label = el.querySelector(".bilirefill-extra");
        return rect.left > 250 && rect.right + label.scrollWidth <= globalThis.innerWidth;
    });
    const nearEdge = await panel.boundingBox();
    await resume.hover();
    await video.getByRole("tooltip").waitFor();
    const full = await panel.boundingBox();
    assert.ok(Math.abs(full.x - nearEdge.x) <= 1 && full.x + full.width <= 540);
    await cup.click();
    await video.waitForFunction(() => {
        const media = globalThis.document.querySelector("video");
        return !media.paused && media.currentTime >= 90;
    });
    await cup.click({ button: "right" });
    await remove.click();
    assert.ok((await read()).record);
    await remove.dblclick();
    await panel.waitFor({ state: "detached" });
    assert.equal((await read()).record, null);
    assert.deepEqual(errors, []);
});

test("视频页拖动历史进度浮层，刷新和打开其他视频时恢复位置，窗口缩小时保持可见", async (t) => {
    const { context, video, read, waitFor, errors } = await fixtures(t);
    const viewport = { width: 1200, height: 720 };
    await video.setViewportSize(viewport);
    await loadMedia(video);
    await play(video);
    await seekAndLeave(video, 90);
    await waitFor(key, { positionSec: 90 });
    await video.reload();
    await loadMedia(video);

    const panel = video.locator(".bilirefill-panel");
    await panel.waitFor();
    const compact = await panel.boundingBox();
    const { x, y, width, height } = compact;
    const start = { x: x + 2, y: y + height / 2 };
    const position = { left: 830, top: 430 };
    const waitForPosition = (page) =>
        page.waitForFunction(({ left, top }) => {
            const rect = globalThis.document.querySelector(".bilirefill-panel")?.getBoundingClientRect();
            return rect?.left === left && rect.top === top;
        }, position);

    for (const [left, top] of [
        [x + width / 2, y + 2],
        [x + width - 2, y + height / 2],
        [x + width / 2, y + height - 2],
        [start.x, start.y],
    ]) {
        await video.mouse.move(left, top);
        const cursor = await video.evaluate(
            ([left, top]) => globalThis.getComputedStyle(globalThis.document.elementFromPoint(left, top)).cursor,
            [left, top]
        );
        assert.equal(cursor, "move");
    }
    assert.deepEqual(await panel.boundingBox(), compact);
    await video.mouse.down();
    await video.mouse.move(start.x + position.left - x, start.y + position.top - y, { steps: 8 });
    await waitForPosition(video);
    await video.mouse.up();
    assert.ok(await video.locator("video").evaluate((media) => media.paused));
    assert.equal((await read()).record.positionSec, 90);
    await video.reload();
    await loadMedia(video);
    await waitForPosition(video);

    await video.setViewportSize({ width: 540, height: 350 });
    await video.waitForFunction(() => {
        const panel = globalThis.document.querySelector(".bilirefill-panel");
        const rect = panel?.getBoundingClientRect();
        return rect?.left >= 0 && rect.top >= 0 && rect.right <= globalThis.innerWidth && rect.bottom <= globalThis.innerHeight;
    });
    await panel.locator(".bilirefill-resume").hover();
    await panel.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished)));
    const resized = await panel.boundingBox();
    assert.ok(resized.x + resized.width <= 540 && resized.y + resized.height <= 350);
    await video.setViewportSize(viewport);
    await waitForPosition(video);

    const other = await context.newPage();
    await other.setViewportSize(viewport);
    await other.goto("https://www.bilibili.com/video/BV1xx411c7mC/?p=2");
    await loadMedia(other);
    await waitFor({ ...key, bvid: "BV1xx411c7mC" }, { status: "visited" });
    await other.reload();
    await loadMedia(other);
    await waitForPosition(other);
    assert.deepEqual(errors, []);
});

test("MAIN 只返回三个字段，清单缺失、地址冲突和换源后 CID 冲突均不写入", async (t) => {
    const { video, read, waitFor, errors } = await fixtures(t);
    await video.evaluate(() => {
        globalThis.manifestOverride = null;
        globalThis.replies = [];
        globalThis.document.addEventListener("bilirefill:reply-manifest", (e) => globalThis.replies.push(e.detail));
    });
    await loadMedia(video);
    await video.waitForFunction(() => globalThis.manifestReads > 0);
    assert.equal((await read()).revision, 0);
    const manifest = { ...key, cid: 12345678901 };
    for (const patch of [{ cid: 0 }, { cid: "123" }, { p: 1 }, { bvid: "BV1xx411c7mB" }]) {
        await video.evaluate(
            (value) => {
                globalThis.manifestOverride = value;
                globalThis.document.querySelector("video").dispatchEvent(new globalThis.Event("playing"));
            },
            { ...manifest, ...patch }
        );
        assert.equal((await read()).revision, 0);
    }
    // 清单晚于媒体就绪，没有新的媒体事件也应恢复。
    await video.evaluate((value) => {
        globalThis.manifestOverride = { ...value, unrelated: "private" };
    }, manifest);
    await waitFor(key, { status: "visited", cid: manifest.cid });
    assert.deepEqual(JSON.parse(await video.evaluate(() => globalThis.replies.at(-1))), manifest);
    await play(video);
    await seekAndLeave(video, 83);
    await waitFor(key, { status: "watched", positionSec: 83, cid: manifest.cid });
    const previous = await read();
    await video.evaluate(() => globalThis.manifestOverride.cid++);
    await loadMedia(video, true);
    await play(video);
    await seekAndLeave(video, 91);
    assert.deepEqual(await read(), previous);
    assert.deepEqual(errors, []);
});

test("连续播放中 SPA 切换 BV 和分 P 时立即保存旧进度，先换源时不读新时间", async (t) => {
    const { video, read, waitFor, errors } = await fixtures(t);
    const next = { bvid: "BV1xx411c7mB", p: 2 };
    const p1 = { ...next, p: 1 };
    async function start(part) {
        await waitFor(part, { status: "visited" });
        const first = await read(part);
        await video.locator("video").evaluate((media) => media.play());
        await video.waitForFunction(() => globalThis.document.querySelector("video").currentTime > 1.5);
        assert.deepEqual(await read(part), first);
        return first.revision;
    }
    const switchTo = (part) =>
        video.evaluate(({ bvid, p }) => {
            const time = globalThis.document.querySelector("video").currentTime;
            globalThis.history.pushState(null, "", "/video/" + bvid + "/?p=" + p);
            return time;
        }, part);

    await loadMedia(video);
    const first = await start(key);
    const beforeBV = await switchTo(next);
    await waitFor(key, { revision: first + 1 });
    assert.ok((await read(key)).record.positionSec >= beforeBV);
    assert.equal((await read(next)).revision, 0);
    await loadMedia(video);
    const second = await start(next);
    const beforePart = await switchTo(p1);
    await selectPart(video, 1);
    await waitFor(next, { revision: second + 1 });
    assert.ok((await read(next)).record.positionSec >= beforePart);
    await loadMedia(video);
    const third = await start(p1);
    await loadMedia(video);
    await switchTo({ ...key, p: 1 });
    await waitFor({ ...key, p: 1 }, { status: "visited", positionSec: null });
    // 即使页面没有时间控件，先换源清零前由 1 秒定时采样缓存的旧进度也会被补写，且不读新源时间。
    await waitFor(p1, { revision: third + 1 });
    const p1Saved = await read(p1);
    assert.ok(p1Saved.record.positionSec > 0 && p1Saved.record.positionSec < 5);
    assert.equal((await read(key)).revision, first + 1);
    assert.equal((await read(next)).revision, second + 1);
    assert.deepEqual(errors, []);
});

test("播放中按 1 秒定时内存采样，先换源时用内存采样保存旧 P，不写入新 P", async (t) => {
    const { video, read, waitFor, errors } = await fixtures(t);
    const p1 = { ...key, p: 1 };
    await loadMedia(video);
    await waitFor(key, { status: "visited" });
    const first = await read();
    await video.locator("video").evaluate((media) => media.play());
    await seek(video, 83.25);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.deepEqual(await read(), first);
    // 模拟新源先于 URL 就绪且媒体归零。
    await video.evaluate(() => {
        globalThis.document.querySelector("video").removeAttribute("src");
        globalThis.document.querySelector("video").load();
    });
    await waitFor(key, { revision: first.revision + 1 });
    const saved = await read();
    assert.ok(saved.record.positionSec >= 83.25 && saved.record.positionSec < 86);
    assert.equal(saved.record.durationSec, 180);
    await video.evaluate(() => globalThis.history.pushState(null, "", "?p=1"));
    await selectPart(video, 1);
    await loadMedia(video);
    await waitFor(p1, { status: "visited", positionSec: null });
    await play(video);
    await seekAndLeave(video, 5);
    await waitFor(p1, { status: "watched", positionSec: 5 });
    assert.deepEqual(await read(), saved);
    assert.deepEqual(errors, []);
});

test("地址先变、媒体先换、前进后退、换清晰度和连播均隔离分 P", async (t) => {
    const { video, search, read, waitFor, errors } = await fixtures(t);
    const p1 = { ...key, p: 1 };
    await video.evaluate(() => globalThis.history.replaceState(null, "", "?p=1"));
    await selectPart(video, 1);
    await loadMedia(video);
    await waitFor(p1, { status: "visited" });
    await play(video);
    await seekAndLeave(video, 83);
    await waitFor(p1, { positionSec: 83 });
    const first = await read(p1);
    await video.evaluate(() => globalThis.history.replaceState(null, "", "?from=home"));
    await video.evaluate(() => globalThis.history.pushState(null, "", "?p=2"));
    await selectPart(video, 2);
    // 旧媒体尚未换源，此时任何事件都不能记给 P2。
    await seek(video, 171);
    assert.deepEqual(await read(), { revision: 0, record: null });
    await loadMedia(video);
    await waitFor(key, { status: "visited" });
    await play(video);
    await seekAndLeave(video, 12);
    await waitFor(key, { positionSec: 12 });
    const second = await read();
    assert.deepEqual(await read(p1), first);
    await search.getByText("多 P · 2 条").waitFor({ state: "attached" });
    assert.equal(await search.locator(".bilirefill-progress").count(), 0);

    // 先换源再改地址，复用同一 video。
    await selectPart(video, 1);
    await loadMedia(video);
    await video.goBack();
    await video.getByRole("button", { name: /续播 01:23/ }).waitFor();
    await loadMedia(video);
    await loadMedia(video, true);
    assert.equal(await video.locator(".bilirefill-resume").count(), 1);
    assert.deepEqual(await read(p1), first);
    assert.deepEqual(await read(), second);

    // 自动连播：ended → 换源 → 地址 → 选集 → playing。
    await play(video);
    await seek(video, 179.8);
    await video.locator("video").evaluate(async (media) => {
        await media.play();
        await new Promise((resolve) => media.addEventListener("ended", () => resolve(), { once: true }));
    });
    await waitFor(p1, { positionSec: 180 });
    await loadMedia(video);
    await video.goForward();
    await selectPart(video, 2);
    await video.getByRole("button", { name: /续播 00:12/ }).waitFor();
    await play(video);
    await seekAndLeave(video, 7);
    await waitFor(key, { positionSec: 7 });
    const remove = video.locator(".bilirefill-delete");
    await video.locator(".bilirefill-settings").click();
    await remove.focus();
    await video.keyboard.press("Enter");
    assert.equal((await read()).record.positionSec, 7);
    await remove.dblclick();
    await search.getByText("已观看 03:00 · 100%", { exact: true }).waitFor({ state: "attached" });
    assert.equal((await read()).record, null);
    assert.deepEqual(errors, []);
});

test("普通单视频、非主播放器、快速 A → B → C、搜索链接复用与封面延迟挂载", async (t) => {
    const { video, search, read, waitFor, errors } = await fixtures(t);
    const a = { ...key, p: 1 };
    const b = { bvid: "BV1xx411c7mB", p: 1 };
    const c = { bvid: "BV1xx411c7mC", p: 1 };
    await video.evaluate(() => {
        globalThis.document.querySelector(".video-pod__list").remove();
        globalThis.history.replaceState(null, "", "./");
        globalThis.document.body.prepend(globalThis.document.createElement("video"));
    });
    await loadMedia(video);
    await waitFor(a, { status: "visited" });
    await play(video);
    await seekAndLeave(video, 43);
    await waitFor(a, { positionSec: 43 });
    await video.evaluate(
        ([b, c]) => {
            globalThis.history.pushState(null, "", "/video/" + b);
            globalThis.history.pushState(null, "", "/video/" + c);
        },
        [b.bvid, c.bvid]
    );
    await loadMedia(video, true);
    await waitFor(c, { status: "visited" });
    assert.equal((await read(a)).record.positionSec, 43);
    assert.equal((await read(b)).revision, 0);
    await search.evaluate((bvid) => {
        const link = globalThis.document.querySelector("a");
        link.href = "https://www.bilibili.com/video/" + bvid;
        globalThis.document.querySelector("picture").remove();
    }, c.bvid);
    await search.locator(".bilirefill-mark").waitFor({ state: "detached" });
    await search.evaluate(() => {
        const picture = globalThis.document.createElement("picture");
        picture.className = "bili-video-card__cover";
        globalThis.document.querySelector(".bili-video-card__image--wrap").append(picture);
    });
    await search.getByText("已访问", { exact: true }).waitFor({ state: "attached" });
    await play(video);
    await seekAndLeave(video, 54);
    await waitFor(c, { positionSec: 54 });
    await search.getByText("已观看 00:54 · 30%").waitFor({ state: "attached" });
    assert.equal(await search.locator(".bilirefill-mark").count(), 1);
    assert.deepEqual(errors, []);
});

test("扩展重载后旧播放页仅提示一次，并停止处理后续事件", async (t) => {
    const { context, video, waitFor, errors } = await fixtures(t);
    await loadMedia(video);
    await waitFor(key, { status: "visited" });
    await play(video);
    const worker = context.serviceWorkers()[0];
    const closed = worker.waitForEvent("close", { timeout: 6000 });
    await worker.evaluate(() => {
        setTimeout(() => globalThis.chrome.runtime.reload(), 10);
    });
    await closed;
    const warning = video.waitForEvent("console", { predicate: (message) => message.text().includes("扩展已重新加载") });
    await seekAndLeave(video, 45);
    await warning;
    await seekAndLeave(video, 72);
    await video.evaluate(() => globalThis.document.dispatchEvent(new globalThis.Event("visibilitychange")));
    assert.deepEqual(errors, ["[BiliRefill] 扩展已重新加载，请刷新页面"]);
});

async function navigationPage(t) {
    const browser = await chromium.launch({ channel });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.addInitScript(mockPlayer);
    await page.route("**/*", (route) => route.fulfill({ path: "tests/fixtures/video.html", contentType: "text/html" }));
    await page.goto("https://www.bilibili.com/video/" + key.bvid + "/?p=2");
    const bundle = await build({
        stdin: {
            contents: `import "./src/content/player-manifest";
                import {startNavigation} from "./src/content/navigation";
                import {HistoryClient} from "./src/content/history-client";
                import {Playback} from "./src/content/playback";
                Object.assign(window, {startNavigation,HistoryClient,Playback});`,
            resolveDir: process.cwd(),
        },
        bundle: true,
        write: false,
    });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    return page;
}

// 用真实导航和客户端代码控制媒体事件与后台回包的先后，不依赖站点网络时延。
async function playbackScenario(page, scenario) {
    return page.evaluate(
        async ({ scenario, key }) => {
            const { document, history, startNavigation, HistoryClient } = globalThis;
            delete globalThis.manifestOverride;
            history.replaceState(null, "", "/video/" + key.bvid + "/?p=2");
            const media = document.querySelector("video");
            const state = { currentTime: 0, currentSrc: "A", paused: false, seeking: false, duration: 200, readyState: 4 };
            for (const name of Object.keys(state)) {
                Object.defineProperty(media, name, { configurable: true, get: () => state[name] });
            }
            const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
            const fire = (type) => media.dispatchEvent(new globalThis.Event(type));
            const listeners = new Set();
            const reads = [];
            const saves = [];
            const delayed = Promise.withResolvers();
            const realNow = Date.now;
            let now = realNow();
            Date.now = () => now;
            let tick;
            globalThis.setInterval = (fn) => {
                tick = fn;
                return 1;
            };
            globalThis.clearInterval = () => {
                tick = null;
            };
            globalThis.chrome = {
                runtime: {
                    id: "test",
                    async sendMessage(msg) {
                        if (msg.type === "GET_PART") {
                            reads.push(msg.bvid);
                            if (scenario.startsWith("retry") && reads.length <= 2) {
                                throw Error("channel closed");
                            }
                            if (scenario === "delayed" && msg.bvid === key.bvid) {
                                await delayed.promise;
                            }
                            return { ok: true, data: { revision: 0, record: null } };
                        }
                        const revision = msg.expectedRevision + 1;
                        saves.push([msg.record.bvid, msg.record.positionSec, msg.record.durationSec]);
                        return { ok: true, data: { revision, record: { ...msg.record, revision } } };
                    },
                },
                storage: {
                    onChanged: { addListener: listeners.add.bind(listeners), removeListener: listeners.delete.bind(listeners) },
                },
            };
            const page = new globalThis.AbortController();
            startNavigation(new HistoryClient(), page.signal);
            await wait();
            state.currentTime = 83;
            now += 1000;
            tick();
            await wait();
            if (scenario.startsWith("retry")) {
                if (scenario === "retryTick") {
                    now += 60000;
                    tick();
                } else if (scenario === "retryPlaying") {
                    fire("playing");
                } else {
                    globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pagehide"));
                }
            } else if (scenario === "delete") {
                for (const [operation, revision] of [
                    ["delete", 2],
                    ["save", 3],
                ]) {
                    const newValue = { ...key, revision, operation, operationId: "op", eventId: "evt" };
                    for (const listener of listeners) {
                        listener({ "bilirefill:changed": { newValue } }, "local");
                    }
                }
            } else if (scenario === "leave") {
                Object.defineProperty(document, "hidden", { value: true, configurable: true });
                document.dispatchEvent(new globalThis.Event("visibilitychange"));
                state.currentTime = 83.002;
                globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pagehide"));
                delete document.hidden;
            } else {
                if (scenario === "reset" || scenario === "seeking") {
                    state.paused = true;
                    state.seeking = scenario === "seeking";
                    state.currentTime = state.seeking ? 123 : 0;
                    fire("pause");
                }
                Object.assign(state, { currentSrc: "", currentTime: 0, paused: true, seeking: false, readyState: 0 });
                fire("emptied");
                if (scenario !== "quality") {
                    globalThis.manifestOverride = { bvid: "BV1xx411c7mB", cid: 202, p: 2 };
                }
                state.duration = ["sameDuration", "samePosition", "quality"].includes(scenario) ? 200 : 300;
                Object.assign(state, { currentSrc: "B", readyState: 1 });
                fire("loadedmetadata");
                await wait();
                const continuous = scenario === "quality" || scenario === "samePosition";
                Object.assign(state, { paused: false, readyState: 4, currentTime: continuous ? 83.2 : 0.32 });
                fire("playing");
                await wait();
                if (scenario === "quality") {
                    state.currentTime = 94;
                } else {
                    if (scenario === "samePosition") {
                        state.currentTime = 84.2;
                        state.paused = true;
                        fire("pause");
                        state.paused = false;
                    } else if (scenario === "sameDuration") {
                        state.currentTime = 145;
                        now += 1000;
                        tick?.();
                        await wait();
                    }
                    history.pushState(null, "", "/video/BV1xx411c7mB/?p=2");
                    await wait();
                    delayed.resolve();
                    await wait();
                    state.currentTime = 42;
                }
                state.paused = true;
                fire("pause");
                globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pagehide"));
            }
            await wait();
            const subscribed = listeners.size;
            page.abort();
            Date.now = realNow;
            return { saves, reads, subscribed };
        },
        { scenario, key }
    );
}

test("归零或拖动中暂停保留缓存，playing 早于地址、首次读取晚于切换均隔离新旧进度", async (t) => {
    const page = await navigationPage(t);
    for (const name of ["reset", "seeking", "sourceFirst", "sameDuration", "samePosition", "delayed"]) {
        const { saves, subscribed } = await playbackScenario(page, name);
        const previous = saves.filter(([id]) => id === key.bvid);
        assert.deepEqual(previous.at(-1), [key.bvid, 83, 200], name);
        assert.equal(previous.length, name === "delayed" ? 1 : 2, name);
        assert.deepEqual(saves.at(-1), ["BV1xx411c7mB", 42, name.startsWith("same") ? 200 : 300], name);
        assert.equal(subscribed, 1);
    }
    const quality = await playbackScenario(page, "quality");
    assert.deepEqual(quality.reads, [key.bvid]);
    assert.deepEqual(
        quality.saves.map((row) => row[1]),
        [null, 83, 94]
    );
});

test("首次查询失败后按事件恢复，删除后退订，隐藏不写入且离页写入最新位置", async (t) => {
    const page = await navigationPage(t);
    for (const [name, expected] of [
        ["retryTick", [[key.bvid, 83, 200]]],
        [
            "retryPlaying",
            [
                [key.bvid, null, 200],
                [key.bvid, 83, 200],
            ],
        ],
        ["retryLeave", [[key.bvid, 83, 200]]],
    ]) {
        const { saves, reads } = await playbackScenario(page, name);
        assert.equal(reads.length, 3, name);
        assert.deepEqual(saves, expected, name);
    }
    const deleted = await playbackScenario(page, "delete");
    assert.equal(deleted.subscribed, 0);
    assert.equal(deleted.reads.length, 1);
    const closed = await playbackScenario(page, "leave");
    assert.deepEqual(
        closed.saves.map((row) => row[1]),
        [null, 83.002]
    );
});

// 控制实际播放时长和首次读库回包，保留导航、消息去重和订阅逻辑。
async function controlledPlayback(t, delayRead = false) {
    const page = await navigationPage(t);
    await page.evaluate(
        async ({ key, draft, delayRead }) => {
            const g = globalThis;
            const media = g.document.querySelector("video");
            const state = { currentTime: 0, currentSrc: "A", paused: true, duration: 200, readyState: 4 };
            for (const name of Object.keys(state)) {
                Object.defineProperty(media, name, { get: () => state[name] });
            }
            let now = 10000;
            Date.now = () => now;
            let tick;
            g.setInterval = (fn) => {
                tick = fn;
                return 1;
            };
            g.clearInterval = () => (tick = undefined);
            const first = Promise.withResolvers();
            const listeners = new Set();
            const writes = [];
            let record = null;
            let reads = 0;
            const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
            g.chrome = {
                runtime: {
                    id: "test",
                    async sendMessage(message) {
                        if (message.type === "GET_PART") {
                            const data = { record, revision: record?.revision ?? 0 };
                            if (++reads === 1 && delayRead) {
                                await first.promise;
                            }
                            return { ok: true, data };
                        }
                        const revision = message.expectedRevision + 1;
                        record = { ...message.record, revision };
                        writes.push([record.positionSec, record.updatedAt, revision]);
                        return { ok: true, data: { record, revision } };
                    },
                },
                storage: {
                    onChanged: { addListener: listeners.add.bind(listeners), removeListener: listeners.delete.bind(listeners) },
                },
            };
            const fire = (type) => media.dispatchEvent(new g.Event(type));
            g.playback = {
                state,
                writes,
                wait,
                fire,
                advance(ms) {
                    now += ms;
                    if (!state.paused) {
                        state.currentTime += ms / 1000;
                    }
                },
                sample: () => tick(),
                play() {
                    state.paused = false;
                    fire("playing");
                },
                pause() {
                    state.paused = true;
                    fire("pause");
                },
                leave: () => g.dispatchEvent(new g.PageTransitionEvent("pagehide")),
                async resolveRead(updatedAt) {
                    if (updatedAt) {
                        record = { ...draft, positionSec: 150, updatedAt, revision: 1 };
                        const newValue = { ...key, revision: 1, operation: "save", operationId: "other", eventId: "event" };
                        for (const listener of listeners) {
                            listener({ "bilirefill:changed": { newValue } }, "local");
                        }
                    }
                    first.resolve();
                    await wait();
                    return reads;
                },
            };
            g.startNavigation(new g.HistoryClient(), new g.AbortController().signal);
            await wait();
        },
        { key, draft, delayRead }
    );
    return page;
}

test("暂停仅缓存有效位置，先换源仍保存暂停时刻，首次采样前也不丢失", async (t) => {
    for (const sampled of [true, false]) {
        const page = await controlledPlayback(t);
        const result = await page.evaluate(async (sampled) => {
            const p = globalThis.playback;
            p.play();
            if (sampled) {
                p.advance(2000);
                p.sample();
            }
            p.advance(350);
            p.state.currentTime = 83;
            p.pause();
            p.advance(90000);
            const before = p.writes.slice();
            Object.assign(p.state, { currentSrc: "", currentTime: 0, readyState: 0 });
            p.fire("emptied");
            await p.wait();
            return { before, after: p.writes };
        }, sampled);
        assert.deepEqual(result.before, [[null, 10000, 1]]);
        assert.deepEqual(result.after, [...result.before, [83, sampled ? 12350 : 10350, 2]]);
    }
});

test("暂停后首次读库补读其他窗口进度，离页只提交更新的本机位置", async (t) => {
    for (const remoteTime of [13000, 11500, 11000, null]) {
        const page = await controlledPlayback(t, true);
        const result = await page.evaluate(async (remoteTime) => {
            const p = globalThis.playback;
            p.play();
            p.advance(1000);
            p.sample();
            p.advance(500);
            p.state.currentTime = 83;
            p.pause();
            p.advance(5000);
            const reads = await p.resolveRead(remoteTime);
            const before = p.writes.slice();
            p.leave();
            await p.wait();
            return { reads, before, after: p.writes };
        }, remoteTime);
        assert.equal(result.reads, remoteTime === null ? 1 : 2);
        // 首读为空时先写访问记录，时间不能晚于待提交的暂停快照。
        assert.deepEqual(result.before, remoteTime === null ? [[null, 11500, 1]] : []);
        assert.deepEqual(result.after, remoteTime >= 11500 ? [] : [...result.before, [83, 11500, 2]]);
    }
});

test("跨暂停累计播放满 60 秒才保存，起播、暂停、隐藏和暂停时长都不触发写入", async (t) => {
    const page = await controlledPlayback(t);
    const result = await page.evaluate(async () => {
        const p = globalThis.playback;
        p.play();
        p.advance(44000);
        p.sample();
        p.advance(500);
        p.pause();
        p.advance(90000);
        p.pause();
        p.play();
        Object.defineProperty(globalThis.document, "hidden", { value: true });
        globalThis.document.dispatchEvent(new globalThis.Event("visibilitychange"));
        p.advance(15000);
        p.sample();
        await p.wait();
        const before = p.writes.slice();
        p.advance(500);
        p.sample();
        await p.wait();
        p.pause();
        p.advance(60000);
        p.play();
        p.advance(59000);
        p.sample();
        await p.wait();
        const next = p.writes.slice();
        p.advance(1000);
        p.sample();
        await p.wait();
        return { before, next, after: p.writes };
    });
    assert.deepEqual(result.before, [[null, 10000, 1]]);
    assert.deepEqual(result.next, [...result.before, [60, 160000, 2]]);
    assert.deepEqual(result.after, [...result.next, [120, 280000, 3]]);
});

test("缓存只在实时位置失效时补写，保留采样时间并丢弃其他窗口已覆盖的进度", async (t) => {
    const page = await navigationPage(t);
    const result = await page.evaluate(async (record) => {
        const { document, startNavigation } = globalThis;
        const media = document.querySelector("video");
        const state = { currentTime: 0, currentSrc: "A", paused: false, seeking: false, duration: 180, readyState: 4 };
        for (const key of Object.keys(state)) {
            Object.defineProperty(media, key, { get: () => state[key] });
        }
        const stop = new globalThis.AbortController();
        const saved = [];
        let receive;
        let now = 2000;
        let tick;
        Date.now = () => now;
        globalThis.setInterval = (fn) => {
            tick = fn;
            return 1;
        };
        globalThis.clearInterval = () => {
            tick = null;
        };
        startNavigation(
            {
                checkContext: () => true,
                observePart(_info, callback) {
                    receive = callback;
                    receive({ ok: true, data: { revision: 1, record: { ...record, revision: 1 } } });
                    return Object.assign(() => {}, { retry() {} });
                },
                async savePart(row, revision) {
                    saved.push([row.positionSec, row.updatedAt]);
                    return { ok: true, data: { revision: revision + 1 } };
                },
            },
            stop.signal
        );
        const fire = (type) => media.dispatchEvent(new globalThis.Event(type));
        const sample = async (position) => {
            state.currentTime = position;
            tick();
            await Promise.resolve();
            now += 1000;
        };
        await sample(12);
        await sample(13.25);
        state.seeking = true;
        await sample(70);
        state.seeking = false;
        await sample(0);
        state.paused = true;
        fire("pause");
        await Promise.resolve();
        const afterPause = saved.length;
        globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pagehide", { persisted: true }));
        await Promise.resolve();
        globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pageshow", { persisted: true }));
        await Promise.resolve();
        state.paused = false;
        fire("playing");
        await sample(25);
        receive({ ok: true, data: { revision: 3, record: { ...record, revision: 3, updatedAt: now } } });
        // 缓冲卡顿期间播放时间未推进，定时采样不得刷新旧位置的时间戳并覆盖其他窗口的新进度。
        await sample(25);
        fire("emptied");
        stop.abort();
        return { afterPause, saved };
    }, draft);
    assert.equal(result.afterPause, 0);
    assert.deepEqual(result.saved, [[13.25, 3000]]);
});

test("MAIN 读取清单期间同步换源并触发 playing，不为旧清单创建会话", async (t) => {
    const page = await navigationPage(t);
    const observed = await page.evaluate(() => {
        const { document, player, startNavigation } = globalThis;
        const media = document.querySelector("video");
        const stop = new globalThis.AbortController();
        let source = "A";
        Object.defineProperties(media, {
            currentSrc: { get: () => source },
            readyState: { value: 4 },
        });
        const manifest = player.getManifest();
        player.getManifest = () => {
            if (source === "A") {
                source = "B";
                media.dispatchEvent(new globalThis.Event("playing"));
                return manifest;
            }
            return null;
        };
        const cids = [];
        startNavigation(
            {
                checkContext: () => true,
                observePart(info) {
                    cids.push(info.cid);
                    return () => {};
                },
            },
            stop.signal
        );
        const before = cids.slice();
        player.getManifest = () => ({ ...manifest, cid: 999 });
        media.dispatchEvent(new globalThis.Event("playing"));
        stop.abort();
        return { before, cids };
    });
    assert.deepEqual(observed, { before: [], cids: [999] });
});

test("时长按绑定和变更事件更新，重复播放、导航、暂停和销毁均不遗留旧任务", async (t) => {
    const page = await navigationPage(t);
    const result = await page.evaluate(async (record) => {
        const { document, startNavigation } = globalThis;
        const media = document.querySelector("video");
        const state = { currentTime: 0, currentSrc: "A", paused: false, duration: Infinity, readyState: 4, ended: false };
        let reads = 0;
        let durationReads = 0;
        let rangeReads = 0;
        Object.defineProperty(media, "seekable", {
            get() {
                rangeReads++;
                return { length: 2, start: (i) => i * 50, end: (i) => i * 50 + 20 };
            },
        });
        for (const name of Object.keys(state)) {
            Object.defineProperty(media, name, {
                get() {
                    if (name === "currentTime") {
                        reads++;
                    } else if (name === "duration") {
                        durationReads++;
                    }
                    return state[name];
                },
            });
        }
        const events = [];
        const add = media.addEventListener.bind(media);
        media.addEventListener = (type, ...args) => {
            events.push(type);
            add(type, ...args);
        };
        const timers = new Map();
        const periods = [];
        let now = 10000;
        Date.now = () => now;
        globalThis.setInterval = (fn, ms) => {
            const id = periods.push(ms);
            timers.set(id, fn);
            return id;
        };
        globalThis.clearInterval = (id) => timers.delete(id);
        const query = document.querySelectorAll.bind(document);
        let checks = 0;
        document.querySelectorAll = (selector) => {
            if (selector.includes("video-wrap")) {
                checks++;
            }
            return query(selector);
        };
        const stop = new globalThis.AbortController();
        const saved = [];
        const durations = [];
        let binds = 0;
        const { prototype } = globalThis.Playback;
        const bind = prototype.bind;
        prototype.bind = function (video) {
            binds++;
            return bind.call(this, video);
        };
        let onDelete;
        startNavigation(
            {
                checkContext: () => true,
                observePart(info, receive, deleted) {
                    onDelete = deleted;
                    receive({ ok: true, data: { record: { ...record, ...info, revision: 1 }, revision: 1 } });
                    return Object.assign(() => {}, { retry() {} });
                },
                async savePart(row, revision) {
                    saved.push(row.positionSec);
                    durations.push(row.durationSec);
                    return { ok: true, data: { revision: revision + 1 } };
                },
            },
            stop.signal
        );
        const fire = (name) => media.dispatchEvent(new globalThis.Event(name));
        const listeners = events.slice().sort();
        // 续播位置 90 秒在两个区间之外。每次点击只获取一份新的 TimeRanges。
        const resume = document.querySelector(".bilirefill-resume");
        resume.click();
        resume.click();
        const durationCounts = [durationReads];
        const counts = [timers.size];
        checks = 0;
        fire("playing");
        fire("playing");
        reads = 0;
        state.currentTime = 27;
        const [oldTick] = timers.values();
        now += 1000;
        oldTick();
        const sampleReads = reads;
        const repeated = [checks, periods.length, saved.length];
        for (let i = 0; i < 3; i++) {
            globalThis.history.replaceState(null, "", "?p=2&from=" + i);
        }
        await Promise.resolve();
        const navigationChecks = checks;
        const stableBinds = binds;
        const stableReads = globalThis.manifestReads;
        state.currentTime = 28;
        state.paused = true;
        fire("pause");
        counts.push(timers.size);
        state.currentTime = 36;
        fire("seeked");
        const pausedWrites = saved.slice();
        durationCounts.push(durationReads);
        state.duration = 190;
        fire("durationchange");
        state.paused = false;
        fire("playing");
        counts.push(timers.size);
        oldTick();
        state.currentTime = 95;
        now += 60000;
        for (const tick of [...timers.values()]) {
            tick();
        }
        state.duration = 180;
        fire("durationchange");
        state.paused = state.ended = true;
        state.currentTime = 0;
        fire("pause");
        fire("ended");
        durationCounts.push(durationReads);
        counts.push(timers.size);
        state.paused = state.ended = false;
        state.currentTime = 0;
        fire("playing");
        state.currentTime = 8.25;
        now += 1000;
        for (const tick of [...timers.values()]) {
            tick();
        }
        state.currentTime = 0;
        fire("emptied");
        fire("durationchange");
        durationCounts.push(durationReads);
        counts.push(timers.size);
        state.currentSrc = "B";
        state.currentTime = 8.25;
        fire("loadedmetadata");
        fire("playing");
        const reboundReads = globalThis.manifestReads;
        durationCounts.push(durationReads);
        counts.push(timers.size);
        state.currentTime = 12;
        Object.defineProperty(document, "hidden", { value: true, configurable: true });
        document.dispatchEvent(new globalThis.Event("visibilitychange"));
        counts.push(timers.size);
        state.currentTime = 17;
        globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pagehide", { persisted: true }));
        counts.push(timers.size);
        globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pageshow", { persisted: true }));
        await Promise.resolve();
        counts.push(timers.size);
        onDelete(99);
        fire("playing");
        fire("durationchange");
        durationCounts.push(durationReads);
        counts.push(timers.size);
        stop.abort();
        return {
            listeners,
            counts,
            sampleReads,
            repeated,
            periods,
            navigationChecks,
            stableBinds,
            stableReads,
            reboundReads,
            pausedWrites,
            saved,
            durations,
            durationCounts,
            rangeReads,
        };
    }, draft);
    assert.deepEqual(result.listeners, ["durationchange", "emptied", "ended", "loadedmetadata", "pause", "playing"]);
    assert.deepEqual(result.durationCounts, [1, 1, 3, 3, 4, 5]);
    assert.equal(result.rangeReads, 2);
    assert.deepEqual(result.durations, [190, 180, 180, 180]);
    assert.deepEqual(result.counts, [1, 0, 1, 0, 0, 1, 1, 0, 1, 0]);
    assert.deepEqual(result.repeated, [0, 1, 0]);
    assert.equal(result.sampleReads, 1);
    assert.equal(result.navigationChecks, 1);
    assert.equal(result.stableBinds, 1);
    assert.equal(result.stableReads, 1);
    assert.equal(result.reboundReads, 2);
    assert.deepEqual(result.periods, [1000, 1000, 1000, 1000, 1000]);
    assert.deepEqual(result.pausedWrites, []);
    assert.deepEqual(result.saved, [95, 180, 8.25, 17]);
});

test("连续播放每 60 秒合并保存，离页时补写，重访暂停不重复记录", async (t) => {
    const { video, read, waitFor, errors } = await fixtures(t);
    await loadMedia(video);
    await waitFor(key, { status: "visited" });
    const start = await read();
    await video.locator("video").evaluate((media) => media.play());
    await video.waitForFunction(() => globalThis.document.querySelector("video").currentTime > 58, null, { timeout: 70000 });
    assert.deepEqual(await read(), start);
    await waitFor(key, { revision: start.revision + 1 });
    const checkpoint = await read();
    assert.equal(checkpoint.record.status, "watched");
    assert.ok(checkpoint.record.positionSec > 59.7);
    await video.waitForFunction(
        (last) => globalThis.document.querySelector("video").currentTime > last + 1,
        checkpoint.record.positionSec
    );

    await video.reload();
    await waitFor(key, { revision: checkpoint.revision + 1 });
    const hidden = await read();
    assert.ok(hidden.record.positionSec > checkpoint.record.positionSec);
    assert.ok(hidden.record.updatedAt - checkpoint.record.updatedAt < 4000, "离页后应立即补写，不能等到下一次 60 秒检查点");
    await loadMedia(video);
    await video.locator(".bilirefill-resume").waitFor();
    assert.deepEqual(await read(), hidden);
    await play(video);
    await seekAndLeave(video, 61);
    await waitFor(key, { positionSec: 61 });
    const paused = await read();
    await video.evaluate(() => {
        globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pagehide", { persisted: true }));
        globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pageshow", { persisted: true }));
    });
    assert.deepEqual(await read(), paused);
    assert.deepEqual(errors, []);
});

test("播放中直接关闭标签页，不等检查点就保存最后的进度", async (t) => {
    const { video, read, waitFor, errors } = await fixtures(t);
    await loadMedia(video);
    await waitFor(key, { status: "visited" });
    const start = await read();
    await video.locator("video").evaluate((media) => media.play());
    await video.waitForFunction(() => globalThis.document.querySelector("video").currentTime > 1.5);
    assert.deepEqual(await read(), start);
    await video.close({ runBeforeUnload: true });
    await waitFor(key, { revision: start.revision + 1 });
    assert.ok((await read()).record.positionSec >= 1.5);
    assert.deepEqual(errors, []);
});

async function lists(t) {
    const { context, a, url } = await setup(t);
    await context.setOffline(true);
    await context.route(/^https?:/, (route) => route.fulfill({ path: "tests/fixtures/cards.html", contentType: "text/html" }));
    const save = async (row, revision = 0) => {
        const reply = await a.evaluate(([row, revision]) => globalThis.client.savePart(row, revision), [row, revision]);
        assert.ok(reply.ok, reply.error?.message);
    };
    await save(draft);
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    await page.goto("https://www.bilibili.com/?from=test");
    await page.waitForFunction(() => globalThis.document.querySelectorAll(".bilirefill-mark").length === 10);
    return { page, a, url, save };
}

test("自定义顶栏独立挂载，动态、稍后再看、收藏和历史浮层按封面显示本地记录", async (t) => {
    const { page, save } = await lists(t);
    const video = "/video/" + key.bvid;
    await page.evaluate((video) => {
        globalThis.document.body.insertAdjacentHTML(
            "beforeend",
            `<div class="custom-navbar" role="navigation">
                <div data-name="feeds"><a class="video-card" href="${video}/"><div class="cover-container"><img></div></a></div>
                <div data-name="watchlater"></div>
                <div data-name="favorites"></div>
                <div data-name="history"></div>
            </div>
            <aside><a href="${video}"><img></a></aside>`
        );
    }, video);
    const nav = page.locator(".custom-navbar");
    await nav.locator(".cover-container > .bilirefill-mark").waitFor({ state: "attached" });
    await nav.locator('[data-name="watchlater"]').evaluate((el, bvid) => {
        el.innerHTML = `<a href="/list/watchlater?bvid=${bvid}"><img></a><a href="/list/watchlater?bvid=${bvid}">标题</a>`;
    }, key.bvid);
    await nav.locator('[data-name="favorites"]').evaluate((el, video) => {
        el.innerHTML = `<a href="${video}/"></a><a href="${video}/">标题</a>`;
    }, video);
    await nav
        .locator('[data-name="favorites"] a')
        .first()
        .evaluate((el) => el.append(globalThis.document.createElement("img")));
    await nav.locator('[data-name="history"]').evaluate((el, video) => {
        el.innerHTML = `<div class="custom-navbar-history-list">
            <a class="history-cover-container" style="width:80px;height:55px" href="${video}?p=2&t=0">
                <img class="cover" style="width:100%;height:100%"><div class="progress"></div>
            </a>
        </div>`;
    }, video);
    await nav.locator(".bilirefill-mark").nth(3).waitFor({ state: "attached" });
    assert.equal(await nav.locator(".bilirefill-mark").count(), 4);
    assert.equal(await page.locator("aside .bilirefill-mark").count(), 0);
    const history = nav.locator(".history-cover-container");
    const compact = (badge) => badge.evaluate((el) => globalThis.getComputedStyle(el, "::after").content);
    assert.equal(await compact(history.locator(".bilirefill-badge")), '"50%"');
    await save({ ...draft, p: 21, positionSec: 180 });
    await history.getByText("P2 50% · 共 2 条").waitFor();
    await history.evaluate((el) => (el.search = "?p=21"));
    const badge = history.getByText("P21 100% · 共 2 条");
    await badge.waitFor();
    assert.equal(await compact(badge), '"100%"');
    assert.ok(await badge.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await nav.evaluate((el) => {
        const doc = globalThis.document;
        doc.querySelector("aside").append(el);
        doc.querySelector("#app .video-awesome-img").search = "?p=10";
    });
    await nav.locator(".bilirefill-mark").first().waitFor({ state: "detached" });
    await page.locator("#app .video-awesome-img .bilirefill-mark").waitFor({ state: "detached" });
    await nav.evaluate((el) => globalThis.document.body.append(el));
    await badge.waitFor();
    // 旧版布局只有顶栏，没有站点根容器，正文仍需由 body 兜底。
    await page.locator("#app").evaluate((el) => el.remove());
    await page.locator("aside .bilirefill-mark").waitFor({ state: "attached" });
    assert.equal(await nav.locator(".bilirefill-mark").count(), 4);
    const single = "BV1xx411c7mA";
    await save({ ...draft, bvid: single, p: 1 });
    await history.evaluate((el, id) => (el.href = "/video/" + id + "?p=1&t=0"), single);
    const first = history.getByText("已观看 01:30 · 50%", { exact: true });
    await first.waitFor();
    assert.equal(await compact(first), '"50%"');
});

test("自定义顶栏收起的角标保留原生控件，历史滚动时不盖住吸顶日期", async (t) => {
    const { page, save } = await lists(t);
    await save({ ...draft, p: 3 });
    await page.addStyleTag({
        content: `
        .custom-navbar { position: fixed; inset: 0 auto auto 0; z-index: 100; }
        .custom-navbar a { position: relative; width: 130px; height: 85px; }
        .custom-navbar img { width: 100%; height: 100%; }
        .custom-navbar .cover-container { width: 172px; height: 109px; }
        .custom-navbar .floating { position: absolute; top: 6px; left: 6px; height: 20px; width: 20px; }
        .custom-navbar .favorite-time, .custom-navbar .duration { width: auto; padding: 0 6px; font: 11px/20px system-ui; }
        .custom-navbar .duration { top: auto; bottom: 6px; }
        .custom-navbar .publish-time-summary { left: auto; right: 6px; width: 49px; }
        .custom-navbar-history-list { height: 90px; overflow: auto; }
        .time-group-name { position: sticky; top: 0; z-index: 1; height: 30px; }
        .custom-navbar .history-cover-container { width: 80px; height: 55px; margin-bottom: 100px; }`,
    });
    await page.evaluate((id) => {
        const cover = (name, control) =>
            `<a class="${name}" href="/video/${id}"><img><div class="floating ${control}"></div></a>`;
        globalThis.document.body.insertAdjacentHTML(
            "beforeend",
            `<div class="custom-navbar">
                ${cover("cover-container", "publish-time-summary")}
                <a class="favorites-cover-container" href="/video/${id}">
                    <img><div class="floating duration">01:34</div><div class="floating favorite-time">2026-12-18</div>
                </a>
                ${cover("watchlater-cover-container", "remove")}
                <div class="custom-navbar-history-list">
                    <div class="time-group-name">今天</div>
                    <a class="history-cover-container" href="/video/${id}?p=2"><img></a>
                </div>
            </div>`
        );
    }, key.bvid);
    const nav = page.locator(".custom-navbar");
    await nav.locator(".bilirefill-badge").nth(3).waitFor();
    for (const control of await nav.locator(".publish-time-summary, .remove").all()) {
        const cover = control.locator("..");
        await cover.hover();
        const box = await cover.boundingBox();
        const badge = cover.locator(".bilirefill-badge");
        assert.equal(await badge.getAttribute("data-compact"), "多 P · 2");
        assert.ok(await badge.evaluate((el) => el.scrollWidth <= el.clientWidth));
        const left = await badge.boundingBox();
        const right = await control.boundingBox();
        assert.ok(Math.abs(left.y + left.height / 2 - right.y - right.height / 2) < 1);
        assert.ok(left.x + left.width < right.x);
        assert.ok(Math.abs(box.x + box.width - right.x - right.width - 6) < 1);
        await control.hover();
    }
    const favorite = nav.locator(".favorites-cover-container");
    await favorite.hover();
    const badgeStyle = (badge) =>
        badge.evaluate((el) => {
            const style = globalThis.getComputedStyle(el);
            return [
                style.padding,
                globalThis.getComputedStyle(el, "::before").display,
                globalThis.getComputedStyle(el, "::after").fontSize,
            ];
        });
    assert.deepEqual(
        await badgeStyle(favorite.locator(".bilirefill-badge")),
        await badgeStyle(nav.locator(".watchlater-cover-container .bilirefill-badge"))
    );
    const date = favorite.locator(".favorite-time");
    const duration = favorite.locator(".duration");
    const box = await favorite.boundingBox();
    const short = await duration.boundingBox();
    const first = await date.boundingBox();
    assert.equal(first.y, short.y);
    assert.ok(first.x > short.x + short.width);
    assert.ok(Math.abs(box.x + box.width - first.x - first.width - 6) < 1);
    assert.deepEqual(
        await date.evaluate((el) => {
            const style = globalThis.getComputedStyle(el);
            return [style.fontSize, style.paddingLeft];
        }),
        ["11px", "6px"]
    );
    await duration.evaluate((el) => (el.textContent = "9:46:40 / 5P"));
    const second = await date.boundingBox();
    assert.equal(second.x, first.x);
    assert.equal(second.y, short.y);
    await favorite.locator(".bilirefill-badge").hover();
    assert.ok(await date.isVisible());
    const history = nav.locator(".custom-navbar-history-list");
    await history.evaluate((el) => (el.scrollTop = 22));
    await history.locator(".time-group-name").hover({ position: { x: 10, y: 15 }, timeout: 1500 });
});

test("自定义顶栏隐藏的收藏角标和进度条不能抢走动态右栏的悬停", async (t) => {
    const { page, save } = await lists(t);
    await page.evaluate((id) => {
        const doc = globalThis.document;
        const menu = (name) => `
            <div class="custom-navbar-item" data-name="${name}">
                <button>${name}</button>
                <div class="popup" style="position:absolute;top:60px;left:40px;transform:translateY(0)">
                    <a href="/video/${id}"><img></a>
                </div>
            </div>`;
        doc.body.insertAdjacentHTML(
            "beforeend",
            `<div class="custom-navbar" style="position:fixed;inset:0 auto auto 0;z-index:1000">
                ${menu("feeds")}${menu("favorites")}
            </div>`
        );
        const [feeds, favorites] = doc.querySelectorAll(".custom-navbar-item");
        for (const item of [feeds, favorites]) {
            item.addEventListener("mouseenter", () => {
                for (const other of [feeds, favorites]) {
                    const popup = other.querySelector(".popup");
                    popup.style.opacity = other === item ? "1" : "0";
                    popup.style.pointerEvents = other === item ? "auto" : "none";
                }
            });
        }
    }, key.bvid);
    const nav = page.locator(".custom-navbar");
    await nav.locator(".bilirefill-mark").nth(1).waitFor();
    await nav.getByText("favorites").hover();
    await nav.getByText("feeds").hover();
    const feed = nav.locator('[data-name="feeds"]');
    for (const selector of [".bilirefill-badge", ".bilirefill-progress", "img"]) {
        const box = await feed.locator(selector).boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        assert.equal(await feed.locator(selector).evaluate((el) => el.matches(":hover")), true, selector);
    }
    await save({ ...draft, p: 3 });
    await feed.getByText("多 P · 2 条").hover();
    await feed.evaluate((el) => el.addEventListener("mouseleave", () => (el.dataset.left = "true")));
    await page.locator(".bilirefill-details").hover();
    assert.equal(await feed.getAttribute("data-left"), null);
    await nav.getByText("favorites").hover();
    await nav.locator('[data-name="favorites"] .bilirefill-badge').hover();
});

test("预览时角标和进度条保留悬停，点击按原有 DOM 冒泡且不转发", async (t) => {
    const { page } = await lists(t);
    await page.evaluate(() => {
        globalThis.cardEvents = [];
        for (const type of ["mousedown", "click", "auxclick"]) {
            globalThis.document.addEventListener(type, (event) => {
                globalThis.cardEvents.push([type, event.target.className, event.defaultPrevented]);
                // 仅在测试页记录冒泡结果后取消导航，方便继续检查其他卡片。
                if (type !== "mousedown") {
                    event.preventDefault();
                }
            });
        }
    });
    const date = await page.evaluate((t) => new Date(t).toLocaleString("zh-CN", { hour12: false }), draft.updatedAt);
    for (const selector of ["div.bili-video-card__cover", ".bili-video-card__image--wrap"]) {
        const card = page.locator(selector);
        const button = card.getByRole("button", { name: "稍后播放" });
        const mark = card.locator(":scope > .bilirefill-mark");
        const preview = card.locator(".v-inline-player, .bili-card-inline-player");
        assert.equal(await mark.count(), 1);
        assert.ok(await button.evaluate((el) => el.parentElement.querySelector(":scope > .bilirefill-mark") !== null));
        await card.hover();
        await preview.waitFor();
        assert.ok(await preview.evaluate((el) => el.matches(":hover")));
        for (const part of [".bilirefill-badge", ".bilirefill-progress"]) {
            const target = mark.locator(part);
            await target.hover();
            assert.ok(await preview.isVisible());
            assert.ok(await target.evaluate((el) => el.matches(":hover")));
            assert.ok(await mark.evaluate((el) => el.matches(":hover")));
            assert.equal(await target.getAttribute("title"), null);
            assert.equal(await page.getByRole("tooltip").textContent(), date);
            await target.click();
            await page.getByRole("tooltip").waitFor({ state: "detached" });
            await target.dispatchEvent("auxclick", { button: 1 });
            assert.deepEqual(
                await page.evaluate(() => globalThis.cardEvents.splice(0)),
                ["mousedown", "click", "auxclick"].map((type) => [type, part.slice(1), false])
            );
        }
        await button.click({ trial: true });
    }
});

test("失效链接的克隆清除内外角标和定位样式，移动原卡片保留角标，链接复用后重新识别", async (t) => {
    const { page } = await lists(t);
    const result = await page.locator("#app").evaluate(async (root) => {
        const original = root.querySelector(".history-record a");
        const mark = original.querySelector(".bilirefill-mark");
        const inner = original.cloneNode(true);
        inner.id = "reused";
        inner.href = "/article";
        const outer = root.querySelector("div.bili-video-card__cover").cloneNode(true);
        outer.querySelector("a").removeAttribute("href");
        outer.classList.add("bilirefill-cover", "bilirefill-inline");
        root.append(inner, outer, original);
        original.append(mark.cloneNode(true));
        await Promise.resolve();
        const stale = ".bilirefill-mark, .bilirefill-cover, .bilirefill-inline";
        return {
            stale: [inner, outer].some((node) => node.matches(stale) || node.querySelector(stale)),
            retained: original.querySelector(".bilirefill-mark") === mark && original.classList.contains("bilirefill-cover"),
            count: original.querySelectorAll(".bilirefill-mark").length,
        };
    });
    assert.deepEqual(result, { stale: false, retained: true, count: 1 });
    const link = page.locator("#reused");
    const mark = link.locator(".bilirefill-mark");
    await link.evaluate((el, id) => (el.href = "/video/" + id), key.bvid);
    await mark.waitFor();
    await link.evaluate((el) => el.removeAttribute("href"));
    await mark.waitFor({ state: "detached" });
});

test("链接外的标记随卡片克隆、链接复用和多 P 悬停更新", async (t) => {
    const { page, save } = await lists(t);
    const card = page.locator("div.bili-video-card__cover");
    const mark = card.locator(":scope > .bilirefill-mark");
    await card.evaluate((el) => {
        const copy = el.cloneNode(true);
        copy.querySelector("a").search = "?p=1";
        el.replaceWith(copy);
    });
    await mark.waitFor({ state: "detached" });
    await card.locator("a").evaluate((link) => (link.search = ""));
    await mark.waitFor();
    await mark.evaluate((el) => el.remove());
    await mark.waitFor();
    await save({ ...draft, p: 3 });
    await mark.getByText("多 P · 2 条").hover();
    await page.locator(".bilirefill-details").waitFor();
    await card.locator("a").evaluate((link) => link.remove());
    await mark.waitFor({ state: "detached" });
    await page.locator(".bilirefill-details").waitFor({ state: "detached" });
});

test("窄屏悬停提示避让视口边缘，保留站点原有标题，快速移出取消显示", async (t) => {
    const { page } = await lists(t);
    await page.setViewportSize({ width: 320, height: 360 });
    const link = page.locator(".bili-video-card__image--link");
    await link.evaluate((el) => {
        el.title = "站点视频标题";
        el.style.cssText = "position:fixed; bottom:0; right:0; z-index:10";
        el.querySelector(".bilirefill-mark").remove();
    });
    const bar = link.locator(".bilirefill-progress");
    const tip = page.getByRole("tooltip");
    await bar.hover({ position: { x: 196, y: 1 } });
    await page.mouse.move(0, 0);
    await delay(300);
    assert.equal(await tip.count(), 0);
    await bar.hover();
    assert.equal(await tip.getAttribute("data-side"), "above");
    const box = await tip.boundingBox();
    assert.ok(box.x >= 8 && box.x + box.width <= 312 && box.y >= 8);
    assert.equal(await link.getAttribute("title"), "站点视频标题");
    assert.equal(await bar.evaluate((el) => el.closest("[title]").title), "");
    await page.mouse.move(0, 0);
    await tip.waitFor({ state: "detached" });
});

test("首页静置后整组换一批，滚动加载与回收长列表", async (t) => {
    const { page } = await lists(t);
    assert.equal(await page.locator(".unidentified .bilirefill-mark").count(), 0);
    if (process.env.BILIREFILL_LONG_TEST) {
        await delay(181000);
    }
    const session = await page.context().newCDPSession(page);
    async function measure() {
        await session.send("HeapProfiler.collectGarbage");
        const { nodes } = await session.send("Memory.getDOMCounters");
        const { usedSize } = await session.send("Runtime.getHeapUsage");
        return { nodes, heapKiB: Math.round(usedSize / 1024) };
    }
    const before = await measure();
    for (let i = 0; i < 3; i++) {
        const start = performance.now();
        await page.evaluate(() => {
            const doc = globalThis.document;
            const root = doc.createElement("div");
            root.id = "app";
            const template = doc.querySelector(".bili-video-card__wrap");
            for (let n = 0; n < 500; n++) {
                root.append(template.cloneNode(true));
            }
            doc.getElementById("app").replaceWith(root);
        });
        await page.waitForFunction(() => globalThis.document.querySelectorAll(".bilirefill-mark").length === 500);
        const elapsed = Math.round(performance.now() - start);
        if (!i) {
            t.diagnostic(JSON.stringify({ before, elapsedMs: elapsed, full: await measure() }));
        }
        await page.evaluate(() => {
            globalThis.scrollTo(0, globalThis.document.body.scrollHeight);
            const root = globalThis.document.getElementById("app");
            const item = root.firstElementChild.cloneNode(true);
            item.querySelector("a").search = "?p=1";
            root.append(item);
        });
        await page.locator("#app > :last-child .bilirefill-mark").waitFor({ state: "detached" });
        await page.evaluate(() => {
            const root = globalThis.document.getElementById("app");
            root.replaceChildren(root.lastElementChild);
            root.querySelector("a").search = "?p=2";
        });
        await page.getByText("P2 · 已观看 01:30 · 50%").waitFor();
    }
    const after = await measure();
    t.diagnostic(JSON.stringify({ after }));
    assert.ok(after.nodes < before.nodes + 500, "移除的 500 张卡片仍在内存中");
    await session.detach();
});

function progressCards(bvid) {
    const link = `href="https://www.bilibili.com/video/${bvid}/"`;
    return `
        <div class="bili-video-card__cover">
            <a class="bili-cover-card" ${link}>
                <div class="bili-cover-card__thumbnail"><img></div>
                <div class="native bili-cover-card__progress" style="display:block"></div>
            </a>
        </div>
        <a class="bili-cover-card" ${link}>
            <div class="bili-cover-card__thumbnail"><img></div>
            <div class="native bili-cover-card__progress"></div>
        </a>
        <a ${link}><div class="bili-video-card__image--wrap">
            <picture class="bili-video-card__cover"><img></picture><div class="native bili-video-card__progress"></div>
        </div></a>
        <a class="header-fav-card" ${link}><div class="header-fav-card__image">
            <picture><img></picture><div class="native header-fav-card__progress"></div>
        </div></a>
        <a class="header-history-video" ${link}><div class="header-history-video__image">
            <picture><img></picture><div class="header-history-video__duration">01:30</div>
            <div class="native header-history-video__progress"></div>
        </div></a>
        <a class="continuous-history-card-bottom-left" ${link}>
            <div class="history-cover"><picture><img></picture></div><div class="native duration"><div class="progress"></div></div>
        </a>
        <div class="tab-archive-card"><div class="pic-box">
            <div class="pic"><div class="framepreview-box"><a class="video-awesome-img" ${link}><img></a></div></div>
            <div class="native progress"></div>
        </div></div>
        <div class="history-list"><div class="cover-contain">
            <a class="preview" ${link}><picture><img></picture></a><div class="native progress-c"><div class="progress"></div></div>
        </div><span class="pro-txt progress">看到 01:30</span></div>`;
}

test("封面进度条按卡片替换，保留跨设备进度、预览、播放器和历史进度文字", async (t) => {
    const { page, url, a } = await lists(t);
    await page.route("https://space.bilibili.com/2", (route) =>
        route.fulfill({
            contentType: "text/html",
            body: `<style>a, img, picture { display:block; width:200px; height:110px } .native {height:3px}</style>
                <div id="app">
                    <section id="local">${progressCards(key.bvid)}</section>
                    <section id="remote">${progressCards("BV1xx411c7mC")}</section>
                    <div class="v-inline-player with-progress-bar"><div class="bpx-docker">预览</div></div>
                    <div class="bpx-player-progress">播放进度</div>
                </div>`,
        })
    );
    await page.goto("https://space.bilibili.com/2");
    const local = page.locator("#local .bilirefill-progress");
    const native = page.locator("#local .native:visible");
    await local.nth(7).waitFor();
    assert.equal(await native.count(), 0);
    assert.equal(await page.locator("#remote .native:visible").count(), 8);
    assert.equal(await page.locator(".bpx-docker:visible, .bpx-player-progress:visible").count(), 2);
    assert.equal(await page.locator("#local :is(.pro-txt.progress, .header-history-video__duration):visible").count(), 2);

    const popup = await page.context().newPage();
    await popup.goto(new URL("popup.html", url).href);
    const toggle = popup.getByRole("checkbox", { name: "显示封面进度条" });
    await popup.locator("#progress:enabled:checked").waitFor();
    const hint = await popup.locator("#hint").textContent();
    assert.match(hint, /优先显示扩展风格进度条/);
    await toggle.uncheck();
    await native.nth(7).waitFor();
    assert.equal(await page.locator(".bilirefill-progress:visible").count(), 0);
    await popup.reload();
    await popup.getByText(/完全使用原生进度条/).waitFor();
    await toggle.check();
    await local.first().waitFor();
    assert.equal(await native.count(), 0);
    assert.equal(await popup.locator("#hint").textContent(), hint);

    await a.evaluate((k) => globalThis.client.deletePart(k, 1), key);
    await local.first().waitFor({ state: "detached" });
    assert.equal(await native.count(), 8);
});

test("仅访问、零进度、时长未知和历史链接缺失目标分 P 时回退原生进度条", async (t) => {
    const { page, save } = await lists(t);
    await save({ ...draft, p: 1, status: "visited", positionSec: null });
    await save({ ...draft, p: 3, positionSec: 0 });
    await save({ ...draft, p: 4, durationSec: null });
    await page.goto("https://www.bilibili.com/history");
    const cover = page.locator("div.bili-video-card__cover");
    const link = cover.locator("a.bili-cover-card");
    await link.evaluate((el) =>
        el.insertAdjacentHTML("beforeend", '<div class="bili-cover-card__progress" style="height:3px"></div>')
    );
    const native = cover.locator(".bili-cover-card__progress");
    for (const p of [1, 3, 4, 5]) {
        await link.evaluate((el) => (el.search = "?p=2"));
        await cover.locator(".bilirefill-progress").waitFor();
        assert.ok(await native.isHidden());
        await link.evaluate((el, p) => (el.search = "?p=" + p), p);
        await cover.locator(".bilirefill-progress").waitFor({ state: "detached" });
        await cover.locator(".bilirefill-badge").waitFor();
        assert.ok(await native.isVisible(), "P" + p);
    }
});

test("读取封面设置失败时按默认开关显示扩展条，同一卡片不重叠", async (t) => {
    const { page, a } = await lists(t);
    await a.evaluate(() => globalThis.chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }));
    const warning = page.waitForEvent("console", (message) => message.text().includes("无法读取封面设置"));
    await page.reload();
    await warning;
    const cover = page.locator("div.bili-video-card__cover");
    await cover.locator(".bilirefill-progress").waitFor();
    await cover
        .locator("a.bili-cover-card")
        .evaluate((el) => el.insertAdjacentHTML("beforeend", '<div class="bili-cover-card__progress" style="height:3px"></div>'));
    assert.equal(
        await cover.locator(".bili-cover-card__progress").evaluate((el) => globalThis.getComputedStyle(el).display),
        "none"
    );
    await a.evaluate(async () => {
        const storage = globalThis.chrome.storage.local;
        await storage.setAccessLevel({ accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS" });
        await storage.set({ "bilirefill:showProgress": false });
    });
    await cover.locator(".bili-cover-card__progress").waitFor();
    assert.ok(await cover.locator(".bilirefill-progress").isHidden());
});

test("跨入口注入、列表身份复用、封面尺寸变化与全局进度条设置", async (t) => {
    const { page, a, url, save } = await lists(t);
    const badge = page.locator(".video-awesome-img .bilirefill-badge");
    assert.equal(await badge.evaluate((e) => globalThis.getComputedStyle(e, "::after").fontSize), "10px");
    assert.equal(await badge.getAttribute("data-compact"), "P2 50%");
    assert.equal(await badge.getAttribute("data-state"), "watched");
    const compact = await badge.boundingBox();
    await badge.hover();
    await waitForBadgeAnimation(badge);
    assert.equal(await badge.textContent(), "P2 · 已观看 01:30 · 50%");
    assert.equal(await badge.evaluate((e) => globalThis.getComputedStyle(e, "::after").content), '"P2 · 已观看 01:30 · 50%"');
    const expanded = await badge.boundingBox();
    assert.equal(expanded.x, compact.x);
    assert.equal(expanded.y, compact.y);
    assert.equal(expanded.height, compact.height);
    assert.ok(await badge.evaluate((e) => e.offsetWidth > e.parentElement.offsetWidth && e.scrollWidth <= e.clientWidth));
    await page.mouse.move(expanded.x + expanded.width - 6, expanded.y + expanded.height / 2);
    assert.ok(await badge.evaluate((e) => e.matches(":popover-open:hover")));
    await page.mouse.move(4, 4);
    await page.locator(".bilirefill-badge[data-detail]").waitFor({ state: "detached" });
    assert.deepEqual(await badge.boundingBox(), compact);
    assert.equal(await badge.evaluate((e) => globalThis.getComputedStyle(e).fontSize), "0px");
    assert.equal(await badge.evaluate((e) => globalThis.getComputedStyle(e, "::after").content), '"P2 50%"');
    assert.equal(await page.locator(".video-awesome-img .bilirefill-progress").evaluate((e) => e.offsetHeight), 2);
    await page.locator(".video-awesome-img .b-img").evaluate((e) => (e.style.width = "240px"));
    assert.equal(await badge.evaluate((e) => globalThis.getComputedStyle(e).fontSize), "12px");
    assert.equal(await page.locator(".video-awesome-img .bilirefill-progress").evaluate((e) => e.offsetHeight), 3);
    const popup = await page.context().newPage();
    await popup.goto(new URL("popup.html", url).href);
    const toggle = popup.getByRole("checkbox", { name: "显示封面进度条" });
    await popup.locator("input:enabled:checked").waitFor();
    assert.ok(await popup.locator(".bilirefill-progress").isVisible());
    await toggle.uncheck();
    assert.ok(await popup.locator(".bilirefill-progress").isHidden());
    assert.ok(await popup.locator(".bilirefill-badge").isVisible());
    await page.locator(".bilirefill-progress").first().waitFor({ state: "hidden" });
    await popup.reload();
    await popup.locator("#progress:enabled").waitFor();
    assert.equal(await toggle.isChecked(), false);
    const paths = [
        "www.bilibili.com/",
        "space.bilibili.com/2/video",
        "t.bilibili.com/",
        "www.bilibili.com/v/popular/all",
        "www.bilibili.com/c/douga",
        "www.bilibili.com/history",
        "www.bilibili.com/account/history",
        "www.bilibili.com/watchlater/list",
        "www.bilibili.com/medialist/play/2",
        "www.bilibili.com/list/watchlater",
        "www.bilibili.com/list/2",
    ];
    for (const path of paths) {
        await page.goto("https://" + path);
        await page.locator(".bilirefill-badge").first().waitFor();
        assert.equal(await page.locator(".bilirefill-progress:visible").count(), 0, path);
        assert.equal(await page.locator(".bilirefill-panel").count(), 0);
    }
    await toggle.check();
    const bar = page.locator(".bilirefill-progress").first();
    await bar.waitFor();
    const list = page.locator(".action-list-item-wrap");
    const end = page.locator("div.bpx-player-ending-related-item[data-bvid]");
    await list.evaluate((e) => (e.dataset.key = "123"));
    await end.evaluate((e) => (e.dataset.bvid = "BV1xx411c7mC"));
    await list.locator(".bilirefill-mark").waitFor({ state: "detached" });
    await end.locator(".bilirefill-mark").waitFor({ state: "detached" });
    await list.evaluate((e, id) => (e.dataset.key = id), key.bvid);
    await list.locator(".bilirefill-mark").waitFor();
    await list.locator(".bilirefill-mark").evaluate((e) => e.remove());
    await list.locator(".bilirefill-mark").waitFor();
    await save({ ...draft, positionSec: 2 }, 1);
    await page.waitForFunction(
        () => globalThis.document.querySelector(".bilirefill-progress")?.style.getPropertyValue("--bilirefill-width") === "3%"
    );
    await save({ ...draft, positionSec: 0 }, 2);
    await bar.waitFor({ state: "detached" });
    assert.equal((await a.evaluate((k) => globalThis.client.getPart(k), key)).data.record.positionSec, 0);
});

async function waitForBadgeAnimation(badge) {
    await badge.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
}

async function checkCapsuleHover(tab, badge, overflow = false) {
    const measure = (el) => {
        const rect = el.getBoundingClientRect();
        const cup = globalThis.getComputedStyle(el, "::before");
        const pill = globalThis.getComputedStyle(el, "::after");
        return {
            geometry: [rect.left, rect.top, rect.height, cup.width, cup.marginRight, pill.height, pill.padding, pill.fontSize],
            content: pill.content,
            width: rect.width,
            right: rect.right,
            middle: rect.top + rect.height / 2,
            coverRight: el.parentElement.getBoundingClientRect().right,
        };
    };
    await badge.scrollIntoViewIfNeeded();
    const before = await badge.evaluate(measure);
    await badge.hover();
    await waitForBadgeAnimation(badge);
    const after = await badge.evaluate(measure);
    assert.deepEqual(after.geometry, before.geometry);
    assert.equal(after.content, JSON.stringify(await badge.textContent()));
    assert.ok(after.width > before.width);
    if (overflow) {
        assert.ok(after.right > after.coverRight);
        await tab.mouse.move(after.right - 8, after.middle);
        assert.ok(await badge.evaluate((el) => el.matches(":hover")));
    }
    await tab.mouse.move(0, 0);
    await tab.locator(".bilirefill-badge:popover-open").waitFor({ state: "detached" });
    assert.deepEqual(await badge.evaluate(measure), before);
}

for (const theme of ["classic", "strawberry", "sky-soda"]) {
    test(`${theme} 角标按实际文字宽度展开，移出和再次移入时从当前宽度反向播放`, async (t) => {
        const { a, url } = await setup(t);
        await a.evaluate((theme) => globalThis.chrome.storage.local.set({ "bilirefill:badgeTheme": theme }), theme);
        await a.goto(new URL("popup.html", url).href);
        await a.locator(`button[value="${theme}"][aria-pressed="true"]`).waitFor();
        if (theme === "classic") {
            // 经典黑在宽封面上默认就显示完整文案。
            await a.locator(".example").evaluate((el) => (el.style.width = "180px"));
        }
        const badge = a.locator(".bilirefill-badge");
        const before = await badge.boundingBox();
        await badge.hover();
        const expanded = await badge.evaluate(async (el) => {
            await Promise.all(el.getAnimations().map((animation) => animation.finished));
            const width = el.getBoundingClientRect().width;
            for (const type of ["pointerout", "pointerover"]) {
                el.dispatchEvent(new globalThis.PointerEvent(type, { bubbles: true, pointerType: "mouse" }));
            }
            await new Promise(globalThis.requestAnimationFrame);
            return width;
        });
        assert.equal((await badge.boundingBox()).width, expanded, "同一帧内移出再移入不应收起");
        await a.mouse.move(0, 0);
        await a.locator(".bilirefill-badge:popover-open").waitFor({ state: "detached" });
        // 在事件到达角标时暂停，避免依赖运行浏览器的机器能否在 200ms 内采样。
        await badge.evaluate((el) => {
            const pause = () => el.getAnimations()[0]?.pause();
            el.addEventListener("pointerover", pause);
            el.addEventListener("pointerout", pause);
        });
        await badge.hover();
        const samples = await badge.evaluate((el) => {
            const [animation] = el.getAnimations();
            const pill = globalThis.getComputedStyle(el, "::after");
            return [0, 0.25, 0.35, 0.5].map((fraction) => {
                animation.currentTime = animation.effect.getTiming().duration * fraction;
                return {
                    width: el.getBoundingClientRect().width,
                    text: pill.content,
                    color: pill.color,
                    alpha: parseFloat(pill.color.split(",")[3] ?? "1"),
                    background: pill.backgroundImage,
                };
            });
        });
        const [start, fadingOut, swap, middle] = samples;
        assert.equal(start.width, before.width);
        assert.equal(start.text, '"60%"');
        assert.equal(fadingOut.text, start.text);
        assert.ok(fadingOut.alpha > 0 && fadingOut.alpha < start.alpha);
        assert.ok(swap.alpha < 0.05);
        assert.equal(middle.text, '"已观看 06:00 · 60%"');
        assert.ok(middle.alpha > swap.alpha && middle.alpha < 1);
        assert.ok(samples.every((sample) => sample.background === start.background));
        assert.ok(middle.width > before.width);
        const textColor = () => badge.evaluate((el) => globalThis.getComputedStyle(el, "::after").color);
        await a.mouse.move(0, 0);
        assert.equal((await badge.boundingBox()).width, middle.width);
        assert.equal(await textColor(), middle.color);
        assert.equal(await badge.evaluate((el) => el.getAnimations()[0].playbackRate), -1);
        await a.mouse.move(before.x + 5, before.y + 5);
        assert.equal((await badge.boundingBox()).width, middle.width);
        assert.equal(await textColor(), middle.color);
        assert.equal(await badge.evaluate((el) => el.getAnimations()[0].playbackRate), 1);
        await badge.evaluate((el) => el.getAnimations()[0].finish());
        assert.ok((await badge.boundingBox()).width > middle.width);
        assert.equal(await textColor(), start.color);
        await a.emulateMedia({ reducedMotion: "reduce" });
        await a.mouse.move(0, 0);
        await badge.hover();
        assert.equal(await badge.evaluate((el) => el.getAnimations().length), 0);
        assert.ok((await badge.boundingBox()).width > middle.width);
        await a.mouse.move(0, 0);
        assert.deepEqual(await badge.boundingBox(), before);
    });
}

test("两种角标悬停时只向右延伸，越过封面裁切和顶栏按钮", async (t) => {
    const { page, a, url } = await lists(t);
    await page.addStyleTag({
        content: `
        .video-awesome-img .b-img, .favorites-cover-container { overflow: hidden; transform: translateZ(0); }
        .custom-navbar-item .popup > * * { transition: all 0.2s ease-out; }
        .custom-navbar-history-list { margin-left: 80px; height: 90px; overflow: auto; }
        .history-cover-container { position: relative; width: 80px; height: 55px; overflow: hidden; }
        .favorites-cover-container { width: 130px; position: relative; }
        .favorites-cover-container button { position: absolute; right: 0; top: 0; width: 38px; height: 30px; z-index: 300; }`,
    });
    await page.evaluate((id) => {
        globalThis.document.body.insertAdjacentHTML(
            "beforeend",
            `<div class="custom-navbar">
                <div class="custom-navbar-item"><div class="popup"><div>
                    <a class="favorites-cover-container" href="/video/${id}"><img><button>收藏</button></a>
                </div></div></div>
                <div class="custom-navbar-item"><div class="popup"><div class="custom-navbar-history-list">
                    <a class="history-cover-container" href="/video/${id}?p=2"><img></a>
                </div></div></div>
            </div>`
        );
    }, key.bvid);
    const preview = page.locator(".bili-video-card__image--wrap");
    await preview.evaluate((el) => (el.style.width = "120px"));
    const previewBadge = preview.locator(".bilirefill-badge");
    await previewBadge.hover();
    await waitForBadgeAnimation(previewBadge);
    assert.ok(
        await previewBadge.evaluate((el) => el.getBoundingClientRect().right > el.parentElement.getBoundingClientRect().right)
    );
    const favorite = page.locator(".favorites-cover-container");
    await favorite.hover();
    const classic = favorite.locator(".bilirefill-badge");
    await classic.hover();
    await waitForBadgeAnimation(classic);
    const button = await favorite.locator("button").boundingBox();
    await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2);
    assert.ok(await classic.evaluate((el) => el.matches(":popover-open:hover")));
    const cover = await favorite.boundingBox();
    await page.mouse.move(cover.x + cover.width + 4, button.y + button.height / 2);
    assert.ok(await classic.evaluate((el) => el.matches(":popover-open:hover")));
    await page.mouse.move(0, 0);
    await a.evaluate(() => globalThis.chrome.storage.local.set({ "bilirefill:badgeTheme": "strawberry" }));
    await page.locator(".bilirefill-strawberry .bilirefill-badge").first().waitFor();
    await checkCapsuleHover(page, page.locator(".video-awesome-img .bilirefill-badge"), true);
    for (const selector of [".favorites-cover-container", ".history-cover-container"]) {
        const cover = page.locator(selector);
        await cover.hover();
        const badge = cover.locator(".bilirefill-badge");
        await badge.evaluate((el) => {
            let enters = 0;
            el.addEventListener("pointerover", () => {
                el.dataset.enters = String(++enters);
            });
        });
        await checkCapsuleHover(page, badge, true);
        assert.equal(await badge.getAttribute("data-enters"), "1", selector + " 角标进入浏览器顶层后不应反复触发悬停");
    }
    await a.goto(new URL("popup.html", url).href);
    await checkCapsuleHover(a, a.locator(".bilirefill-strawberry .bilirefill-badge"));
});

for (const [theme, name, color] of [
    ["strawberry", "莓莓气泡", "rgb(255, 120, 165)"],
    ["sky-soda", "晴空苏打", "rgb(255, 217, 0)"],
]) {
    test(`${name}角标跨页面同步，杯中水位独立于进度条开关并跟随观看进度`, (t) => checkCupTheme(t, theme, name, color));
}

async function checkCupTheme(t, theme, name, color) {
    const { page, url, save } = await lists(t);
    const history = await page.context().newPage();
    await history.goto(new URL("history.html", url).href);
    const popup = await page.context().newPage();
    await popup.goto(new URL("popup.html", url).href);
    const classic = popup.getByRole("button", { name: "经典黑" });
    await popup.locator('button[value="classic"][aria-pressed="true"]').waitFor();
    await popup.getByRole("button", { name }).click();
    for (const tab of [page, history, popup]) {
        await tab.locator(`.bilirefill-${theme} .bilirefill-badge`).first().waitFor();
        const bar = tab.locator(".bilirefill-progress").first();
        assert.equal(await bar.evaluate((el) => globalThis.getComputedStyle(el, "::before").backgroundColor), color);
    }
    await popup.getByRole("checkbox", { name: "显示封面进度条" }).uncheck();
    for (const tab of [page, history, popup]) {
        await tab.locator(".bilirefill-progress").first().waitFor({ state: "hidden" });
    }
    await popup.reload();
    await popup.locator(`button[value="${theme}"][aria-pressed="true"]`).waitFor();
    assert.equal(await popup.getByRole("checkbox", { name: "显示封面进度条" }).isChecked(), false);

    const badge = page.locator(".bili-video-card__image--wrap .bilirefill-badge");
    const surfaces = new Set();
    let revision = 1;
    for (const percent of [0, 1, 20, 40, 41, 60, 100]) {
        await save({ ...draft, positionSec: Math.round((draft.durationSec * percent) / 100) }, revision++);
        await badge.filter({ hasText: "· " + percent + "%" }).waitFor();
        const style = await badge.evaluate((el) => {
            const cup = globalThis.getComputedStyle(el, "::before");
            return {
                level: el.style.getPropertyValue("--bilirefill-level"),
                positions: cup.backgroundPositionY.split(", "),
                wide: parseFloat(cup.width) > parseFloat(cup.height),
                label: globalThis.getComputedStyle(el, "::after").content,
            };
        });
        assert.equal(style.level, percent + "%");
        assert.equal(style.label, '"P2 ' + percent + '%"');
        assert.ok(style.wide);
        assert.equal(style.positions[0], "50%", "杯身和播放键保持居中");
        assert.equal(style.positions[2], "50%");
        if (theme === "sky-soda") {
            assert.equal(parseFloat(style.positions[1]) < 0, percent <= 40, "浅水波与常规水波按进度切换");
        }
        surfaces.add(style.positions[1]);
    }
    assert.equal(surfaces.size, 7);
    await history.locator('.bilirefill-badge[data-compact$="100%"]').waitFor();
    assert.equal(
        await history.locator(".bilirefill-badge").evaluate((el) => el.style.getPropertyValue("--bilirefill-level")),
        "100%"
    );
    await checkCapsuleHover(page, badge);
    await save({ ...draft, p: 3 });
    await badge.filter({ hasText: "多 P" }).waitFor();
    assert.equal(await badge.evaluate((el) => el.style.getPropertyValue("--bilirefill-level")), "");
    await badge.hover();
    const part = page.locator(".bilirefill-part.bilirefill-measured").first();
    const gradient = await part.evaluate((el) => globalThis.getComputedStyle(el, "::after").backgroundImage);
    assert.ok(gradient.includes(color), gradient);
    await page.mouse.move(0, 0);
    await classic.click();
    await page.locator(".bilirefill-cup-theme").waitFor({ state: "detached" });
    assert.equal(await badge.evaluate((el) => globalThis.getComputedStyle(el, "::before").width), "13px");
}

test("独立历史页莓莓气泡胶囊与站内同宽，悬停显示完整观看进度和日期", async (t) => {
    const { page, a, url, save } = await lists(t);
    await save({ ...draft, bvid: "BV1xx411c7mC", p: 1, durationSec: null });
    await a.evaluate(() => globalThis.chrome.storage.local.set({ "bilirefill:badgeTheme": "strawberry" }));
    const history = await page.context().newPage();
    history.setDefaultTimeout(6000);
    await history.setViewportSize({ width: 1920, height: 1080 });
    await history.goto(new URL("history.html", url).href);
    const badge = history.locator(".bilirefill-strawberry .bilirefill-badge").filter({ hasText: "P2" });
    const ordinary = page.locator(".bilirefill-strawberry .bili-video-card__image--wrap .bilirefill-badge");
    const capsule = (target) =>
        target.evaluate((el) => {
            const style = globalThis.getComputedStyle(el, "::after");
            return [style.content, style.width, style.height, style.padding, style.fontSize];
        });
    for (const width of [80, 200, 260]) {
        for (const target of [badge, ordinary]) {
            await target.evaluate((el, width) => (el.parentElement.style.width = width + "px"), width);
        }
        assert.deepEqual(await capsule(badge), await capsule(ordinary));
        assert.equal((await capsule(badge))[0], '"P2 50%"');
        await checkCapsuleHover(history, badge, width === 80);
        await badge.hover();
        assert.equal(await badge.textContent(), "P2 · 已观看 01:30 · 50%");
        assert.ok(await badge.evaluate((el) => el.scrollWidth <= el.clientWidth && el.closest("a").href.includes("?p=2")));
        await history.getByRole("tooltip").waitFor();
        await history.mouse.move(0, 0);
        await history.locator(".bilirefill-badge:popover-open").waitFor({ state: "detached" });
        assert.equal((await capsule(badge))[0], '"P2 50%"');
    }
    const unknown = history.locator('.card[data-bvid="BV1xx411c7mC"] .bilirefill-badge');
    assert.equal((await capsule(unknown))[0], '"已观看"');
    await checkCapsuleHover(history, unknown);
    assert.equal(await unknown.textContent(), "已观看 01:30");
});

test("官方历史的显式 P 链接保留该集进度，并按 BV 展开全部本地记录", async (t) => {
    const { page, a, save } = await lists(t);
    const p1 = { ...draft, p: 1, partTitle: "开篇", positionSec: 180 };
    const p3 = { ...draft, p: 3, partTitle: "第三集", positionSec: 45 };
    await save(p1);
    await save(p3);
    const link = page.locator(".history-record a");
    const badge = link.locator(".bilirefill-badge");
    const bar = link.locator(".bilirefill-progress");
    const href = "//www.bilibili.com/video/" + key.bvid + "/?t=45&p=3";
    const pointToThird = () => link.evaluate((node, href) => node.setAttribute("href", href), href);
    await pointToThird();
    await link.getByText("P3 · 已观看 00:45 · 25%").waitFor();
    for (const path of ["/account/history", "/history/?from=test"]) {
        await page.goto("https://www.bilibili.com" + path);
        await pointToThird();
        await link.getByText("P3 25% · 共 3 条").waitFor();
        assert.equal(await bar.evaluate((el) => el.style.getPropertyValue("--bilirefill-width")), "25%");
        assert.equal(await link.getAttribute("href"), href);
        await badge.hover();
        await page.getByText("共 3 条", { exact: true }).waitFor();
        assert.deepEqual(await page.locator(".bilirefill-part-name").allTextContents(), ["P1 · 开篇", "P2", "P3 · 第三集"]);
        assert.deepEqual(await page.locator(".bilirefill-part-status").allTextContents(), [
            "已观看 03:00 · 100%",
            "已观看 01:30 · 50%",
            "已观看 00:45 · 25%",
        ]);
    }
    await save({ ...draft, positionSec: 36, updatedAt: 2000 }, 1);
    await page.locator(".bilirefill-part").getByText("已观看 00:36 · 20%").waitFor();
    assert.equal(await bar.evaluate((el) => el.style.getPropertyValue("--bilirefill-width")), "25%");
    await save({ ...p3, positionSec: 108 }, 1);
    await link.getByText("P3 60% · 共 3 条").waitFor();
    assert.equal(await bar.evaluate((el) => el.style.getPropertyValue("--bilirefill-width")), "60%");
    await link.evaluate((node) => (node.search = "?p=2"));
    await link.getByText("P2 20% · 共 3 条").waitFor();
    await pointToThird();
    await link.getByText("P3 60% · 共 3 条").waitFor();
    await a.evaluate((k) => globalThis.client.deletePart(k, 2), p3);
    await link.getByText("多 P · 2 条").waitFor();
    assert.equal(await bar.count(), 0);
    await a.evaluate((k) => globalThis.client.deletePart(k, 2), key);
    await link.getByText("P1 · 已观看 03:00 · 100%").waitFor();
    assert.equal(await bar.count(), 0);
    await a.evaluate((k) => globalThis.client.deletePart(k, 1), p1);
    await badge.waitFor({ state: "detached" });
});

test("按需展开分 P、更新详情、切换链接和删除后恢复单集进度条", async (t) => {
    const { page, a, save } = await lists(t);
    const p10 = { ...draft, p: 10, status: "visited", positionSec: null, partTitle: "<示例>", updatedAt: 86400000 };
    await save(p10);
    const home = page.locator(".bili-video-card__image--link");
    await home.getByText("多 P · 2 条").waitFor();
    assert.equal(await home.locator(".bilirefill-progress").count(), 0);
    assert.equal(await page.locator(".bilirefill-details").count(), 0);
    await home.hover();
    const rows = page.locator(".bilirefill-part");
    const badge = home.locator(".bilirefill-badge");
    await delay(250);
    assert.ok(await home.locator(".v-inline-player").isVisible());
    assert.equal(await rows.count(), 0);
    await badge.hover();
    await rows.nth(1).waitFor();
    assert.equal(await page.locator(".bilirefill-count").textContent(), "共 2 条");
    assert.equal(await rows.locator("time[datetime]").count(), 2);
    assert.equal(await rows.first().evaluate((row) => row.style.getPropertyValue("--bilirefill-width")), "50%");
    assert.equal(await rows.nth(1).evaluate((row) => row.style.getPropertyValue("--bilirefill-width")), "");
    assert.deepEqual(await page.locator(".bilirefill-part-name").allTextContents(), ["P2", "P10 · <示例>"]);
    assert.deepEqual(await page.locator(".bilirefill-part-status").allTextContents(), ["已观看 01:30 · 50%", "已访问"]);
    assert.equal(await page.locator(".bilirefill-part-date").count(), 2);
    assert.equal(await badge.getAttribute("title"), null);
    assert.equal(await page.getByRole("tooltip").count(), 0);
    assert.equal(
        await page.locator(".bilirefill-latest").textContent(),
        "最近记录 " + (await rows.nth(1).locator("time").textContent())
    );
    await rows.nth(1).locator(".bilirefill-part-name").hover();
    assert.equal(await page.getByRole("tooltip").textContent(), "P10 · <示例>");
    await rows.first().hover();
    await delay(200);
    assert.ok(await rows.first().isVisible());
    await home.hover();
    await rows.first().waitFor({ state: "detached" });
    await badge.hover();
    await rows.nth(1).waitFor();
    await save({ ...draft, positionSec: 36 }, 1);
    await rows.first().getByText("已观看 00:36 · 20%").waitFor();
    await home.evaluate((link) => (link.search = "?p=1"));
    await page.locator(".bilirefill-details").waitFor({ state: "detached" });
    assert.equal(await home.locator(".bilirefill-mark").count(), 0);
    await page.mouse.move(4, 4);
    await home.evaluate((link) => (link.search = ""));
    await home.getByText("多 P · 2 条").waitFor();
    await home.focus();
    assert.equal(await rows.count(), 0);
    await badge.hover();
    await rows.nth(1).waitFor();
    await page.keyboard.press("Escape");
    await rows.first().waitFor({ state: "detached" });
    await a.evaluate((k) => globalThis.client.deletePart(k, 1), p10);
    await home.getByText("P2 · 已观看 00:36 · 20%").waitFor();
    assert.equal(await home.locator(".bilirefill-progress").count(), 1);
    assert.equal(await page.locator(".unidentified .bilirefill-mark").count(), 0);
});

async function adapterPage(t) {
    const browser = await chromium.launch({ channel });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route("**/*", (route) => route.fulfill({ path: "tests/fixtures/video.html", contentType: "text/html" }));
    await page.goto("https://www.bilibili.com/video/" + key.bvid + "/?p=2");
    const bundle = await build({
        stdin: {
            contents: `
                import {watchPlayer, findPlayer} from "./src/content/adapters/player";
                import {readCard, watchCards} from "./src/content/adapters/cards";
                import {watchSubtitles} from "./src/content/adapters/player-preferences";
                Object.assign(window, {watchPlayer, findPlayer, readCard, watchCards, watchSubtitles});
            `,
            resolveDir: process.cwd(),
        },
        bundle: true,
        write: false,
    });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    return page;
}

test("字幕菜单缺失时 500 批时间和弹幕变动不重扫根，延迟挂载、整栏换绑和关闭均生效", async (t) => {
    const page = await adapterPage(t);
    const result = await page.evaluate(async () => {
        const g = globalThis;
        const root = g.document.querySelector(".bpx-player-container");
        root.innerHTML = '<div class="bpx-player-dm-wrap"></div><div class="bpx-player-ctrl-time-current"></div>';
        const [dm, time] = root.children;
        const query = root.querySelector.bind(root);
        let reads = 0;
        root.querySelector = (selector) => {
            if (selector === ".bpx-player-ctrl-subtitle") {
                reads++;
            }
            return query(selector);
        };
        const ctrl = new g.AbortController();
        const set = g.watchSubtitles(
            root,
            () => {},
            ctrl.signal,
            () => true
        );
        set(true);
        const initial = reads;
        for (let i = 0; i < 500; i++) {
            time.textContent = String(i);
            dm.replaceChildren(g.document.createElement("i"));
            await Promise.resolve();
        }
        const extra = reads - initial;
        let clicks = 0;
        const bar = () => {
            const controls = g.document.createElement("div");
            controls.innerHTML =
                '<div class="bpx-player-ctrl-subtitle"><button class="bpx-player-ctrl-subtitle-language-item" data-lan="ai-zh"></button><button class="bpx-player-ctrl-subtitle-close-switch bpx-state-active"></button></div>';
            controls.querySelector("button").onclick = () => clicks++;
            return controls;
        };
        const first = bar();
        root.append(first);
        await Promise.resolve();
        const mounted = clicks;
        first.replaceWith(bar());
        await new Promise((resolve) => g.setTimeout(resolve, 350));
        const replaced = clicks;
        ctrl.abort();
        root.replaceChildren(bar());
        await Promise.resolve();
        return { extra, mounted, replaced, clicks };
    });
    assert.deepEqual(result, { extra: 0, mounted: 1, replaced: 2, clicks: 2 });
});

test("时间控件变动不触发结构查询，混合文本和元素仍识别播放器、片尾推荐和四种延迟封面", async (t) => {
    const page = await adapterPage(t);
    const classes = [
        "bili-dyn-card-video__cover",
        "bpx-player-ending-related-item-img",
        "bili-cover-card__thumbnail",
        "rcmd-cover-img",
    ];
    const result = await page.evaluate(async (classes) => {
        const { document, watchCards, watchPlayer, findPlayer, readCard } = globalThis;
        const stop = new globalThis.AbortController();
        const video = findPlayer();
        const wrap = video.parentElement;
        const root = video.closest(".bpx-docker-major");
        const players = [];
        const covers = [];
        watchPlayer(() => players.push(!!findPlayer()), stop.signal);
        watchCards(
            (node) => {
                const card = readCard(node, document.baseURI);
                if (card) {
                    covers.push(card.cover.className);
                }
            },
            () => false,
            stop.signal
        );
        const clock = document.createElement("span");
        clock.className = "bpx-player-ctrl-time-current";
        clock.textContent = "00:00";
        root.append("播放时间", clock);
        await Promise.resolve();
        let searches = 0;
        const digits = document.createElement("span");
        digits.innerHTML = "<b>00:01</b>";
        digits.querySelector = digits.querySelectorAll = () => {
            searches++;
            return [];
        };
        clock.replaceChildren(digits);
        await Promise.resolve();
        clock.textContent = "00:02";
        await Promise.resolve();
        clock.firstChild.data = "00:03";
        await Promise.resolve();
        digits.className = "bilirefill-panel";
        root.append(digits);
        await Promise.resolve();
        wrap.replaceChildren("加载中");
        await Promise.resolve();
        wrap.append("就绪", document.createElement("video"));
        await Promise.resolve();
        for (const name of classes) {
            const link = document.createElement("a");
            link.href = "/video/BV1xx411c7mD/";
            root.append(link);
            await Promise.resolve();
            const cover = document.createElement("div");
            cover.className = name;
            link.append(cover);
            await Promise.resolve();
        }
        const ending = document.createElement("div");
        ending.className = "bpx-player-ending-related-item";
        ending.dataset.bvid = "BV1xx411c7mD";
        ending.innerHTML = '<div class="bpx-player-ending-related-item-img"></div>';
        root.append("相关推荐", ending);
        await Promise.resolve();
        stop.abort();
        return { players, searches, covers };
    }, classes);
    assert.deepEqual(result.players, [false, true]);
    assert.equal(result.searches, 0);
    assert.deepEqual(result.covers, [...classes, "bpx-player-ending-related-item-img"]);
});

test("回收普通子树时零查询，已追踪卡片仍按连接状态回收，复用为选集或主视频容器后仍能检测移除", async (t) => {
    const page = await adapterPage(t);
    const result = await page.evaluate(async () => {
        const { document, watchCards, watchPlayer, findPlayer } = globalThis;
        const stop = new globalThis.AbortController();
        const app = document.createElement("main");
        app.id = "app";
        const major = document.querySelector(".bpx-docker-major");
        const list = document.querySelector(".video-pod__list");
        const host = document.createElement("section");
        host.append(list);
        app.append(major, host);
        document.body.append(app);
        const states = [];
        const tracked = new Set();
        const removedCards = [];
        const read = watchPlayer(() => states.push([!!findPlayer(), read()?.partTitle]), stop.signal);
        watchCards(
            (node, inside) => {
                if (inside) {
                    tracked.add(node);
                } else if (tracked.delete(node)) {
                    removedCards.push(node.getAttribute("href"));
                }
            },
            (node) => tracked.has(node),
            stop.signal
        );
        const cardWrap = document.createElement("div");
        cardWrap.innerHTML = '<a href="/video/BV1xx411c7mD/"><img alt="封面"></a>';
        app.append(cardWrap);
        await Promise.resolve();
        const container = document.createElement("div");
        container.innerHTML = "<div><span>评论</span></div>";
        const queries = [];
        for (const name of ["querySelector", "querySelectorAll"]) {
            const query = container[name].bind(container);
            container[name] = (selector) => {
                queries.push(name);
                return query(selector);
            };
        }
        app.append(container);
        await Promise.resolve();
        queries.length = 0;
        container.remove();
        await Promise.resolve();
        const removal = queries.slice();

        // 播放器弹幕层等高频噪音容器的增删不触发卡片与播放器子树查询。
        const dmWrap = document.createElement("div");
        dmWrap.className = "bpx-player-dm-wrap";
        major.append(dmWrap);
        await Promise.resolve();
        queries.length = 0;
        dmWrap.append(container);
        await Promise.resolve();
        container.remove();
        await Promise.resolve();
        const dmQueries = queries.slice();
        dmWrap.remove();
        await Promise.resolve();

        // 移除包含已追踪卡片的容器时，仍能通过连接状态正确回收。
        cardWrap.remove();
        await Promise.resolve();

        host.remove();
        await Promise.resolve();
        app.append(host);
        await Promise.resolve();
        major.remove();
        await Promise.resolve();
        // 主播放器缺失时恢复全页发现，先在应用外挂载，再移回应用内。
        const outside = document.createElement("aside");
        document.body.append(outside);
        outside.append(major);
        await Promise.resolve();
        app.append(major);
        await Promise.resolve();
        stop.abort();
        return { removal, dmQueries, removedCards, states };
    });
    assert.deepEqual(result.removal, []);
    assert.deepEqual(result.dmQueries, []);
    assert.deepEqual(result.removedCards, ["/video/BV1xx411c7mD/"]);
    assert.deepEqual(result.states, [
        [true, null],
        [true, "第二集"],
        [false, "第二集"],
        [true, "第二集"],
        [true, "第二集"],
    ]);
});

test("卡片容器移入弹幕层并清空时，两种顺序和分批移除均只回收一次", async (t) => {
    const page = await adapterPage(t);
    const results = await page.evaluate(async () => {
        const { document, watchCards } = globalThis;
        const results = {};
        for (const order of ["moveFirst", "clearFirst", "cached", "separate"]) {
            const stop = new globalThis.AbortController();
            const app = document.createElement("main");
            app.id = "app";
            app.innerHTML = '<div class="bpx-player-dm-wrap"></div><section><a href="/video/BV1xx411c7mD/"><img></a></section>';
            document.body.replaceChildren(app);
            const dm = app.firstElementChild;
            const box = app.lastElementChild;
            const tracked = new Set();
            const events = [];
            watchCards(
                (node, inside) => {
                    events.push(inside);
                    if (inside) {
                        tracked.add(node);
                    } else {
                        tracked.delete(node);
                    }
                },
                (node) => tracked.has(node),
                stop.signal
            );
            if (order === "clearFirst") {
                box.replaceChildren();
                dm.append(box);
            } else {
                dm.append(box);
                if (order === "cached") {
                    // 同一目标先出现噪音新增，命中降噪缓存后仍需检查移除记录。
                    box.append(document.createElement("span"));
                }
                if (order === "separate") {
                    // 仍在根内的卡片继续跟踪，下一批只有一条移除记录。
                    await Promise.resolve();
                }
                box.replaceChildren();
            }
            await Promise.resolve();
            results[order] = { events, remaining: tracked.size };
            stop.abort();
        }
        return results;
    });
    assert.deepEqual(results, {
        moveFirst: { events: [true, false], remaining: 0 },
        clearFirst: { events: [true, false], remaining: 0 },
        cached: { events: [true, false], remaining: 0 },
        separate: { events: [true, true, false], remaining: 0 },
    });
});

test("选集缓存仅在结构变化时重建，过滤无关样式、预览和普通叶节点", async (t) => {
    const page = await adapterPage(t);
    const result = await page.evaluate(async () => {
        const { document, watchCards, watchPlayer, findPlayer } = globalThis;
        const stop = new globalThis.AbortController();
        const app = document.createElement("div");
        app.id = "app";
        app.append(...document.body.children);
        const outside = document.createElement("div");
        document.body.append(app, outside);
        const list = app.querySelector(".video-pod__list");
        const [first, second] = list.children;
        let scans = 0;
        const query = list.querySelectorAll.bind(list);
        list.querySelectorAll = (selector) => {
            scans++;
            return query(selector);
        };
        let checks = 0;
        let cards = 0;
        let current;
        const read = watchPlayer(() => {
            checks++;
            current = read()?.p;
        }, stop.signal);
        watchCards(
            () => cards++,
            () => false,
            stop.signal
        );
        current = read()?.p;
        const initial = [current, scans];
        const layer = document.createElement("div");
        app.append(layer);
        let searches = 0;
        for (let i = 0; i < 20; i++) {
            first.classList.toggle("inactive");
            second.classList.toggle("active-hover");
            first.firstElementChild.classList.toggle("active");
            const leaf = document.createElement("span");
            leaf.querySelector = leaf.querySelectorAll = () => {
                searches++;
                return [];
            };
            layer.replaceChildren(leaf);
            await Promise.resolve();
        }
        layer.replaceChildren(document.createElement("video"));
        const links = document.createElement("div");
        links.innerHTML = '<a href="/nav">导航</a><a href="/author"><img></a><a href="/video/BV1xx411c7mD/">仅标题</a>';
        layer.append(links);
        await Promise.resolve();
        links.firstElementChild.append(document.createElement("img"));
        links.firstElementChild.href = "/other";
        outside.append(document.createElement("div"));
        await Promise.resolve();
        const noise = [checks, scans, cards, searches];
        first.classList.add("active");
        await Promise.resolve();
        const dual = current ?? null;
        second.classList.remove("active");
        globalThis.history.pushState(null, "", "?p=1");
        const immediate = read()?.p;
        await Promise.resolve();
        const switched = [immediate, scans];
        const states = [];
        async function change(fn) {
            const before = checks;
            fn();
            await Promise.resolve();
            if (checks === before) {
                throw Error("未检测到选集或播放器结构变化：" + fn);
            }
            states.push(current ?? null);
        }
        await change(() => (second.dataset.key = first.dataset.key));
        await change(() => (second.dataset.key = "102"));
        await change(() => second.setAttribute("aria-posinset", "1"));
        await change(() => second.setAttribute("aria-posinset", "2"));
        await change(() => first.setAttribute("aria-setsize", "3"));
        await change(() => first.setAttribute("aria-setsize", "2"));
        await change(() => list.prepend(second));
        await change(() => list.append(second));
        await change(() => first.classList.remove("video-pod__item"));
        await change(() => first.classList.add("video-pod__item"));
        const clone = app.cloneNode(true);
        clone.querySelector(".active.video-pod__item").classList.remove("active");
        await change(() => app.replaceWith(clone));
        await change(() => clone.querySelector(".video-pod__item").classList.add("active"));
        const oldPlayer = findPlayer();
        await change(() => oldPlayer.replaceWith(document.createElement("video")));
        const replaced = findPlayer() !== oldPlayer;
        const link = document.createElement("a");
        link.href = "/video/BV1xx411c7mD/";
        clone.append(link);
        await Promise.resolve();
        const beforeCover = cards;
        const cover = document.createElement("div");
        cover.className = "rcmd-cover-img";
        link.append(cover);
        await Promise.resolve();
        stop.abort();
        const base = document.baseURI;
        const card = globalThis.readCard(link, base);
        const newCover = cover.cloneNode();
        cover.replaceWith(newCover);
        const updated = globalThis.readCard(link, base, card);
        const reused = updated.key === card.key && updated.cover === newCover;
        const foreign = globalThis.readCard(link, "https://example.org/", card);
        link.search = "?p=3";
        const part = globalThis.readCard(link, base, card).key.p;
        return { initial, noise, dual, switched, states, replaced, coverUpdates: cards - beforeCover, reused, foreign, part };
    });
    assert.deepEqual(result.initial, [2, 1]);
    assert.deepEqual(result.noise, [0, 1, 0, 0]);
    assert.equal(result.dual, null);
    assert.deepEqual(result.switched, [1, 1]);
    assert.deepEqual(result.states, [null, 1, null, 1, null, 1, null, 1, null, 1, null, 1, 1]);
    assert.ok(result.replaced);
    assert.equal(result.coverUpdates, 1);
    assert.ok(result.reused);
    assert.equal(result.foreign, null);
    assert.equal(result.part, 3);
});

// 用独立页面控制响应顺序和可见性，真实的扩展隔离环境由上面的用例覆盖。
test("隐藏时停止绘制、恢复时校准、丢弃过期响应，移除后不再订阅", async (t) => {
    const browser = await chromium.launch({ channel });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    await page.setContent('<div id="app"><a href="https://www.bilibili.com/video/' + key.bvid + '"><img alt="封面"></a></div>');
    const result = await build({
        stdin: {
            contents: `
                import {startCards} from "./src/content/cards";
                import {summarize} from "./src/shared/history";
                const stop = new AbortController();
                window.requests = [];
                window.stopCards = () => stop.abort();
                startCards({
                    subscribe(_, listener) {
                        window.notify = listener;
                        return () => {window.notify = null};
                    },
                    getSummaries(keys) {
                        return new Promise(resolve => window.requests.push(row => {
                            resolve({ok:true,data:keys.map(k => summarize(k,[row]))});
                        }));
                    }
                },stop.signal);
            `,
            resolveDir: process.cwd(),
        },
        bundle: true,
        write: false,
    });
    await page.addScriptTag({ content: result.outputFiles[0].text });
    const wait = (n) => page.waitForFunction((n) => globalThis.requests.length === n, n);
    const frames = () =>
        page.evaluate(
            () => new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)))
        );
    const reply = async (index, revision, positionSec) => {
        await page.evaluate(([i, row]) => globalThis.requests[i](row), [index, { ...draft, revision, positionSec }]);
        await frames();
    };
    const visible = (hidden) =>
        page.evaluate((hidden) => {
            Object.defineProperty(globalThis.document, "hidden", { configurable: true, value: hidden });
            globalThis.document.dispatchEvent(new globalThis.Event("visibilitychange"));
        }, hidden);
    const notify = () => page.evaluate((k) => globalThis.notify(k), key);
    await wait(1);
    await notify();
    await wait(2);
    await reply(1, 2, 90);
    await reply(0, 1, 18);
    const badge = page.locator(".bilirefill-badge");
    assert.match(await badge.textContent(), /50%/);
    await visible(true);
    await visible(false);
    await frames();
    assert.equal(await page.evaluate(() => globalThis.requests.length), 2);
    await visible(true);
    await page.evaluate(
        (row) =>
            globalThis.notify({
                ...row,
                operation: "save",
                summary: {
                    ...row,
                    key: { bvid: row.bvid, p: row.p },
                    partCount: 1,
                    legacyPercent: null,
                    versions: [{ p: row.p, revision: row.revision }],
                },
            }),
        { ...draft, revision: 3, positionSec: 72 }
    );
    await frames();
    assert.match(await badge.textContent(), /50%/);
    await visible(false);
    await frames();
    assert.equal(await page.evaluate(() => globalThis.requests.length), 2);
    assert.match(await badge.textContent(), /40%/);
    await notify();
    await wait(3);
    await visible(true);
    await reply(2, 3, 36);
    await notify();
    await frames();
    assert.equal(await page.evaluate(() => globalThis.requests.length), 3);
    assert.match(await badge.textContent(), /40%/);
    await visible(false);
    await wait(4);
    await reply(3, 4, 54);
    assert.match(await badge.textContent(), /30%/);
    await notify();
    await wait(5);
    await page.locator("a").evaluate((e) => (e.search = "?p=1"));
    await wait(6);
    await reply(4, 5, 90);
    assert.equal(await badge.count(), 0);
    await page.locator("a").evaluate((e) => e.remove());
    await reply(5, 6, 90);
    await notify();
    await frames();
    assert.equal(await page.evaluate(() => globalThis.requests.length), 6);
    await page.evaluate(() => globalThis.stopCards());
    assert.equal(await page.evaluate(() => globalThis.notify), null);
});

test("卡片损坏键不拖累同批或前一批，冷却中新增卡片不重查，变更立即恢复", async (t) => {
    const { a } = await setup(t);
    const bad = mediaId(101);
    await a.evaluate(
        async ({ draft, bad }) => {
            const g = globalThis;
            await g.client.savePart(draft, 0);
            const db = await new Promise((resolve) => {
                const open = g.indexedDB.open("bilirefill-history");
                open.onsuccess = () => resolve(open.result);
            });
            g.corrupt = (on) =>
                new Promise((resolve) => {
                    const tx = db.transaction("records", "readwrite");
                    const store = tx.objectStore("records");
                    if (on) {
                        store.put({ bvid: bad, p: 1 });
                    } else {
                        store.delete([bad, 1]);
                    }
                    tx.oncomplete = resolve;
                });
            await g.corrupt(true);
            const send = g.chrome.runtime.sendMessage.bind(g.chrome.runtime);
            g.queries = [];
            g.chrome.runtime.sendMessage = (msg) => {
                if (msg.type === "GET_SUMMARIES") {
                    g.queries.push(msg.keys.length);
                }
                return send(msg);
            };
            const app = g.document.createElement("div");
            app.id = "app";
            g.document.body.append(app);
            g.card = (id) => '<a href="https://www.bilibili.com/video/' + id + '/"><img></a>';
            g.start = (ids) => {
                g.cardsStop?.abort();
                g.cardsStop = new g.AbortController();
                g.queries.length = 0;
                app.innerHTML = ids.map(g.card).join("");
                g.startCards(g.client, g.cardsStop.signal);
            };
            g.start([draft.bvid, bad]);
        },
        { draft, bad }
    );
    const marks = a.locator(".bilirefill-mark");
    await marks.first().waitFor({ state: "attached", timeout: 3000 });
    for (let i = 0; i < 5; i++) {
        await a.evaluate(
            (id) => globalThis.document.querySelector("#app").insertAdjacentHTML("beforeend", globalThis.card(id)),
            draft.bvid
        );
        await marks.nth(i + 1).waitFor({ state: "attached", timeout: 2000 });
    }
    assert.deepEqual(await a.evaluate(() => globalThis.queries), [2]);
    await a.evaluate((ids) => globalThis.start(ids), [draft.bvid, ...Array.from({ length: 99 }, (_, i) => mediaId(i + 1)), bad]);
    await marks.first().waitFor({ state: "attached", timeout: 3000 });
    assert.deepEqual(await a.evaluate(() => globalThis.queries), [100, 1]);
    await a.evaluate(
        async (row) => {
            await globalThis.corrupt(false);
            await globalThis.client.savePart(row, 0);
        },
        { ...draft, bvid: bad, p: 1 }
    );
    await marks.nth(1).waitFor({ state: "attached", timeout: 3000 });
    assert.deepEqual(await a.evaluate(() => globalThis.queries), [100, 1, 1]);
});

test("页内 BV 摘要缓存复用已查结果，变更通知立即失效并拒绝过期响应回填", async (t) => {
    const browser = await chromium.launch({ channel });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    await page.setContent(
        '<div id="app"><a id="first" href="https://www.bilibili.com/video/' + key.bvid + '"><img alt="封面"></a></div>'
    );
    const result = await build({
        stdin: {
            contents: `
                import {startCards} from "./src/content/cards";
                import {summarize} from "./src/shared/history";
                const stop = new AbortController();
                window.requests = [];
                window.stopCards = () => stop.abort();
                startCards({
                    subscribe(_, listener) {
                        window.notify = listener;
                        return () => {window.notify = null};
                    },
                    getSummaries(keys) {
                        return new Promise(resolve => window.requests.push(row => {
                            resolve({ok:true,data:keys.map(k => summarize(k, row ? [row] : []))});
                        }));
                    }
                }, stop.signal);
            `,
            resolveDir: process.cwd(),
        },
        bundle: true,
        write: false,
    });
    await page.addScriptTag({ content: result.outputFiles[0].text });
    const wait = (n) => page.waitForFunction((n) => globalThis.requests.length === n, n);
    const frames = () =>
        page.evaluate(
            () => new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)))
        );
    const reply = async (index, row) => {
        await page.evaluate(([i, r]) => globalThis.requests[i](r), [index, row]);
        await frames();
    };
    await wait(1);
    await reply(0, { ...draft, revision: 1, positionSec: 90 });
    assert.match(await page.locator("#first .bilirefill-badge").textContent(), /50%/);

    // 同页跨批新增同 BV 卡片，直接命中缓存，不发新请求。
    await page.evaluate((bvid) => {
        const a = globalThis.document.createElement("a");
        a.id = "second";
        a.href = "https://www.bilibili.com/video/" + bvid;
        a.innerHTML = '<img alt="封面">';
        globalThis.document.getElementById("app").append(a);
    }, key.bvid);
    await frames();
    assert.equal(await page.evaluate(() => globalThis.requests.length), 1);
    assert.match(await page.locator("#second .bilirefill-badge").textContent(), /50%/);

    // 收到变更通知后缓存立即失效，且过期响应不能覆盖更新后的缓存。
    await page.evaluate((k) => globalThis.notify(k), key);
    await wait(2);
    await page.evaluate((k) => globalThis.notify(k), key);
    await wait(3);
    await reply(2, { ...draft, revision: 3, positionSec: 36 });
    await reply(1, { ...draft, revision: 2, positionSec: 90 });
    assert.match(await page.locator("#second .bilirefill-badge").textContent(), /20%/);

    // 再次新增同 BV 卡片应读到 revision 3（20%），而非被过期响应回填的 50%。
    await page.evaluate((bvid) => {
        const a = globalThis.document.createElement("a");
        a.id = "third";
        a.href = "https://www.bilibili.com/video/" + bvid;
        a.innerHTML = '<img alt="封面">';
        globalThis.document.getElementById("app").append(a);
    }, key.bvid);
    await frames();
    assert.equal(await page.evaluate(() => globalThis.requests.length), 3);
    assert.match(await page.locator("#third .bilirefill-badge").textContent(), /20%/);

    await page.evaluate(() => globalThis.stopCards());
});

test("卡片异步脏队列、BFCache 过期响应、共享观察器换根、特殊卡片恢复与长列表局部回收", async (t) => {
    const browser = await chromium.launch({ channel });
    t.after(() => browser.close());
    const bundled = await build({
        stdin: {
            contents: `
                import {startCards} from "./src/content/cards";
                import {watchPlayer} from "./src/content/adapters/player";
                import {summarize} from "./src/shared/history";
                window.testApi = {startCards, watchPlayer, summarize};
            `,
            resolveDir: process.cwd(),
        },
        bundle: true,
        write: false,
    });
    const script = bundled.outputFiles[0].text;

    // 1) dirty 异步竞争 + BFCache 过期响应不得污染新缓存。
    const page1 = await browser.newPage();
    page1.setDefaultTimeout(3000);
    await page1.setContent(
        '<div id="app"><a id="c1" href="https://www.bilibili.com/video/' + key.bvid + '"><img alt="封面"></a></div>'
    );
    await page1.addScriptTag({ content: script });
    const res1 = await page1.evaluate(async (baseDraft) => {
        const { startCards, summarize } = globalThis.testApi;
        const stop = new globalThis.AbortController();
        const pending = [];
        startCards(
            {
                subscribe: () => () => {},
                getSummaries(keys) {
                    return new Promise((resolve) =>
                        pending.push((row) => resolve({ ok: true, data: keys.map((k) => summarize(k, row ? [row] : [])) }))
                    );
                },
            },
            stop.signal
        );
        const waitFrames = () =>
            new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
        await waitFrames();
        // 请求在途期间卡片发生 DOM 变动进入 dirty 队列，响应返回后仍应在下一帧复用摘要完成绘制。
        const link = globalThis.document.getElementById("c1");
        const extra = globalThis.document.createElement("span");
        extra.className = "cover";
        link.append(extra);
        await Promise.resolve();
        pending[0]({ ...baseDraft, revision: 1, positionSec: 90 });
        await waitFrames();
        const dirtyPainted = /50%/.test(link.querySelector(".bilirefill-badge")?.textContent ?? "");
        const dirtyRequests = pending.length;

        // pageshow.persisted 清空缓存后，旧请求迟到不得回填污染新缓存。
        globalThis.window.dispatchEvent(new globalThis.PageTransitionEvent("pageshow", { persisted: true }));
        await waitFrames();
        // 再触发一次 pageshow，使第 2 个请求成为 BFCache 前的过期在途请求，第 3 个为最新请求。
        globalThis.window.dispatchEvent(new globalThis.PageTransitionEvent("pageshow", { persisted: true }));
        await waitFrames();
        pending[2]({ ...baseDraft, revision: 3, positionSec: 36 });
        await waitFrames();
        pending[1]({ ...baseDraft, revision: 2, positionSec: 90 });
        await waitFrames();
        const c2 = globalThis.document.createElement("a");
        c2.id = "c2";
        c2.href = "https://www.bilibili.com/video/" + baseDraft.bvid;
        c2.innerHTML = '<img alt="封面">';
        globalThis.document.getElementById("app").append(c2);
        await waitFrames();
        const freshText = c2.querySelector(".bilirefill-badge")?.textContent ?? "";
        const totalRequests = pending.length;
        stop.abort();
        return { dirtyPainted, dirtyRequests, freshText, totalRequests };
    }, draft);
    assert.equal(res1.dirtyPainted, true);
    assert.equal(res1.dirtyRequests, 1);
    assert.match(res1.freshText, /20%/);
    assert.equal(res1.totalRequests, 3);
    await page1.close();

    // 2) 共享 MutationObserver 换根 + 特殊卡片移除内部链接恢复 + 长列表逐个回收不扫描存活卡片。
    const page2 = await browser.newPage();
    page2.setDefaultTimeout(3000);
    await page2.setContent('<div id="app"></div>');
    await page2.addScriptTag({ content: script });
    const res2 = await page2.evaluate(async (baseDraft) => {
        const { startCards, watchPlayer, summarize } = globalThis.testApi;
        const stop = new globalThis.AbortController();
        watchPlayer(() => {}, stop.signal);
        let notify;
        let queryCount = 0;
        startCards(
            {
                subscribe(_, listener) {
                    notify = listener;
                    return () => {};
                },
                async getSummaries(keys) {
                    queryCount++;
                    return {
                        ok: true,
                        data: keys.map((k) => summarize(k, [{ ...baseDraft, bvid: k.bvid, p: k.p ?? 1, revision: 1 }])),
                    };
                },
            },
            stop.signal
        );
        const waitFrames = () =>
            new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
        await waitFrames();
        const newApp = globalThis.document.createElement("div");
        newApp.id = "app";
        newApp.innerHTML =
            '<div class="bpx-docker-major"><div class="bpx-player-video-wrap"><video></video></div></div>' +
            '<a id="first" href="https://www.bilibili.com/video/BV1222222222"><div class="bili-cover-card__thumbnail"><img alt="封面"></div></a>' +
            '<div class="action-list-item-wrap" data-key="BV1555555555">' +
            '<a id="inner" href="https://www.bilibili.com/video/BV1555555555"><div class="bili-cover-card__thumbnail"><img alt="封面"></div></a>' +
            '<div class="action-list-item"><div class="cover"><img alt="封面"></div></div></div>' +
            '<div id="list"></div>';
        globalThis.document.getElementById("app").replaceWith(newApp);
        await waitFrames();
        const second = globalThis.document.createElement("a");
        second.id = "second";
        second.href = "https://www.bilibili.com/video/BV1333333333";
        second.innerHTML = '<div class="bili-cover-card__thumbnail"><img alt="封面"></div>';
        newApp.append(second);
        await waitFrames();
        const replacedFirst = !!newApp.querySelector("#first .bilirefill-mark");
        const replacedSecond = !!newApp.querySelector("#second .bilirefill-mark");

        // 移除特殊卡片内部链接后，父级仍应恢复角标。
        newApp.querySelector("#inner").remove();
        await waitFrames();
        const specialRecovered = !!newApp.querySelector(".action-list-item .cover .bilirefill-mark");

        // 500 张卡片逐个删除 50 张，不应触发 O(N²) 的根节点 contains() 扫描。
        const list = newApp.querySelector("#list");
        const frag = globalThis.document.createDocumentFragment();
        const wraps = [];
        for (let i = 0; i < 500; i++) {
            const wrap = globalThis.document.createElement("div");
            wrap.innerHTML =
                '<a href="https://www.bilibili.com/video/BV1' +
                String(i).padStart(9, "0") +
                '"><div class="bili-cover-card__thumbnail"><img alt="封面"></div></a>';
            wraps.push(wrap);
            frag.append(wrap);
        }
        list.append(frag);
        await waitFrames();
        let containsCalls = 0;
        const origContains = newApp.contains.bind(newApp);
        newApp.contains = (node) => {
            containsCalls++;
            return origContains(node);
        };
        for (let i = 0; i < 50; i++) {
            wraps[i].remove();
            await Promise.resolve();
        }
        // 已回收的 50 张卡片不再响应对应 BV 的变更通知。
        const queriesBeforeNotify = queryCount;
        for (let i = 0; i < 50; i++) {
            notify({ bvid: "BV1" + String(i).padStart(9, "0"), p: 1, operation: "save", revision: 2 });
        }
        await waitFrames();
        const queriesAfterRemovedNotify = queryCount - queriesBeforeNotify;
        stop.abort();
        return { replacedFirst, replacedSecond, specialRecovered, containsCalls, queriesAfterRemovedNotify };
    }, draft);
    assert.equal(res2.replacedFirst, true);
    assert.equal(res2.replacedSecond, true);
    assert.equal(res2.specialRecovered, true);
    assert.ok(res2.containsCalls <= 100);
    assert.equal(res2.queriesAfterRemovedNotify, 0);
    await page2.close();

    // 3) 历史页摘要缓存达到 1000 条上限时，查询显式分 P 淘汰旧 BV 聚合摘要后仍应正确绘制。
    const page3 = await browser.newPage();
    page3.setDefaultTimeout(5000);
    await page3.route("https://www.bilibili.com/account/history", (route) =>
        route.fulfill({ status: 200, contentType: "text/html", body: '<div id="app"></div>' })
    );
    await page3.goto("https://www.bilibili.com/account/history");
    await page3.addScriptTag({ content: script });
    const res3 = await page3.evaluate(async (baseDraft) => {
        const { startCards, summarize } = globalThis.testApi;
        const stop = new globalThis.AbortController();
        startCards(
            {
                subscribe: () => () => {},
                async getSummaries(keys) {
                    return {
                        ok: true,
                        data: keys.map((k) =>
                            summarize(k, [
                                { ...baseDraft, bvid: k.bvid, p: 1, revision: 1 },
                                { ...baseDraft, bvid: k.bvid, p: 2, revision: 1 },
                            ])
                        ),
                    };
                },
            },
            stop.signal
        );
        const waitFrames = () =>
            new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
        const app = globalThis.document.getElementById("app");
        const frag = globalThis.document.createDocumentFragment();
        for (let i = 0; i < 1000; i++) {
            const bvid = i === 0 ? "BV1999999999" : "BV18" + String(i).padStart(8, "0");
            const a = globalThis.document.createElement("a");
            a.href = "https://www.bilibili.com/video/" + bvid;
            a.innerHTML = '<div class="bili-cover-card__thumbnail"><img alt="封面"></div>';
            frag.append(a);
        }
        app.append(frag);
        await waitFrames();
        const p2 = globalThis.document.createElement("a");
        p2.id = "p2";
        p2.href = "https://www.bilibili.com/video/BV1999999999?p=2";
        p2.innerHTML = '<div class="bili-cover-card__thumbnail"><img alt="封面"></div>';
        app.append(p2);
        await waitFrames();
        const painted = !!p2.querySelector(".bilirefill-mark");
        stop.abort();
        return { painted };
    }, draft);
    assert.equal(res3.painted, true);
    await page3.close();

    // 4) fullBody 模式下先清空再移除容器、大批量特殊卡片混合清 class、特殊卡片逐个清 class 回收与嵌套特殊卡片均无泄漏且无 O(N²) 退化。
    const page4 = await browser.newPage();
    page4.setDefaultTimeout(5000);
    await page4.setContent('<div id="app"></div>');
    await page4.addScriptTag({ content: script });
    const cdp = await page4.context().newCDPSession(page4);
    await cdp.send("Performance.enable");
    const domNodes = async () => {
        await cdp.send("HeapProfiler.collectGarbage");
        const { metrics } = await cdp.send("Performance.getMetrics");
        const value = metrics.find((m) => m.name === "Nodes")?.value;
        assert.ok(typeof value === "number" && value > 0, `expected valid DOM Nodes metric, got ${value}`);
        return value;
    };
    await page4.evaluate((baseDraft) => {
        const { startCards, watchPlayer, summarize } = globalThis.testApi;
        const stop = new globalThis.AbortController();
        // 页面无主播放器，watchPlayer 保持 fullBody = true。
        watchPlayer(() => {}, stop.signal);
        globalThis.leakState = { queries: 0, notify: null, stop };
        startCards(
            {
                subscribe(_, listener) {
                    globalThis.leakState.notify = listener;
                    return () => {};
                },
                async getSummaries(keys) {
                    globalThis.leakState.queries += keys.length;
                    return {
                        ok: true,
                        data: keys.map((k) => summarize(k, [{ ...baseDraft, bvid: k.bvid, p: k.p ?? 1, revision: 1 }])),
                    };
                },
            },
            stop.signal
        );
    }, draft);
    const baselineNodes = await domNodes();
    for (let round = 0; round < 3; round++) {
        await page4.evaluate(async (r) => {
            const waitFrames = () =>
                new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
            const app = globalThis.document.getElementById("app");
            const container = globalThis.document.createElement("div");
            for (let i = 0; i < 200; i++) {
                const bvid = "BV1" + String(r * 1000 + i).padStart(9, "0");
                const card = globalThis.document.createElement("div");
                card.innerHTML =
                    '<a href="https://www.bilibili.com/video/' +
                    bvid +
                    '"><div class="bili-cover-card__thumbnail"><img alt="封面"></div></a>';
                container.append(card);
            }
            // 同批加入 80 张特殊卡片（超过 64），仅清除其中 1 张的 class 后整体删除容器。
            const specialBox = globalThis.document.createElement("div");
            for (let i = 0; i < 80; i++) {
                const bvid = "BV17" + String(r * 100 + i).padStart(8, "0");
                const item = globalThis.document.createElement("div");
                item.className = "action-list-item-wrap";
                item.dataset.key = bvid;
                item.innerHTML = '<div class="action-list-item"><div class="cover"><img alt="封面"></div></div>';
                specialBox.append(item);
            }
            // 再加入一组嵌套特殊卡片，整体移除外层。
            const nestedOuter = globalThis.document.createElement("div");
            nestedOuter.className = "action-list-item-wrap";
            nestedOuter.dataset.key = "BV16" + String(r * 10 + 1).padStart(8, "0");
            nestedOuter.innerHTML =
                '<div class="action-list-item"><div class="cover"><img alt="封面"></div></div>' +
                '<div class="action-list-item-wrap" data-key="BV16' +
                String(r * 10 + 2).padStart(8, "0") +
                '"><div class="action-list-item"><div class="cover"><img alt="封面"></div></div></div>';
            container.append(specialBox, nestedOuter);
            app.append(container);
            await waitFrames();
            specialBox.firstElementChild.className = "";
            specialBox.remove();
            nestedOuter.remove();
            container.replaceChildren();
            container.remove();
            await waitFrames();
        }, round);
    }
    const afterLeakTestNodes = await domNodes();

    // 200 张特殊卡片中 50 张清 class 后逐个移除外层容器，不应触发 O(N²) 根节点 contains() 扫描且彻底释放。
    const res4 = await page4.evaluate(async () => {
        const waitFrames = () =>
            new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
        const app = globalThis.document.getElementById("app");
        const specialList = globalThis.document.createElement("div");
        const wraps = [];
        for (let i = 0; i < 200; i++) {
            const wrap = globalThis.document.createElement("div");
            wrap.innerHTML =
                '<div class="action-list-item-wrap" data-key="BV15' +
                String(i).padStart(8, "0") +
                '"><div class="action-list-item"><div class="cover"><img alt="封面"></div></div></div>';
            wraps.push(wrap);
            specialList.append(wrap);
        }
        app.append(specialList);
        await waitFrames();
        let containsCalls = 0;
        const origContains = app.contains.bind(app);
        app.contains = (node) => {
            containsCalls++;
            return origContains(node);
        };
        for (let i = 0; i < 50; i++) {
            wraps[i].firstElementChild.className = "";
            wraps[i].remove();
            await Promise.resolve();
        }
        const beforeNotify = globalThis.leakState.queries;
        for (let i = 0; i < 50; i++) {
            globalThis.leakState.notify({ bvid: "BV15" + String(i).padStart(8, "0"), p: 1, operation: "save", revision: 2 });
        }
        specialList.remove();
        await waitFrames();
        globalThis.leakState.notify({ bvid: "BV1000000000", p: 1, operation: "save", revision: 2 });
        globalThis.leakState.notify({ bvid: "BV1700000000", p: 1, operation: "save", revision: 2 });
        globalThis.leakState.notify({ bvid: "BV1600000002", p: 1, operation: "save", revision: 2 });
        globalThis.window.dispatchEvent(new globalThis.PageTransitionEvent("pageshow", { persisted: true }));
        await waitFrames();
        const extraQueries = globalThis.leakState.queries - beforeNotify;
        globalThis.leakState.stop.abort();
        return { containsCalls, extraQueries };
    });
    const finalNodes = await domNodes();
    assert.ok(
        afterLeakTestNodes <= baselineNodes + 50,
        `expected DOM nodes near baseline (${baselineNodes}), got ${afterLeakTestNodes}`
    );
    assert.ok(finalNodes <= baselineNodes + 50, `expected final DOM nodes near baseline (${baselineNodes}), got ${finalNodes}`);
    assert.ok(res4.containsCalls <= 100, `expected O(removed) contains calls, got ${res4.containsCalls}`);
    assert.equal(res4.extraQueries, 0);
    await page4.close();
});

test("卡片查询返回同轮微任务中止不得重新绘制角标，正常绘制与绘制后中止均符合预期", async (t) => {
    const browser = await chromium.launch({ channel });
    t.after(() => browser.close());
    const bundled = await build({
        stdin: {
            contents: `
                import {startCards} from "./src/content/cards";
                import {summarize} from "./src/shared/history";
                window.testApi = {startCards, summarize};
            `,
            resolveDir: process.cwd(),
        },
        bundle: true,
        write: false,
    });
    const script = bundled.outputFiles[0].text;

    async function runScenario(mode) {
        const page = await browser.newPage();
        page.setDefaultTimeout(3000);
        try {
            await page.setContent(
                '<div id="app"><a id="c1" href="https://www.bilibili.com/video/' + key.bvid + '"><img alt="封面"></a></div>'
            );
            await page.addScriptTag({ content: script });
            return await page.evaluate(
                async ({ baseDraft, mode: scenario }) => {
                    const { startCards, summarize } = globalThis.testApi;
                    const stop = new globalThis.AbortController();
                    const pending = [];
                    startCards(
                        {
                            subscribe: () => () => {},
                            getSummaries(keys) {
                                return new Promise((resolve) =>
                                    pending.push((row) =>
                                        resolve({ ok: true, data: keys.map((k) => summarize(k, row ? [row] : [])) })
                                    )
                                );
                            },
                        },
                        stop.signal
                    );
                    const waitFrames = () =>
                        new Promise((resolve) =>
                            globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))
                        );
                    await waitFrames();
                    if (scenario === "abort-before") {
                        stop.abort();
                        pending[0]({ ...baseDraft, revision: 1, positionSec: 90 });
                        await waitFrames();
                        return { after: globalThis.document.querySelectorAll(".bilirefill-mark").length };
                    }
                    if (scenario === "abort-same-microtask") {
                        pending[0]({ ...baseDraft, revision: 1, positionSec: 90 });
                        globalThis.queueMicrotask(() => stop.abort());
                        await waitFrames();
                        return { after: globalThis.document.querySelectorAll(".bilirefill-mark").length };
                    }
                    pending[0]({ ...baseDraft, revision: 1, positionSec: 90 });
                    await waitFrames();
                    const painted = globalThis.document.querySelectorAll(".bilirefill-mark").length;
                    stop.abort();
                    await waitFrames();
                    return { painted, after: globalThis.document.querySelectorAll(".bilirefill-mark").length };
                },
                { baseDraft: draft, mode }
            );
        } finally {
            await page.close();
        }
    }

    const normal = await runScenario("normal");
    assert.equal(normal.painted, 1);
    assert.equal(normal.after, 0);

    const before = await runScenario("abort-before");
    assert.equal(before.after, 0);

    const sameMicrotask = await runScenario("abort-same-microtask");
    assert.equal(sameMicrotask.after, 0);
});

async function drillRows(a) {
    return a.evaluate(
        () =>
            new Promise((resolve, reject) => {
                const request = globalThis.indexedDB.open("bilirefill-history");
                request.onerror = () => reject(request.error);
                request.onsuccess = () => {
                    const db = request.result;
                    const q = db.transaction("records").objectStore("records").getAll();
                    q.onsuccess = () =>
                        resolve(
                            q.result.map((row) => {
                                delete row.operationId;
                                return row;
                            })
                        );
                    q.onerror = () => reject(q.error);
                    db.close();
                };
            })
    );
}
async function verifyResumedPlayer(b) {
    await b.context.setOffline(true);
    await b.context.addInitScript(mockPlayer);
    await b.context.route(/^https?:/, (route) =>
        new URL(route.request().url()).hostname === "www.bilibili.com"
            ? route.fulfill({ path: "tests/fixtures/video.html", contentType: "text/html" })
            : route.abort()
    );
    const video = await b.context.newPage();
    video.setDefaultTimeout(6500);
    await video.goto("https://www.bilibili.com/video/" + key.bvid + "/?p=2");
    await loadMedia(video);
    await video.getByRole("button", { name: "续播 01:30 · 50%" }).click();
    await video.waitForFunction(() => {
        const media = globalThis.document.querySelector("video");
        return !media.paused && media.currentTime >= 90 && media.currentTime < 93;
    });
}

async function backupState(a) {
    return a.evaluate(
        () =>
            new Promise((resolve, reject) => {
                const open = globalThis.indexedDB.open("bilirefill-webdav");
                open.onerror = () => reject(open.error);
                open.onsuccess = () => {
                    const db = open.result;
                    const tx = db.transaction("state");
                    const state = tx.objectStore("state");
                    const settings = state.get("settings");
                    const pending = state.get("pending");
                    const frozen = state.getKey("snapshot");
                    tx.oncomplete = () =>
                        resolve({
                            ...settings.result,
                            pending: pending.result,
                            hasUpload: !!frozen.result,
                        });
                    tx.onabort = () => reject(tx.error);
                    db.close();
                };
            })
    );
}
async function credentialState(a, tamper = false) {
    return a.evaluate(
        (tamper) =>
            new Promise((resolve, reject) => {
                const open = globalThis.indexedDB.open("bilirefill-webdav");
                open.onerror = () => reject(open.error);
                open.onsuccess = () => {
                    const db = open.result;
                    const tx = db.transaction("state", tamper ? "readwrite" : "readonly");
                    const store = tx.objectStore("state");
                    const request = store.get("credential");
                    request.onsuccess = () => {
                        if (tamper) {
                            const credential = request.result;
                            new Uint8Array(credential.ciphertext)[0] ^= 1;
                            store.put(credential, "credential");
                        }
                    };
                    tx.oncomplete = () => {
                        const c = request.result;
                        resolve(
                            c && {
                                algorithm: c.key.algorithm.name,
                                length: c.key.algorithm.length,
                                extractable: c.key.extractable,
                                iv: c.iv.length,
                                size: c.ciphertext.byteLength,
                            }
                        );
                    };
                    tx.onabort = () => reject(tx.error);
                    db.close();
                };
            }),
        tamper
    );
}

async function wakeBackup(a) {
    await a.evaluate(() => globalThis.chrome.alarms.create("bilirefill-webdav", { when: Date.now() + 100 }));
}
function requestBackup(page, configuration, automatic) {
    return page.evaluate((message) => globalThis.chrome.runtime.sendMessage(message), {
        type: "WEBDAV_BACKUP",
        configuration,
        automatic,
    });
}
function setBackupTime(worker, time) {
    return worker.evaluate((now) => {
        Date.now = () => now;
    }, time);
}
async function waitForBackup(a, accept) {
    for (let i = 0; i < 200; i++) {
        const state = await backupState(a);
        if (accept(state)) {
            return state;
        }
        await delay(50);
    }
    assert.fail("等待备份状态超时");
}
async function saveBackupCreator(page, playbackRate) {
    return page.evaluate(async (rate) => {
        const { storage, runtime } = globalThis.chrome;
        await storage.local.set({ rememberCreator: true, rememberAISubtitle: true });
        const creator = { type: "UPDATE_CREATOR", mid: 12345, name: "备份测试" };
        for (const change of [{ playbackRate: rate }, { aiSubtitle: true }]) {
            const reply = await runtime.sendMessage({ ...creator, change });
            if (!reply.ok) {
                throw Error(reply.error.message);
            }
        }
        return (await runtime.sendMessage({ type: "GET_CREATOR", mid: creator.mid })).data;
    }, playbackRate);
}

test("WebDAV 加密记忆后重启浏览器，无需打开管理页即可自动备份新记录", async (t) => {
    const { init, files } = davFixture(t);
    const { a, p, click, restart } = await init();
    await p.fill("#interval-days", "1");
    await p.check("#remember");
    await click("#save");
    const initial = await backupState(a);
    assert.ok(initial.remember && !initial.lastSuccess && !("password" in initial));
    assert.deepEqual(await credentialState(a), { algorithm: "AES-GCM", length: 256, extractable: false, iv: 12, size: 20 });
    assert.deepEqual(await a.evaluate((id) => globalThis.chrome.storage.session.get(id), initial.secretKey), {});
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    const reopened = await restart();
    const done = await waitForBackup(reopened, (s) => s.lastSuccess && !s.pending);
    assert.equal(done.secretKey, initial.secretKey);
    const wakeKey = "bilirefill:webdavWakeCheckedAt";
    const wake = await reopened.evaluate((key) => globalThis.chrome.storage.session.get(key), wakeKey);
    assert.ok(Number.isSafeInteger(wake[wakeKey]) && wake[wakeKey] > 0);
    assert.ok(!("password" in done));
    const body = [...files.keys()].find((path) => path.endsWith(".json.gz"));
    const data = JSON.parse(gunzipSync(files.get(body)));
    assert.equal(data.history.records[0].bvid, draft.bvid);
    assert.doesNotMatch(JSON.stringify(data), /credential|ciphertext|secretKey|password|dav\.example\.test/);
});

test("WebDAV 首次刷新列表遇到损坏密文时展开配置并同步锁定，服务器错误不锁定", async (t) => {
    const { init, setFault, writes } = davFixture(t);
    const { a, p, click, context } = await init();
    await p.check("#remember");
    await click("#save");
    const other = await context.newPage();
    other.setDefaultTimeout(4500);
    await other.goto(p.url());
    await other.locator("#refresh").waitFor();
    setFault(503);
    await p.click("#refresh");
    await p.getByText(/HTTP 503/).waitFor();
    assert.equal((await backupState(a)).error, undefined);
    assert.equal(await p.locator("#config").evaluate((el) => el.open), false);

    setFault(0);
    await credentialState(a, true);
    await p.click("#refresh");
    await p.locator("#feedback .error").filter({ hasText: "无法解密" }).waitFor();
    for (const page of [p, other]) {
        await page.getByText("等待解锁", { exact: true }).waitFor();
        assert.ok(await page.isVisible("#password"));
        assert.ok(await page.isHidden("#refresh"));
        assert.ok(await page.isHidden("#now"));
    }
    assert.match((await backupState(a)).error, /无法解密/);
    assert.equal(writes.length, 0);
    await p.fill("#password", "pass");
    await click("#save");
    await click("#refresh");
    await other.locator("#refresh").waitFor();
    assert.equal((await backupState(a)).error, undefined);
});

test("WebDAV 密文损坏停止上传，重新输入后可切换会话模式、重新记住和断开", async (t) => {
    const { init, writes } = davFixture(t);
    const { a, p, click } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await p.check("#remember");
    await click("#save");
    await credentialState(a, true);
    const failure = await requestBackup(p, (await backupState(a)).secretKey, false);
    assert.equal(failure.ok, false);
    assert.match(failure.message, /重新输入/);
    assert.equal(writes.length, 0);
    await p.getByText("等待解锁", { exact: true }).waitFor();
    await p.fill("#password", "pass");
    await p.uncheck("#remember");
    await click("#save");
    const session = await backupState(a);
    assert.equal(await credentialState(a), undefined);
    assert.ok(!session.remember && !("password" in session));
    await click("#now");
    await p.locator("#config").evaluate((el) => (el.open = true));
    await p.check("#remember");
    await click("#save");
    assert.ok(await credentialState(a));
    assert.deepEqual(await a.evaluate((id) => globalThis.chrome.storage.session.get(id), session.secretKey), {});
    await p.locator("#config").evaluate((el) => (el.open = true));
    await click("#forget");
    assert.equal(await credentialState(a), undefined);
    assert.ok(!(await backupState(a)).secretKey);
});

test("WebDAV 空库、成功、上传失败和清理失败均释放锁，立即重试与到期调度互不阻塞", async (t) => {
    const { init, files, setFault, writes } = davFixture(t);
    const { a, p, worker, click } = await init();
    const unlocked = () => backupState(a);
    const markers = () => [...files.keys()].filter((v) => v.endsWith(".manifest.json"));
    await p.fill("#interval-days", "1");
    await p.fill("#keep-count", "1");
    await click("#save");
    const empty = await unlocked();
    assert.ok(!empty.pending && !empty.lastSuccess);
    assert.equal(writes.length, 0);
    const auto = () => requestBackup(p, empty.secretKey, true);
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    assert.ok((await auto()).ok);
    const first = await unlocked();
    assert.ok(first.lastSuccess && !first.pending);
    const previous = markers();
    assert.equal(previous.length, 1);
    const writeCount = writes.length;
    await setBackupTime(worker, first.lastSuccess + 3600000);
    assert.ok((await auto()).ok);
    assert.equal(writes.length, writeCount);
    assert.deepEqual(await unlocked(), first);
    await setBackupTime(worker, first.lastSuccess + 86400001);
    setFault((method) => (method === "PUT" ? 507 : false));
    const failed = await auto();
    assert.equal(failed.ok, false);
    assert.match(failed.message, /空间不足/);
    const interrupted = await unlocked();
    assert.ok(interrupted.hasUpload && interrupted.pending);
    assert.equal(interrupted.lastSuccess, first.lastSuccess);
    assert.deepEqual(markers(), previous);
    setFault((method) => (method === "DELETE" ? 503 : false));
    const retry = await auto();
    assert.ok(retry.ok);
    assert.match(retry.message, /清理旧版本失败/);
    const recovered = await unlocked();
    assert.equal(recovered.lastSuccess, first.lastSuccess + 86400001);
    assert.ok(!recovered.hasUpload && !recovered.pending);
    assert.equal(markers().length, 2);
    assert.ok(markers()[1].includes(interrupted.pending.meta.id));
    setFault(0);
    await setBackupTime(worker, recovered.lastSuccess + 1);
    await click("#now");
    const done = await unlocked();
    assert.equal(done.lastSuccess, recovered.lastSuccess + 1);
    assert.ok(!done.error && !done.pending);
    assert.equal(markers().length, 1);
    assert.equal((await a.evaluate(() => globalThis.chrome.alarms.get("bilirefill-webdav"))).periodInMinutes, 60);
});

for (const reset of ["更换目录", "断开重配"]) {
    test("WebDAV 中断后" + reset + "放弃旧断点，原任务的锁不阻止新配置首次备份", async (t) => {
        const { init, files, setFault } = davFixture(t, "interrupt");
        files.set("/new/", null);
        const { a, p, click, context, worker } = await init();
        await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
        await p.fill("#interval-days", "1");
        setFault((method, path) => (method === "PUT" && path.endsWith(".gz") ? "lost" : false));
        await p.click("#save");
        const first = await waitForBackup(a, (s) => s.pending && [...files.keys()].some((path) => path.endsWith(".gz")));
        assert.ok(first.hasUpload);
        await stopWorker(context, a, worker.url());
        await p.locator("main:not([inert])").waitFor();
        setFault(0);
        await p.click("#config summary");
        if (reset === "断开重配") {
            // 测试副本固定授予模拟站点的主机权限，不能像正式版的可选权限一样移除。
            await p.evaluate(() => {
                globalThis.chrome.permissions.remove = async () => true;
            });
            await click("#forget");
            const cleared = await backupState(a);
            assert.ok(!cleared.secretKey && !cleared.pending && !cleared.hasUpload);
            await p.fill("#device", "Laptop");
            await p.fill("#user", "demo");
            await p.fill("#interval-days", "1");
        }
        await p.fill("#address", "https://dav.example.test/new/");
        await p.fill("#password", "pass");
        await click("#save");
        const done = await backupState(a);
        assert.ok(done.lastSuccess && !done.pending && !done.hasUpload);
        assert.equal([...files.keys()].filter((v) => v.startsWith("/new/") && v.endsWith(".manifest.json")).length, 1);
    });
}

test("WebDAV 进行中拒绝并发请求，后台停止释放 Web Lock 后可立即续传", { timeout: 15000 }, async (t) => {
    const { init, setFault, writes } = davFixture(t, "interrupt");
    const { p, a, context, worker } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await p.fill("#interval-days", "1");
    setFault((method, path) => (method === "PUT" && path.endsWith(".gz") ? "lost" : false));
    await p.click("#save");
    const started = await waitForBackup(a, (s) => s.pending && writes.some((path) => path.endsWith(".gz")));
    setFault(0);
    for (const automatic of [true, false]) {
        const result = await requestBackup(p, started.secretKey, automatic);
        assert.equal(result.ok, false);
        assert.match(result.message, /正在备份、删除或修改配置/);
        assert.deepEqual(await backupState(a), started);
    }
    await stopWorker(context, a, worker.url());
    const stale = await requestBackup(p, "old-configuration", false);
    assert.equal(stale.ok, false);
    assert.match(stale.message, /配置已改变/);
    assert.deepEqual(await backupState(a), started);
    const resumed = await requestBackup(p, started.secretKey, false);
    assert.equal(resumed.ok, true);
    assert.match(resumed.message, /已完成上次中断/);
    const done = await backupState(a);
    assert.ok(done.lastSuccess && !done.pending && !done.hasUpload);
    assert.equal(writes.filter((path) => path.endsWith(".gz")).length, 1);
    assert.equal(writes.filter((path) => path.endsWith(started.pending.meta.id + ".manifest.json")).length, 1);
});

for (const change of ["更换目录", "离线关闭自动备份"]) {
    test("WebDAV 旧保存请求迟到时不能覆盖另一页的" + change, async (t) => {
        const { init, files, writes } = davFixture(t);
        const { a, p, click, context } = await init();
        const disable = change === "离线关闭自动备份";
        files.set("/other/", null);
        await p.fill("#interval-days", disable ? "1" : "0");
        await click("#save");
        await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
        const other = await context.newPage();
        other.setDefaultTimeout(5000);
        await other.goto(p.url());
        await other.locator("#now").waitFor();
        await other.click("#config summary");
        await p.click("#config summary");
        await p.fill("#interval-days", "1");
        await p.check("#remember");
        await p.evaluate(() => {
            const fetch = globalThis.fetch;
            globalThis.fetch = async (...args) => {
                const reply = await fetch(...args);
                await new Promise((resolve) => {
                    globalThis.releaseValidation = resolve;
                });
                return reply;
            };
        });
        await p.click("#save");
        await p.waitForFunction(() => !!globalThis.releaseValidation);
        if (disable) {
            await other.fill("#interval-days", "0");
        } else {
            await other.fill("#address", "https://dav.example.test/other/");
            await other.fill("#password", "pass");
        }
        await other.click("#save");
        await other.locator("main:not([inert])").waitFor();
        const latest = await backupState(a);
        assert.equal(latest.address, disable ? "https://dav.example.test/dav/" : "https://dav.example.test/other/");
        assert.equal(latest.intervalDays, 0);
        await p.waitForFunction(() => globalThis.document.querySelector("#interval-days").value === "0");
        await p.evaluate(() => globalThis.releaseValidation());
        await p.getByText(/配置已改变，请刷新/).waitFor();
        assert.deepEqual(await backupState(a), latest);
        assert.ok(!latest.remember && !("password" in latest));
        assert.equal(await credentialState(a), undefined);
        assert.equal(writes.length, 0);
        assert.ok(!(await a.evaluate(() => globalThis.chrome.alarms.get("bilirefill-webdav"))));
    });
}

test("WebDAV 自定义间隔和保留数量独立生效，0 可分别关闭自动备份和清理", async (t) => {
    const { init, files } = davFixture(t);
    const { a, p, click, worker } = await init();
    const markers = () => [...files.keys()].filter((k) => k.endsWith(".manifest.json"));
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    assert.equal(await p.inputValue("#interval-days"), "0");
    assert.equal(await p.inputValue("#keep-count"), "7");
    for (const [field, value] of [
        ["#interval-days", ""],
        ["#interval-days", "-1"],
        ["#keep-count", "1.5"],
    ]) {
        await p.fill(field, value);
        await p.click("#save");
        await p.locator("#feedback .error").waitFor();
        assert.ok(!(await backupState(a)).secretKey);
        await p.fill(field, "0");
    }
    await p.fill("#interval-days", "3");
    await p.fill("#keep-count", "0");
    await click("#save");
    const { lastSuccess } = await backupState(a);
    assert.equal(markers().length, 1);
    await p.reload();
    await p.locator("#now").waitFor();
    assert.equal(await p.inputValue("#interval-days"), "3");
    assert.equal(await p.inputValue("#keep-count"), "0");
    const due = lastSuccess + 3 * 86400000;
    assert.equal(await p.innerText("#next"), await p.evaluate((n) => new Date(n).toLocaleString(), due));
    await worker.evaluate((time) => {
        const now = Date.now;
        const offset = time - now();
        Date.now = () => now() + offset;
    }, lastSuccess + 86400001);
    await p.click("#config summary");
    await click("#save");
    assert.equal(markers().length, 1);
    for (let i = 0; i < 7; i++) {
        await click("#now");
    }
    assert.equal(markers().length, 8);
    await p.click("#config summary");
    await p.fill("#interval-days", "0");
    await p.fill("#keep-count", "2");
    await click("#save");
    assert.equal(await p.innerText("#next"), "—");
    assert.equal(markers().length, 8);
    const newest = markers().at(-1);
    await click("#now");
    assert.equal(markers().length, 2);
    assert.equal(markers()[0], newest);
});

test("WebDAV 自动备份保留已删除的分 P，远程列表只显示声明有效记录统计的清单", async (t) => {
    const { init, files, setFault, writes } = davFixture(t);
    const { a, p, click } = await init();
    await a.evaluate((k) => globalThis.client.deletePart(k, 0), key);
    await p.fill("#interval-days", "1");
    await click("#save");
    const path = [...files.keys()].find((k) => k.endsWith(".manifest.json"));
    const meta = JSON.parse(files.get(path));
    assert.equal(meta.records, 0);
    assert.equal(meta.countScope, "visible");
    const body = path.replace(".manifest.json", ".json.gz");
    assert.equal(JSON.parse(gunzipSync(files.get(body))).history.records[0].status, "deleted");
    await click("#refresh");
    assert.match(await p.innerText("#versions"), /0 条记录/);
    const before = writes.length;
    delete meta.countScope;
    meta.records = 1;
    files.set(path, Buffer.from(JSON.stringify(meta)));
    let reads = 0;
    setFault((method, name) => {
        if (method === "GET" && name === body) {
            reads++;
        }
        return false;
    });
    await click("#refresh");
    assert.equal(reads, 0);
    assert.equal(await p.locator("#versions button").count(), 0);
    assert.equal(writes.length, before);
});

test("WebDAV 只有自定义设置也能备份，单独恢复前复核本机设置并保留服务器配置", async (t) => {
    const { init } = davFixture(t);
    const { a, p, click } = await init();
    await a.evaluate(() => globalThis.chrome.storage.local.set({ "bilirefill:badgeTheme": "strawberry", unrelated: "ignored" }));
    await p.fill("#interval-days", "1");
    await p.check("#remember");
    await click("#save");
    const remote = await backupState(a);
    assert.ok(remote.lastSuccess);
    await click("#refresh");
    assert.match(await p.innerText("#versions"), /0 条记录（含扩展设置）/);
    const [download] = await Promise.all([p.waitForEvent("download"), click("#versions button")]);
    const buffer = await readFile(await download.path());
    const data = JSON.parse(gunzipSync(buffer));
    assert.deepEqual(data.settings, {
        "bilirefill:badgeTheme": "strawberry",
        "bilirefill:colorScheme": "system",
        "bilirefill:showProgress": true,
        "bilirefill:historyPanelPosition": null,
        rememberCreator: false,
        rememberAISubtitle: false,
        defaultPlaybackRate: 1,
    });
    assert.deepEqual(Object.keys(data).sort(), ["exportedAt", "format", "history", "settings", "up", "version"]);
    await a.evaluate(() => globalThis.chrome.storage.local.set({ "bilirefill:badgeTheme": "classic", unrelated: "kept" }));
    await p.goto(new URL("transfer.html", p.url()).href);
    await p.locator("#file").setInputFiles({ name: "backup.json.gz", mimeType: "application/gzip", buffer });
    await p.uncheck('#scope input[value="history"]');
    await p.uncheck('#scope input[value="up"]');
    await p.locator("#apply:enabled").waitFor();
    await a.evaluate(() => globalThis.chrome.storage.local.set({ "bilirefill:showProgress": false }));
    await p.click("#apply");
    await p.getByText(/扩展设置已更改，请重新预检/).waitFor();
    await p.click("#retry");
    await p.click("#apply");
    await p.getByText(/导入完成，实际写入 1 条/).waitFor();
    const saved = await a.evaluate(() => globalThis.chrome.storage.local.get(null));
    assert.equal(saved["bilirefill:badgeTheme"], "strawberry");
    assert.equal(saved["bilirefill:showProgress"], true);
    assert.equal(saved.unrelated, "kept");
    assert.deepEqual(await backupState(a), remote);
    await p.click("#retry");
    await p.getByText(/预检完成，待写入 0 条/).waitFor();
});

test("WebDAV 仅有 UP 主偏好也触发自动备份，下载后可只恢复偏好", async (t) => {
    const { init, files } = davFixture(t);
    const first = await init();
    const pref = await saveBackupCreator(first.a, 1.5);
    assert.equal(pref.aiSubtitle, true);
    await first.a.evaluate(() => globalThis.chrome.storage.local.set({ rememberCreator: false }));
    await first.p.fill("#interval-days", "1");
    await first.click("#save");
    await waitForBackup(first.a, (s) => s.lastSuccess && !s.pending);
    const marker = [...files.keys()].find((k) => k.endsWith(".manifest.json"));
    assert.equal(JSON.parse(files.get(marker)).records, 1);
    const fresh = await init();
    await fresh.click("#save");
    await fresh.click("#refresh");
    const [download] = await Promise.all([fresh.p.waitForEvent("download"), fresh.click("#versions button")]);
    const buffer = await readFile(await download.path());
    const data = JSON.parse(gunzipSync(buffer));
    assert.deepEqual(data.history.records, []);
    assert.deepEqual(data.up.records, [pref]);
    await fresh.p.goto(new URL("transfer.html", fresh.p.url()).href);
    await fresh.p.locator("#file").setInputFiles({ name: "backup.json.gz", mimeType: "application/gzip", buffer });
    await fresh.p.uncheck('#scope input[value="history"]');
    await fresh.p.uncheck('#scope input[value="settings"]');
    await fresh.p.locator("#apply:enabled").waitFor();
    await fresh.p.click("#apply");
    await fresh.p.getByText(/导入完成，实际写入 1 条/).waitFor();
    assert.deepEqual(await fresh.a.evaluate(() => globalThis.chrome.storage.local.get("rememberAISubtitle")), {});
    assert.deepEqual(
        await fresh.a.evaluate(
            async () => (await globalThis.chrome.runtime.sendMessage({ type: "GET_CREATOR", mid: 12345 })).data
        ),
        pref
    );
});

test("WebDAV 浏览器关闭时第二片已到达，重开解锁续传原快照，下载后手动确认导入", async (t) => {
    const { init, files, setFault, writes } = davFixture(t, "interrupt");
    const first = await init();
    await first.a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await first.a.evaluate((k) => globalThis.client.deletePart(k, 0), { ...key, p: 3 });
    // 使用难压缩的短批数据跨过 1 MiB，避免依赖旧版按条数分片。
    const titles = Array.from({ length: 48 }, () => randomBytes(30000).toString("base64"));
    await first.a.evaluate(
        async ([row, titles]) => {
            for (const [i, title] of titles.entries()) {
                const result = await globalThis.client.savePart({ ...row, bvid: "BV" + String(i).padStart(10, "0"), title }, 0);
                if (!result.ok) {
                    throw Error(result.error.message);
                }
            }
        },
        [draft, titles]
    );
    const expected = await drillRows(first.a);
    const pref = await saveBackupCreator(first.a, 1.5);
    const settings = {
        "bilirefill:showProgress": false,
        "bilirefill:badgeTheme": "sky-soda",
        "bilirefill:colorScheme": "light",
        "bilirefill:historyPanelPosition": { left: 55, top: 30 },
        rememberCreator: true,
        defaultPlaybackRate: 1.25,
        rememberAISubtitle: true,
    };
    await first.a.evaluate((values) => globalThis.chrome.storage.local.set(values), settings);
    await first.click("#test");
    await first.p.fill("#interval-days", "1");
    setFault((method, path) => (method === "PUT" && path.endsWith(".json.gz.002") ? "lost" : false));
    await first.p.click("#save");
    const interrupted = await waitForBackup(
        first.a,
        (s) => s.pending?.next === 1 && writes.some((path) => path.endsWith(".json.gz.002"))
    );
    assert.ok(interrupted.hasUpload && !interrupted.lastSuccess);
    assert.equal(interrupted.pending.meta.parts, 2);
    assert.equal(interrupted.pending.meta.records, 50);
    await first.a.evaluate(() => globalThis.chrome.storage.local.set({ "bilirefill:badgeTheme": "classic" }));
    assert.equal((await saveBackupCreator(first.a, 2)).playbackRate, 2);
    assert.ok(!writes.some((path) => path.endsWith(".manifest.json")));
    assert.ok(
        (await first.a.evaluate((row) => globalThis.client.savePart(row, 1), { ...draft, updatedAt: 2000, positionSec: 132 })).ok
    );
    setFault(0);
    const second = await init(await first.restart());
    // 浏览器重启后 Web Lock 已释放，重新输入会话密码保存即可立即复用原断点续传。
    await second.click("#save");
    const finished = await waitForBackup(second.a, (s) => s.lastSuccess && !s.pending);
    assert.ok(!finished.hasUpload);
    assert.equal(writes.filter((path) => path.includes(".json.gz.")).length, 2);
    assert.equal(writes.filter((path) => path.endsWith(".manifest.json")).length, 1);
    assert.ok([...files.keys()].some((path) => path.endsWith(interrupted.pending.meta.id + ".manifest.json")));
    assert.equal((await second.a.evaluate((k) => globalThis.client.getPart(k), key)).data.record.positionSec, 132);
    const writesBefore = writes.length;
    const fresh = await init();
    await fresh.click("#save");
    await fresh.click("#refresh");
    assert.match(await fresh.p.innerText("#versions"), /50 条记录/);
    const [download] = await Promise.all([fresh.p.waitForEvent("download"), fresh.click("#versions button")]);
    assert.match(download.suggestedFilename(), /\.json\.gz$/);
    const buffer = await readFile(await download.path());
    assert.deepEqual(JSON.parse(gunzipSync(buffer)), {
        format: "bilirefill",
        version: 1,
        exportedAt: interrupted.pending.meta.createdAt,
        settings,
        history: { records: expected },
        up: { records: [pref] },
    });
    await fresh.p.goto(new URL("transfer.html", fresh.p.url()).href);
    await fresh.p.locator("#file").setInputFiles({ name: "backup.json.gz", mimeType: "application/gzip", buffer });
    await fresh.p.locator("#apply:enabled").waitFor();
    const picker = fresh.p.locator("#file");
    const extensions = (await picker.getAttribute("accept")).split(",");
    assert.ok([".001", ".002", ".003", ".032"].every((suffix) => extensions.includes(suffix)));
    const parts = writes
        .filter((path) => path.includes(".json.gz."))
        .map((path) => ({
            name: path.split("/").at(-1),
            mimeType: "application/octet-stream",
            buffer: files.get(path),
        }));
    await picker.setInputFiles(parts[0]);
    await fresh.p.getByText(/请一次选齐同一份 WebDAV 备份的所有分卷/).waitFor();
    assert.ok(await fresh.p.locator("#apply").isDisabled());
    await picker.setInputFiles(parts.reverse());
    await fresh.p.getByText(/\.json\.gz（2 卷）/).waitFor();
    const readSettings = () => fresh.a.evaluate((keys) => globalThis.chrome.storage.local.get(keys), Object.keys(settings));
    const remote = await backupState(fresh.a);
    await fresh.a.evaluate(() => globalThis.chrome.storage.local.set({ defaultPlaybackRate: 1.5 }));
    await fresh.p.uncheck('#scope input[value="settings"]');
    await fresh.p.locator("#apply:enabled").waitFor();
    assert.ok(await fresh.p.locator("#settings-rule").isHidden());
    await fresh.p.check('#scope input[value="settings"]');
    await fresh.p.locator("#apply:enabled").waitFor();
    assert.deepEqual(await readSettings(), { defaultPlaybackRate: 1.5 });
    assert.match(await fresh.p.innerText("#settings-rule"), /1.25×/);
    assert.equal((await fresh.a.evaluate((k) => globalThis.client.getPart(k), key)).data.revision, 0);
    await fresh.p.click("#apply");
    await fresh.p.getByText(/导入完成，实际写入 51 条/).waitFor();
    assert.deepEqual(await readSettings(), settings);
    assert.deepEqual(await backupState(fresh.a), remote);
    assert.deepEqual(await drillRows(fresh.a), expected);
    assert.deepEqual(
        await fresh.a.evaluate(
            async () => (await globalThis.chrome.runtime.sendMessage({ type: "GET_CREATOR", mid: 12345 })).data
        ),
        pref
    );
    assert.equal(writes.length, writesBefore);
    await verifyResumedPlayer(fresh);
});
async function threePartHistory(a) {
    const titles = Array.from({ length: 83 }, () => randomBytes(30000).toString("base64"));
    await a.evaluate(
        async ([row, titles]) => {
            for (const [i, title] of titles.entries()) {
                const r = await globalThis.client.savePart({ ...row, p: i + 1, title }, 0);
                if (!r.ok) {
                    throw Error(r.error.message);
                }
            }
        },
        [draft, titles]
    );
    return titles;
}

test("WebDAV 最终清单回读和补传应答前连续两次中断，重启后台后立即自动修复原快照", { timeout: 45000 }, async (t) => {
    const { init, files, setFault, writes } = davFixture(t, "interrupt");
    const { a, p, context, worker } = await init();
    await threePartHistory(a);
    const rows = await drillRows(a);
    const pref = await saveBackupCreator(a, 1.5);
    const url = worker.url();
    await p.fill("#interval-days", "1");
    await p.check("#remember");
    let verifying = false;
    setFault((method, path) => {
        if (method === "GET" && path.endsWith(".manifest.json")) {
            verifying = true;
            return "lost";
        }
        return false;
    });
    await p.click("#save");
    const first = await waitForBackup(a, (s) => s.pending?.next === 3 && verifying);
    const { pending } = first;
    const prefix = "/dav/BiliRefill-DEV/PC/" + pending.meta.id;
    const paths = ["001", "002", "003"].map((n) => prefix + ".json.gz." + n);
    const marker = prefix + ".manifest.json";
    const original = paths.map((path) => files.get(path));
    assert.deepEqual(JSON.parse(files.get(marker)), pending.meta);
    assert.equal(pending.meta.parts, 3);
    assert.equal(rows.length, 83);

    assert.ok(first.hasUpload && !first.lastSuccess);
    await stopWorker(context, a, url);
    files.delete(paths[0]);
    const corrupt = Buffer.from(original[1]);
    corrupt[0] ^= 1;
    files.set(paths[1], corrupt);
    const change = await a.evaluate((row) => globalThis.client.savePart(row, 1), { ...draft, updatedAt: 2000, positionSec: 132 });
    assert.ok(change.ok);
    assert.equal((await saveBackupCreator(a, 2)).playbackRate, 2);
    setFault((method, path) => (method === "PUT" && path === paths[0] ? "lost" : false));
    await wakeBackup(a);
    const second = await waitForBackup(a, (s) => s.pending?.next === 3 && files.has(paths[0]));
    assert.deepEqual(second.pending, pending);
    assert.deepEqual(files.get(paths[0]), original[0]);
    assert.deepEqual(files.get(paths[1]), corrupt);
    await stopWorker(context, a, url);
    setFault(0);
    await wakeBackup(a);
    const done = await waitForBackup(a, (s) => s.lastSuccess && !s.pending);
    assert.ok(!done.hasUpload && !done.error);
    assert.deepEqual(
        writes.filter((path) => path.endsWith(".manifest.json")),
        [marker]
    );
    assert.deepEqual(
        writes.filter((path) => path.includes(".json.gz.")),
        [...paths, paths[0], paths[1]]
    );
    const restored = Buffer.concat(paths.map((path) => files.get(path)));
    assert.equal(createHash("sha256").update(restored).digest("hex"), pending.meta.sha256);
    const data = JSON.parse(gunzipSync(restored));
    assert.deepEqual(data.history.records, rows);
    assert.deepEqual(data.up.records, [pref]);
    assert.equal((await drillRows(a))[1].positionSec, 132);
    assert.equal((await a.evaluate(() => globalThis.chrome.alarms.get("bilirefill-webdav"))).periodInMinutes, 60);
    t.diagnostic(
        JSON.stringify({
            records: rows.length,
            uploads: paths.map((path) => writes.filter((v) => v === path).length),
            manifests: writes.filter((v) => v === marker).length,
        })
    );
});

for (const interrupt of ["关闭浏览器", "禁用扩展"]) {
    test("WebDAV " + interrupt + "后自动续传三片快照，复用应答丢失的第二片", async (t) => {
        const { init, files, setFault, writes } = davFixture(t, "interrupt");
        const { a, p, context, worker, restart } = await init();
        const titles = await threePartHistory(a);
        await p.fill("#interval-days", "1");
        await p.check("#remember");
        setFault((method, path) => (method === "PUT" && path.endsWith(".json.gz.002") ? "lost" : false));
        await p.click("#save");
        const { pending } = await waitForBackup(
            a,
            (s) => s.pending?.next === 1 && writes.some((k) => k.endsWith(".json.gz.002"))
        );
        assert.equal(pending.meta.parts, 3);
        assert.ok(!writes.some((k) => k.endsWith(".json.gz.003")));
        const url = a.url();
        setFault(0);
        let reopened;
        if (interrupt === "关闭浏览器") {
            reopened = await restart();
        } else {
            const extensions = await context.newPage();
            await extensions.goto("chrome://extensions/");
            const toggle = extensions.locator("extensions-item#" + devId + " #enableToggle");
            await Promise.all([worker.waitForEvent("close", { timeout: 10000 }), toggle.click()]);
            await extensions.locator("extensions-item#" + devId + ' #enableToggle[aria-checked="false"]').waitFor();
            await toggle.click();
            reopened = await context.newPage();
            await reopened.goto(url);
        }
        const done = await waitForBackup(reopened, (s) => s.lastSuccess && !s.pending);
        assert.ok(!done.hasUpload);
        assert.equal(done.device, "PC");
        const prefix = "/dav/BiliRefill-DEV/PC/" + pending.meta.id;
        assert.ok(files.has(prefix + ".manifest.json"));
        const paths = writes.filter((k) => k.includes(".json.gz."));
        assert.deepEqual(
            paths,
            ["001", "002", "003"].map((i) => prefix + ".json.gz." + i)
        );
        const data = JSON.parse(gunzipSync(Buffer.concat(paths.map((k) => files.get(k)))));
        assert.deepEqual(
            data.history.records.map((r) => r.title),
            titles
        );
    });
}

test("WebDAV 清单应答前强停后台，唤醒后只补登记，按成功时间间隔调度", async (t) => {
    const { init, files, setFault, writes } = davFixture(t, "interrupt");
    const { p, a, context, worker } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await p.fill("#interval-days", "1");
    setFault((method, path) => (method === "PUT" && path.endsWith(".manifest.json") ? "lost" : false));
    await p.click("#save");
    const started = await waitForBackup(a, (s) => s.pending && writes.some((k) => k.endsWith(".manifest.json")));
    assert.ok(started.hasUpload && !started.lastSuccess);
    await p.close();
    await stopWorker(context, a, worker.url());
    setFault(0);
    await wakeBackup(a);
    const done = await waitForBackup(a, (s) => s.lastSuccess && !s.pending);
    assert.ok(!done.hasUpload);
    assert.equal(writes.filter((k) => k.endsWith(".manifest.json")).length, 1);
    assert.equal(writes.filter((k) => k.endsWith(".gz")).length, 1);
    const workerNow = context.serviceWorkers().find((w) => w.url().endsWith("background.js"));
    await workerNow.evaluate((time) => {
        Date.now = () => time;
    }, done.lastSuccess + 86400001);
    await wakeBackup(a);
    await waitForBackup(a, (s) => s.lastSuccess > done.lastSuccess);
    assert.equal([...files.keys()].filter((k) => k.endsWith(".manifest.json")).length, 2);
});
test("WebDAV 清单已到达但正文丢失，冷启动时点击继续可补传且正确提示", async (t) => {
    const { init, files, setFault, writes } = davFixture(t, "interrupt");
    const { a, p, context, worker, click } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await p.fill("#interval-days", "1");
    setFault((method, path) => (method === "PUT" && path.endsWith(".manifest.json") ? "lost" : false));
    await p.click("#save");
    const { pending } = await waitForBackup(a, (s) => s.pending && writes.some((k) => k.endsWith(".manifest.json")));
    await stopWorker(context, a, worker.url());
    const body = writes.find((k) => k.endsWith(".gz"));
    const original = files.get(body);
    files.delete(body);
    setFault(0);
    await p.locator("main:not([inert])").waitFor();
    await click("#now");
    assert.match(await p.innerText("#feedback"), /已完成上次中断/);
    const done = await backupState(a);
    assert.ok(done.lastSuccess && !done.pending && !done.hasUpload);
    assert.deepEqual(files.get(body), original);
    assert.deepEqual(
        writes.filter((k) => k.endsWith(".manifest.json")),
        ["/dav/BiliRefill-DEV/PC/" + pending.meta.id + ".manifest.json"]
    );
});

async function setBackupField(a, key, field, value) {
    await a.evaluate(
        ({ key, field, value }) =>
            new Promise((resolve, reject) => {
                const request = globalThis.indexedDB.open("bilirefill-webdav");
                request.onerror = () => reject(request.error);
                request.onsuccess = () => {
                    const db = request.result;
                    const tx = db.transaction("state", "readwrite");
                    const store = tx.objectStore("state");
                    const entry = store.get(key);
                    entry.onsuccess = () => {
                        if (value === undefined) {
                            delete entry.result[field];
                        } else {
                            entry.result[field] = value;
                        }
                        store.put(entry.result, key);
                    };
                    tx.oncomplete = () => resolve();
                    tx.onabort = () => reject(tx.error);
                    db.close();
                };
            }),
        { key, field, value }
    );
}

test("WebDAV 配置无效时隐藏残留断点，重新保存无需确认并清除断点和快照", async (t) => {
    const { init, setFault } = davFixture(t);
    const { a, p, click } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await click("#save");
    setFault((method) => (method === "PUT" ? 503 : false));
    await p.click("#now");
    await p.locator("#feedback .error").waitFor();
    const failed = await backupState(a);
    assert.ok(failed.pending && failed.hasUpload);
    assert.match(await p.textContent("#state"), /已上传/);
    await setBackupField(a, "settings", "device", undefined);
    await p.reload();
    await p.locator("main:not([inert])").waitFor();
    assert.equal(await p.textContent("#badge"), "未配置");
    assert.equal(await p.textContent("#state"), "");
    assert.ok(await p.locator("#now").isHidden());

    setFault(0);
    const dialogs = [];
    p.on("dialog", (dialog) => dialogs.push(dialog.message()));
    await p.fill("#address", "https://dav.example.test/dav/");
    await p.fill("#user", "demo");
    await p.fill("#password", "pass");
    await p.fill("#device", "Laptop");
    await click("#save");
    assert.deepEqual(dialogs, []);
    const saved = await backupState(a);
    assert.equal(saved.device, "Laptop");
    assert.ok(!saved.pending && !saved.hasUpload);
});

for (const payload of [undefined, "bilirefill:1"]) {
    test("WebDAV 断点" + (payload ? "不含当前历史库名" : "缺失格式标识") + "时重新生成快照", async (t) => {
        const { init, files, setFault } = davFixture(t);
        const { a, p, click } = await init();
        await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
        await p.fill("#interval-days", "1");
        setFault((method) => (method === "PUT" ? 503 : false));
        await p.click("#save");
        await p.locator("#feedback .error").waitFor();
        const before = await backupState(a);
        assert.equal(before.pending.payload, "bilirefill:1:bilirefill-history");
        await setBackupField(a, "pending", "payload", payload);
        const pref = await saveBackupCreator(a, 1.5);
        setFault(0);
        await click("#now");
        const done = await waitForBackup(a, (s) => s.lastSuccess && !s.pending);
        assert.ok(!done.hasUpload);
        const path = [...files.keys()].find((k) => k.endsWith(".json.gz"));
        assert.ok(!path.includes(before.pending.meta.id));
        const data = JSON.parse(gunzipSync(files.get(path)));
        assert.deepEqual(data.up.records, [pref]);
        assert.equal(data.history.records.length, 1);
    });
}

test("WebDAV 离线停用自动备份保留断点，恢复后可以手动继续", async (t) => {
    const { init, setFault } = davFixture(t);
    const { a, p, click } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await p.fill("#interval-days", "1");
    setFault((method) => (method === "PUT" ? 503 : false));
    await p.click("#save");
    await p.locator("#feedback .error").waitFor();
    const failed = await backupState(a);
    assert.ok(failed.intervalDays === 1 && failed.pending && failed.hasUpload);
    let calls = 0;
    setFault(() => {
        calls++;
        return 503;
    });
    await p.click("#config summary");
    await p.fill("#interval-days", "0");
    await click("#save");
    const paused = await backupState(a);
    assert.equal(calls, 0);
    assert.ok(paused.intervalDays === 0 && paused.hasUpload);
    assert.deepEqual(paused.pending, failed.pending);
    assert.ok(!(await a.evaluate(() => globalThis.chrome.alarms.get("bilirefill-webdav"))));
    setFault(0);
    await click("#now");
    assert.ok((await backupState(a)).lastSuccess);
});

test("WebDAV 首次选择设备，同一服务器的两个设备分别列出、下载和轮换备份", async (t) => {
    const { init, files, setFault } = davFixture(t);
    files.set("/dav/100%25.txt", Buffer.from("unrelated"));
    const first = await init();
    await first.a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await first.p.fill("#device", "");
    await first.p.click("#save");
    await first.p.locator("#feedback .error").waitFor();
    assert.ok(!(await backupState(first.a)).device);
    await first.p.fill("#device", "家用电脑");
    await first.click("#test");
    await first.click("#save");
    await first.click("#now");
    const home = "/dav/BiliRefill-DEV/" + encodeURIComponent("家用电脑") + "/";
    const homeFiles = () => [...files].filter(([k]) => k.startsWith(home));
    const originals = homeFiles();
    assert.equal(originals.length, 3);
    const second = await init();
    await second.p.fill("#device", "");
    await second.click("#test");
    assert.equal(await second.p.locator("#devices option").first().getAttribute("value"), "家用电脑");
    await second.p.fill("#device", "PC");
    await second.a.evaluate((row) => globalThis.client.savePart(row, 0), { ...draft, positionSec: 111 });
    await second.click("#save");
    assert.ok(await second.p.locator("#device").evaluate((el) => el.readOnly));
    const touched = [];
    setFault((_, path) => {
        touched.push(path);
        return false;
    });
    await second.click("#refresh");
    assert.equal(await second.p.locator("#versions article").count(), 0);
    for (let i = 0; i < 8; i++) {
        await second.click("#now");
    }
    await second.click("#refresh");
    assert.equal(await second.p.locator("#versions article").count(), 7);
    const [download] = await Promise.all([second.p.waitForEvent("download"), second.click("#versions button")]);
    assert.equal(JSON.parse(gunzipSync(await readFile(await download.path()))).history.records[0].positionSec, 111);
    assert.ok(touched.every((k) => k === "/dav/BiliRefill-DEV/" || k.startsWith("/dav/BiliRefill-DEV/PC/")));
    assert.deepEqual(homeFiles(), originals);
    await first.click("#refresh");
    assert.equal(await first.p.locator("#versions article").count(), 1);
});

test("WebDAV 换机绑定已有目录默认只读，保存、唤醒和重启不改旧文件，明确确认后才能轮换", async (t) => {
    const { init, files, writes } = davFixture(t);
    const old = await init();
    await old.a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await old.click("#save");
    await old.click("#now");
    const originals = structuredClone(files);
    const before = writes.length;
    const fresh = await init();
    await fresh.a.evaluate(() => globalThis.chrome.storage.local.set({ defaultPlaybackRate: 2 }));
    await fresh.p.setViewportSize({ width: 900, height: 600 });
    const waitInViewport = (selector) =>
        fresh.p.waitForFunction((sel) => {
            const rect = globalThis.document.querySelector(sel).getBoundingClientRect();
            return rect.top >= 0 && rect.bottom <= globalThis.innerHeight;
        }, selector);
    await fresh.p.locator("#test").evaluate((el) => el.scrollIntoView({ block: "end", behavior: "instant" }));
    assert.ok(await fresh.p.locator("#feedback").evaluate((el) => el.getBoundingClientRect().top < 0));
    await fresh.click("#test");
    await waitInViewport("#feedback");
    assert.match(await fresh.p.innerText("#feedback"), /保存配置/);
    await fresh.p.fill("#interval-days", "1");
    await fresh.p.fill("#keep-count", "1");
    await fresh.p.check("#remember");
    await fresh.p.locator("#save").evaluate((el) => el.scrollIntoView({ block: "end", behavior: "instant" }));
    assert.ok(await fresh.p.locator("#feedback").evaluate((el) => el.getBoundingClientRect().top < 0));
    await fresh.click("#save");
    await waitInViewport("#feedback");
    await waitInViewport("#enable-write");
    assert.match(await fresh.p.innerText("#feedback"), /允许写入此目录/);
    assert.match(await fresh.p.innerText("#state"), /允许写入此目录/);
    assert.equal(writes.length, before);
    const state = await backupState(fresh.a);
    assert.equal(state.readOnly, true);
    assert.ok(await fresh.p.locator("#now").isHidden());
    assert.ok(!(await requestBackup(fresh.p, state.secretKey, false)).ok);
    await wakeBackup(fresh.a);
    await fresh.a.waitForFunction(async () => !(await globalThis.chrome.alarms.get("bilirefill-webdav")));
    const reopened = await init(await fresh.restart());
    await reopened.click("#save");
    await requestBackup(reopened.p, (await backupState(reopened.a)).secretKey, true);
    await reopened.click("#refresh");
    const [file] = await Promise.all([reopened.p.waitForEvent("download"), reopened.click("#versions button")]);
    assert.equal(JSON.parse(gunzipSync(await readFile(await file.path()))).history.records[0].positionSec, 90);
    reopened.p.removeAllListeners("dialog");
    reopened.p.once("dialog", (d) => {
        assert.match(d.message(), /旧备份/);
        return d.dismiss();
    });
    await reopened.click("#enable-write");
    assert.equal((await backupState(reopened.a)).readOnly, true);
    assert.equal(writes.length, before);
    assert.deepEqual(structuredClone(files), originals);
    reopened.p.once("dialog", (d) => d.accept());
    await reopened.click("#enable-write");
    assert.ok((await backupState(reopened.a)).lastSuccess);
    const bodies = [...files].filter(([name]) => name.endsWith(".gz"));
    assert.equal(bodies.length, 1);
    assert.equal(JSON.parse(gunzipSync(bodies[0][1])).settings.defaultPlaybackRate, 2);
});

test("WebDAV 首次上传前复核空目录，查询失败或出现其他设备的文件时不写入", async (t) => {
    const { init, files, writes, setFault } = davFixture(t);
    const { p, a, click } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await click("#save");
    const folder = "/dav/BiliRefill-DEV/PC/";
    files.set("/dav/BiliRefill-DEV/", null);
    files.set(folder, null);
    setFault((method, path) => method === "PROPFIND" && path === folder && 503);
    await p.click("#now");
    await p.locator("#feedback .error").waitFor();
    assert.ok(!(await backupState(a)).pending);
    setFault(0);
    files.set(folder + "other.txt", Buffer.from("test"));
    await click("#now");
    assert.equal((await backupState(a)).readOnly, true);
    assert.equal(writes.length, 0);
});

test("WebDAV 首次备份中断后目录出现其他文件时保留断点，确认后仍可续传", async (t) => {
    const { init, files, writes, setFault } = davFixture(t);
    const { p, a, click } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await click("#save");
    setFault((method, path) => method === "PUT" && path.endsWith(".manifest.json") && 503);
    await p.click("#now");
    await p.locator("#feedback .error").waitFor();
    const { pending } = await backupState(a);
    assert.equal(pending.next, 1);
    const before = writes.length;
    files.set("/dav/BiliRefill-DEV/PC/other.txt", Buffer.from("test"));
    setFault(0);
    await click("#now");
    assert.equal(writes.length, before);
    assert.deepEqual((await backupState(a)).pending, pending);
    await click("#enable-write");
    assert.equal(writes.length, before);
    await click("#now");
    assert.equal(writes.at(-1), "/dav/BiliRefill-DEV/PC/" + pending.meta.id + ".manifest.json");
    assert.ok(!(await backupState(a)).pending);
});

test("WebDAV 历史备份在只读时隐藏删除按钮，允许写入后支持确认、取消与失败重试删除", async (t) => {
    const { init, files, setFault } = davFixture(t);
    const old = await init();
    await old.a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await old.click("#save");
    await old.click("#now");
    await old.click("#now");
    const folder = "/dav/BiliRefill-DEV/PC/";
    const remoteFiles = () => [...files.keys()].filter((path) => path.startsWith(folder) && path !== folder);
    assert.equal(remoteFiles().length, 4);

    const fresh = await init();
    await fresh.click("#save");
    await fresh.click("#refresh");
    assert.equal(await fresh.p.locator("#versions article").count(), 2);
    assert.equal(await fresh.p.locator("#versions .delete:visible").count(), 0);

    await fresh.click("#enable-write");
    assert.equal(await fresh.p.locator("#versions .delete:visible").count(), 2);

    fresh.p.removeAllListeners("dialog");
    fresh.p.once("dialog", (d) => {
        assert.match(d.message(), /永久删除/);
        return d.dismiss();
    });
    await fresh.click("#versions .delete");
    assert.equal(await fresh.p.locator("#versions article").count(), 2);
    assert.equal(remoteFiles().length, 4);
    assert.equal(await fresh.p.innerText("#feedback"), "已取消");

    setFault((method, path) => method === "DELETE" && path.endsWith(".manifest.json") && 503);
    fresh.p.once("dialog", (d) => d.accept());
    await fresh.p.locator("#versions .delete").first().click();
    await fresh.p.locator("main:not([inert])").waitFor();
    await fresh.p.locator("#feedback .error").waitFor();
    assert.match(await fresh.p.innerText("#feedback"), /重试删除/);
    assert.equal(await fresh.p.locator("#versions article").count(), 2);
    assert.equal(await fresh.p.locator("#versions article").first().locator("button:not(.delete)").isDisabled(), true);
    assert.equal(await fresh.p.locator("#versions .delete").first().innerText(), "重试删除");
    assert.equal(remoteFiles().length, 3);

    setFault((method, path) => method === "DELETE" && !files.has(path) && 404);
    fresh.p.once("dialog", (d) => d.accept());
    await fresh.click("#versions .delete");
    assert.equal(await fresh.p.locator("#versions article").count(), 1);
    assert.equal(remoteFiles().length, 2);
    assert.match(await fresh.p.innerText("#feedback"), /已删除备份/);

    await fresh.click("#refresh");
    assert.equal(await fresh.p.locator("#versions article").count(), 1);
});

test("WebDAV 备份进行中并发删除被 Web Lock 拒绝，锁释放后可删除旧备份且不影响断点续传", { timeout: 15000 }, async (t) => {
    const { init, files, setFault, writes } = davFixture(t, "interrupt");
    const { p, a, click, context, worker } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await click("#save");
    await click("#now");
    const folder = "/dav/BiliRefill-DEV/PC/";
    const firstFiles = [...files.keys()].filter((path) => path.startsWith(folder) && path !== folder);
    assert.equal(firstFiles.length, 2);

    await click("#refresh");
    assert.equal(await p.locator("#versions article").count(), 1);
    assert.equal(await p.locator("#versions .delete:visible").count(), 1);

    const state = await backupState(a);
    setFault((method, path) => (method === "PUT" && path.endsWith(".gz") ? "lost" : false));
    void requestBackup(p, state.secretKey, false).catch(() => undefined);
    const started = await waitForBackup(a, (s) => s.pending && writes.filter((path) => path.endsWith(".gz")).length === 2);

    await p.locator("#versions .delete").first().click();
    await p.locator("main:not([inert])").waitFor();
    await p.locator("#feedback .error").waitFor();
    assert.match(await p.innerText("#feedback"), /正在备份、删除或修改配置/);
    assert.equal(await p.locator("#versions article").count(), 1);
    assert.equal(await p.locator("#versions article").first().locator("button:not(.delete)").isDisabled(), false);
    assert.equal(await p.locator("#versions .delete").first().innerText(), "删除");
    for (const path of firstFiles) {
        assert.ok(files.has(path));
    }

    setFault(0);
    await stopWorker(context, a, worker.url());
    await click("#versions .delete");
    assert.equal(await p.locator("#versions article").count(), 0);
    for (const path of firstFiles) {
        assert.ok(!files.has(path));
    }
    assert.deepEqual((await backupState(a)).pending, started.pending);

    await click("#now");
    assert.ok(!(await backupState(a)).pending);
    assert.ok(files.has(folder + started.pending.meta.id + ".manifest.json"));
});

test("WebDAV 空目录绑定后出现其他设备备份时，刷新列表切换只读并隐藏删除，确认写入后可删除", async (t) => {
    const { init, files } = davFixture(t);
    const first = await init();
    await first.click("#save");
    assert.equal((await backupState(first.a)).readOnly, undefined);

    const other = await init();
    await other.a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await other.click("#save");
    await other.click("#now");
    const folder = "/dav/BiliRefill-DEV/PC/";
    const remoteFiles = () => [...files.keys()].filter((path) => path.startsWith(folder) && path !== folder);
    assert.equal(remoteFiles().length, 2);

    await first.click("#refresh");
    assert.equal(await first.p.locator("#versions article").count(), 1);
    assert.equal(await first.p.locator("#versions .delete:visible").count(), 0);
    assert.equal((await backupState(first.a)).readOnly, true);
    assert.ok(await first.p.locator("#enable-write").isVisible());
    assert.ok(await first.p.locator("#now").isHidden());
    assert.match(await first.p.innerText("#feedback"), /切换为只读/);
    assert.equal(remoteFiles().length, 2);

    await first.click("#enable-write");
    assert.equal(await first.p.locator("#versions .delete:visible").count(), 1);
    await first.click("#versions .delete");
    assert.equal(await first.p.locator("#versions article").count(), 0);
    assert.equal(remoteFiles().length, 0);
});

test("WebDAV 临时权限只回收本次新增的域名，保留既有、已保存及共享授权，撤销失败有提示", async (t) => {
    const { init, setFault } = davFixture(t);
    const { p, a, click } = await init();
    const host = "https://dav.example.test/*";
    const other = "https://other.example.test/*";
    const grants = () => p.evaluate(() => [...globalThis.grants]);
    await p.evaluate((host) => {
        const permissions = globalThis.chrome.permissions;
        const grants = (globalThis.grants = new Set([host]));
        permissions.contains = async ({ origins }) => grants.has(origins[0]);
        permissions.request = async ({ origins }) => !!grants.add(origins[0]);
        permissions.remove = async ({ origins }) => grants.delete(origins[0]);
        const fetch = globalThis.fetch;
        globalThis.fetch = (url, options) => fetch("https://dav.example.test" + new URL(url).pathname, options);
    }, host);
    await click("#test");
    assert.deepEqual(await grants(), [host]);
    await p.evaluate(() => globalThis.grants.clear());
    await click("#test");
    assert.deepEqual(await grants(), []);
    await p.fill("#password", "wrong");
    await p.click("#save");
    await p.locator("#feedback .error").waitFor();
    assert.deepEqual(await grants(), []);
    await p.fill("#password", "pass");
    await click("#save");
    await p.click("#config summary");
    await click("#test");
    assert.deepEqual(await grants(), [host]);
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    setFault((method) => method === "PUT" && 503);
    await p.click("#now");
    await p.locator("#feedback .error").waitFor();
    setFault(0);
    await p.fill("#address", "https://other.example.test/dav/");
    await p.fill("#password", "pass");
    p.removeAllListeners("dialog");
    p.once("dialog", (d) => d.dismiss());
    await p.click("#save");
    await p.getByText("已取消", { exact: true }).waitFor();
    assert.deepEqual(await grants(), [host]);
    p.once("dialog", (d) => d.accept());
    await click("#save");
    assert.deepEqual(await grants(), [other]);
    await p.click("#config summary");
    await p.fill("#address", "https://api.bilibili.com/dav/");
    await p.fill("#password", "pass");
    await click("#test");
    assert.deepEqual(await grants(), [other, "https://api.bilibili.com/*"]);
    await p.evaluate(() => {
        globalThis.chrome.permissions.remove = async () => false;
    });
    p.once("dialog", (d) => d.accept());
    await click("#forget");
    assert.ok(!(await backupState(a)).secretKey);
    assert.ok(await p.locator("#permission-warning").isVisible());
});

test("WebDAV 第八份上传失败保留旧版本，续传成功后仅删除最早的一份", async (t) => {
    const { init, files, setFault } = davFixture(t);
    const { p, a, click, worker } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await click("#save");
    await worker.evaluate(() => {
        const start = globalThis.setInterval;
        const stop = globalThis.clearInterval;
        globalThis.heartbeats = new Set();
        globalThis.startCount = 0;
        globalThis.setInterval = (task, ms, ...args) => {
            const id = start(task, ms, ...args);
            if (ms === 20000) {
                globalThis.heartbeats.add(id);
                globalThis.startCount++;
            }
            return id;
        };
        globalThis.clearInterval = (id) => {
            globalThis.heartbeats.delete(id);
            stop(id);
        };
    });
    for (let i = 0; i < 7; i++) {
        await click("#now");
    }
    const markers = () => [...files.keys()].filter((k) => k.endsWith(".manifest.json"));
    const original = markers();
    assert.equal(original.length, 7);
    const last = (await backupState(a)).lastSuccess;
    setFault((method, path) => (method === "PUT" && path.endsWith(".gz") ? 503 : 0));
    await p.click("#now");
    await p.locator("#feedback .error").waitFor();
    assert.deepEqual(markers(), original);
    assert.equal((await backupState(a)).lastSuccess, last);
    assert.deepEqual(await worker.evaluate(() => [globalThis.startCount, globalThis.heartbeats.size]), [8, 0]);
    setFault((method, path) => {
        if (method === "PUT" && path.endsWith(".manifest.json")) {
            const body = path.replace(".manifest.json", ".json.gz");
            files.set(body, files.get(body).subarray(0, 15));
        }
        return false;
    });
    await p.click("#now");
    await p.locator("#feedback .error").waitFor();
    const damaged = await backupState(a);
    assert.equal(damaged.lastSuccess, last);
    assert.ok(damaged.pending && damaged.hasUpload);
    assert.deepEqual(markers().slice(0, 7), original);
    assert.ok(original.every((k) => files.has(k.replace(".manifest.json", ".json.gz"))));
    setFault(0);
    await click("#refresh");
    assert.equal(await p.locator("#versions article").count(), 7);
    await click("#now");
    assert.equal(markers().length, 7);
    assert.deepEqual(await worker.evaluate(() => [globalThis.startCount, globalThis.heartbeats.size]), [10, 0]);
    assert.deepEqual(markers().slice(0, 6), original.slice(1));
    await click("#refresh");
    assert.equal(await p.locator("#versions article").count(), 7);
    const corrupt = markers().at(-1).replace(".manifest.json", ".json.gz");
    files.set(corrupt, files.get(corrupt).subarray(0, 10));
    await p.locator("#versions button").first().click();
    await p.locator("#feedback .error").waitFor();
});

test("WebDAV 保留 1 份时拦截缺失大小截短与等长损坏，保留唯一旧版且恢复后可轮换", async (t) => {
    const { init, files, setFault } = davFixture(t);
    const { p, a, click } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await p.fill("#keep-count", "1");
    await click("#save");
    await click("#now");
    const markers = () => [...files.keys()].filter((k) => k.endsWith(".manifest.json"));
    const firstMarker = markers()[0];
    assert.ok(firstMarker);
    const firstBody = firstMarker.replace(".manifest.json", ".json.gz");
    const firstBytes = Buffer.from(files.get(firstBody));
    const firstSuccess = (await backupState(a)).lastSuccess;

    const buildListing = (folderPath, mode) => {
        let xml = '<d:multistatus xmlns:d="DAV:">';
        for (const [key, value] of files) {
            if (
                key !== folderPath &&
                (!key.startsWith(folderPath) || key.slice(folderPath.length).replace(/\/$/, "").includes("/"))
            ) {
                continue;
            }
            const isBody = value !== null && key.endsWith(".gz");
            if (isBody && mode === "404") {
                xml +=
                    "<d:response><d:href>" +
                    key +
                    "</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>" +
                    "<d:propstat><d:prop><d:getcontentlength/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>";
            } else {
                const lengthTag =
                    value === null
                        ? ""
                        : isBody && mode === "omit"
                          ? ""
                          : "<d:getcontentlength>" + value.length + "</d:getcontentlength>";
                xml +=
                    "<d:response><d:href>" +
                    key +
                    "</d:href><d:propstat><d:prop><d:resourcetype>" +
                    (value === null ? "<d:collection/>" : "") +
                    "</d:resourcetype>" +
                    lengthTag +
                    "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>";
            }
        }
        return xml + "</d:multistatus>";
    };

    // 1. 保留数量为 1：等长改动新正文 1 字节，必须被拦截并保留唯一旧版。
    setFault((method, path) => {
        if (method === "PUT" && path.endsWith(".manifest.json")) {
            const body = path.replace(".manifest.json", ".json.gz");
            const damaged = Buffer.from(files.get(body));
            damaged[0] ^= 0xff;
            files.set(body, damaged);
        }
        return false;
    });
    await p.click("#now");
    await p.locator("#feedback .error").waitFor();
    let state = await backupState(a);
    assert.equal(state.lastSuccess, firstSuccess);
    assert.ok(state.pending && state.hasUpload);
    assert.ok(files.has(firstMarker) && Buffer.compare(files.get(firstBody), firstBytes) === 0);

    // 2. 改为保留 2 份验证 PROPFIND 路径：截短 1 字节且省略大小 / 404 大小，均由单分片回读拦截。
    await p.click("#config summary");
    await p.fill("#keep-count", "2");
    await click("#save");
    for (const mode of ["omit", "404"]) {
        setFault((method, path, headers) => {
            if (method === "PUT" && path.endsWith(".gz")) {
                return false;
            }
            if (method === "PROPFIND" && headers.depth === "1" && path.endsWith("/PC/")) {
                const target = "/dav/BiliRefill-DEV/PC/" + state.pending.meta.id + ".json.gz";
                const raw = files.get(target);
                if (raw && raw.length === state.pending.meta.bytes) {
                    files.set(target, raw.subarray(0, raw.length - 1));
                }
                return { status: 207, body: buildListing(path, mode) };
            }
            return false;
        });
        await p.click("#now");
        await p.locator("#feedback .error").waitFor();
        state = await backupState(a);
        assert.equal(state.lastSuccess, firstSuccess);
        assert.ok(state.pending && state.hasUpload);
        assert.ok(files.has(firstMarker) && files.has(firstBody));
    }

    // 3. 切回保留 1 份并恢复正常服务端：重试补传损坏分片、完成轮换且新版下载校验通过。
    setFault(0);
    await p.click("#config summary");
    await p.fill("#keep-count", "1");
    await click("#save");
    await click("#now");
    const done = await backupState(a);
    assert.ok(done.lastSuccess > firstSuccess && !done.pending && !done.hasUpload);
    assert.equal(markers().length, 1);
    assert.notEqual(markers()[0], firstMarker);
    await click("#refresh");
    assert.equal(await p.locator("#versions article").count(), 1);
    await click("#versions button");
});

test("WebDAV 长列表每次只加载 20 份清单，按需继续，不重复请求或下载正文", async (t) => {
    const { init, files, setFault, writes } = davFixture(t);
    const { p, a, click } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await click("#save");
    await click("#now");
    const marker = [...files.keys()].find((path) => path.endsWith(".manifest.json"));
    const meta = JSON.parse(files.get(marker));
    for (let i = 1; i <= 23; i++) {
        const id = meta.id.slice(0, -32) + String(i).padStart(32, "0");
        const path = marker.replace(meta.id, id);
        files.set(path, Buffer.from(JSON.stringify({ ...meta, id })));
        files.set(path.replace(".manifest.json", ".json.gz"), files.get(marker.replace(".manifest.json", ".json.gz")));
    }
    const reads = [];
    const before = writes.length;
    setFault((method, path) => {
        if (method === "GET") {
            reads.push(path);
        }
        return false;
    });
    await click("#refresh");
    assert.equal(reads.length, 20);
    assert.equal(await p.locator("#versions article").count(), 20);
    await click("#versions button:has-text('加载更多')");
    assert.equal(reads.length, 24);
    assert.equal(new Set(reads).size, 24);
    assert.ok(reads.every((name) => name.endsWith(".manifest.json")));
    assert.equal(await p.locator("#versions article").count(), 24);
    assert.equal(await p.locator("#versions button:has-text('加载更多')").count(), 0);
    assert.equal(writes.length, before);
});

test("WebDAV 目录超限时降级按路径单查，完整上传可登记、缺片仍拦截", async (t) => {
    const { init, files, setFault } = davFixture(t);
    const { p, a, click } = await init();
    await a.evaluate((row) => globalThis.client.savePart(row, 0), draft);
    await p.fill("#keep-count", "0");
    await click("#save");
    await click("#now");
    const firstSuccess = (await backupState(a)).lastSuccess;
    const prefix = "/dav/BiliRefill-DEV/PC/";
    for (let i = 0; i < 5000; i++) {
        files.set(prefix + "extra-" + String(i).padStart(4, "0") + ".txt", Buffer.from("x"));
    }
    await p.click("#refresh");
    await p.locator("#feedback .error").waitFor();
    assert.match(await p.innerText("#feedback"), /目录.*(超限|过大)/);

    // 超限目录下缺片时必须报错并保留断点。
    setFault((method, path) => {
        if (method === "PUT" && path.endsWith(".manifest.json")) {
            files.delete(path.replace(".manifest.json", ".json.gz"));
        }
        return false;
    });
    await p.click("#now");
    await p.locator("#feedback .error").waitFor();
    const failed = await backupState(a);
    assert.equal(failed.lastSuccess, firstSuccess);
    assert.ok(failed.pending && failed.hasUpload);

    // 取消缺片故障后重试，超限目录降级单查登记成功。
    setFault(0);
    await click("#now");
    const done = await backupState(a);
    assert.ok(done.lastSuccess > firstSuccess && !done.pending && !done.hasUpload);
});

test("WebDAV 大库快照隔离并发播放写入，条数超限不替换旧备份", { timeout: 150000 }, async (t) => {
    const count = process.env.BILIREFILL_STRESS === "1" ? 300000 : 1501;
    const row = { ...draft, title: "A".repeat(123), p: count };
    const { init, files, writes, setFault } = davFixture(t);
    const { a, p, click, worker } = await init();
    p.setDefaultTimeout(90000);
    await a.evaluate((k) => globalThis.client.getPart(k), key);
    await a.evaluate(async (row) => {
        const db = await new Promise((resolve, reject) => {
            const req = globalThis.indexedDB.open("bilirefill-history");
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        try {
            for (let start = 1; start <= row.p; start += 5000) {
                await new Promise((resolve, reject) => {
                    const tx = db.transaction("records", "readwrite");
                    tx.oncomplete = () => resolve();
                    tx.onabort = () => reject(tx.error);
                    const store = tx.objectStore("records");
                    for (let p = start; p < start + 5000 && p <= row.p; p++) {
                        store.add({ ...row, p, revision: 1 });
                    }
                });
            }
        } finally {
            db.close();
        }
        // 第一页请求发出后，从另一上下文向原后台请求写入最后一页的记录。
        const signal = new globalThis.BroadcastChannel("test-scan");
        globalThis.saveDuringScan = new Promise((resolve) => {
            signal.onmessage = async () => {
                signal.close();
                const start = Date.now();
                const reply = await globalThis.client.savePart({ ...row, positionSec: 132, updatedAt: 2000 }, 1);
                resolve({ reply, ms: Date.now() - start });
            };
        });
    }, row);
    await click("#test");
    await click("#save");
    await worker.evaluate(() => {
        const proto = globalThis.IDBObjectStore.prototype;
        const original = proto.getAll;
        proto.getAll = function (...args) {
            const request = original.apply(this, args);
            if (this.name === "records") {
                proto.getAll = original;
                const signal = new globalThis.BroadcastChannel("test-scan");
                signal.postMessage(1);
                signal.close();
            }
            return request;
        };
    });
    let requests = 0;
    setFault(() => {
        requests++;
        return false;
    });
    const start = Date.now();
    await click("#now");
    const elapsed = Date.now() - start;
    const { reply, ms } = await a.evaluate(() => globalThis.saveDuringScan);
    assert.ok(reply.ok);
    assert.equal((await a.evaluate((k) => globalThis.client.getPart(k), row)).data.record.positionSec, 132);

    const marker = [...files.keys()].find((k) => k.endsWith(".manifest.json"));
    const m = JSON.parse(files.get(marker));
    assert.equal(m.records, count);
    assert.equal(m.parts, 1);
    const rows = JSON.parse(gunzipSync(files.get(marker.replace(".manifest.json", ".json.gz")))).history.records;
    assert.equal(rows.length, count);
    assert.equal(rows.at(-1).positionSec, 90);
    t.diagnostic(JSON.stringify({ count, bytes: m.bytes, parts: m.parts, requests, elapsed, saveMs: ms }));
    if (count === 300000) {
        const old = new Map(files);
        const previous = writes.length;
        assert.ok((await a.evaluate((r) => globalThis.client.savePart(r, 0), { ...row, p: count + 1 })).ok);
        await p.click("#now");
        await p.locator("#feedback .error").waitFor();
        assert.match(await p.locator("#feedback .error").innerText(), /30 万/);
        assert.deepEqual(files, old);
        assert.equal(writes.length, previous);
    }
});
