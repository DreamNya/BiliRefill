import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";

// 仅在更改原稿后运行，常规构建直接使用随仓库提交的 PNG。
const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("extension/manifest.json", root), "utf8"));
const sizes = Object.keys({ ...manifest.icons, ...manifest.action.default_icon }).map(Number);
const browser = await chromium.launch({ channel: "chromium" });
try {
    const page = await browser.newPage();
    await mkdir(new URL("extension/icons/", root), { recursive: true });
    for (const size of sizes) {
        const source = size <= 24 ? "icon-small.svg" : "icon.svg";
        const svg = await readFile(new URL("artwork/" + source, root), "utf8");
        const png = await page.evaluate(
            async ({ svg, size }) => {
                // 商店用图保留 16px 透明边距，工具栏图标尽量占满画布。
                const padding = size === 128 ? 16 : 0;
                const width = size - 2 * padding;
                const image = new globalThis.Image();
                const sized = svg.replace("<svg ", `<svg width="${width}" height="${width}" `);
                image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(sized);
                await image.decode();
                const canvas = globalThis.document.createElement("canvas");
                canvas.width = canvas.height = size;
                const ctx = canvas.getContext("2d");
                // 先高分辨率光栅化，再缩小以平滑斜线和杯把。
                const large = globalThis.document.createElement("canvas");
                large.width = large.height = width * 8;
                const raster = large.getContext("2d");
                raster.drawImage(image, 0, 0, large.width, large.height);
                raster.globalCompositeOperation = "copy";
                for (const side of [width * 8, width * 4]) {
                    raster.drawImage(large, 0, 0, side, side, 0, 0, side / 2, side / 2);
                }
                ctx.drawImage(large, 0, 0, width * 2, width * 2, padding, padding, width, width);
                return canvas.toDataURL().split(",")[1];
            },
            { svg, size }
        );
        await writeFile(new URL(`extension/icons/icon-${size}.png`, root), Buffer.from(png, "base64"));
    }
} finally {
    await browser.close();
}
