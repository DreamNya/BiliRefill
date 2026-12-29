import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { devId } from "../../scripts/extension-id.mjs";
import { loadMedia, stopWorker } from "./helpers.mjs";

function count(report, world, name) {
    const matches = Object.keys(report).filter((key) => key.startsWith("[" + world + "] src/") && key.endsWith(" " + name));
    assert.equal(matches.length, 1, name);
    return report[matches[0]];
}

test("三个世界的函数按实例合并，重复读取不累加，刷新和 SW 重启保留历史", async (t) => {
    const profile = await mkdtemp(join(tmpdir(), "bilirefill-coverage-"));
    const dir = resolve("dist/dev");
    const context = await chromium.launchPersistentContext(profile, {
        channel: "chromium",
        headless: true,
        args: ["--disable-extensions-except=" + dir, "--load-extension=" + dir],
    });
    t.after(async () => {
        await context.close();
        await rm(profile, { recursive: true, force: true, maxRetries: 5 });
    });
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const report = () => worker.evaluate(() => globalThis.biliCoverage());
    const extension = await context.newPage();
    await extension.goto("chrome-extension://" + devId + "/popup.html");
    const query = () =>
        extension.evaluate(() =>
            globalThis.chrome.runtime.sendMessage({
                type: "GET_PART",
                bvid: "BV1xx411c7mD",
                p: 2,
            })
        );
    const video = await context.newPage();
    await video.route(/^https?:/, (route) => route.fulfill({ path: "tests/fixtures/video.html", contentType: "text/html" }));
    await video.addInitScript(() => {
        globalThis.__coverage__ = { site: true };
        globalThis.player = { getManifest: () => ({ bvid: "BV1xx411c7mD", p: 2, cid: 102 }) };
        globalThis.document.addEventListener("DOMContentLoaded", () => {
            globalThis.document.dispatchEvent(new CustomEvent("bilirefill:request-manifest", { detail: true }));
        });
    });
    await video.goto("https://www.bilibili.com/video/BV1xx411c7mD/?p=2");
    assert.ok((await query()).ok);
    const first = await report();
    assert.deepEqual(await video.evaluate(() => globalThis.__coverage__), { site: true });
    assert.equal(count(first, "MAIN", "readCreator"), 1);
    assert.equal(count(first, "ISOLATED", "startNavigation"), 1);
    assert.equal(count(first, "SW", "dispatch"), 1);
    assert.equal(count(first, "SW", "writePart"), 0);
    const again = await report();
    assert.equal(count(again, "MAIN", "readCreator"), 1);
    assert.equal(count(again, "ISOLATED", "startNavigation"), 1);
    assert.equal(count(again, "SW", "dispatch"), 1);

    await stopWorker(context, extension, worker.url());
    assert.ok((await query()).ok);
    const resumed = await report();
    assert.equal(count(resumed, "SW", "dispatch"), 2);
    assert.equal(count(resumed, "MAIN", "readCreator"), 1);
    await video.evaluate(() => {
        globalThis.document.dispatchEvent(new CustomEvent("bilirefill:request-manifest", { detail: true }));
    });
    await video.reload();
    const second = await report();
    assert.equal(count(second, "ISOLATED", "startNavigation"), 2);
    assert.equal(count(second, "MAIN", "readCreator"), 3);

    await loadMedia(video, false, 1);
    const logged = context.waitForEvent("console", {
        predicate: (message) => message.worker() === worker && message.type() === "log" && message.text().startsWith("{"),
        timeout: 5000,
    });
    await video.evaluate(() => {
        const preview = globalThis.document.body.appendChild(globalThis.document.createElement("video"));
        preview.dispatchEvent(new Event("ended"));
        preview.remove();
    });
    await video.locator("video").evaluate((media) => media.play());
    const json = (await logged).text();
    assert.ok(await video.locator("video").evaluate((media) => media.ended));
    const finished = JSON.parse(json);
    assert.equal(json, JSON.stringify(finished, null, 2));
    assert.ok(count(finished, "ISOLATED", "finishTracking") > 0);
    assert.ok(count(finished, "ISOLATED", "readManifest") > 0);
    assert.ok(count(finished, "SW", "writePart") > 0);
});
