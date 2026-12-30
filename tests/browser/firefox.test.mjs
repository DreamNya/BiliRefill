import assert from "node:assert/strict";
import test from "node:test";
import { firefox } from "playwright-core";

const levels = [0, 6, 20, 40, 41, 60, 100];
const themes = ["strawberry", "sky-soda"];

// 使用发行包的 SVG、遮罩和背景定位。放大杯身以便区分低水位，裁去右侧胶囊。
function row(theme, panel) {
    const cup = panel
        ? `<div class="bilirefill-panel">
               <div class="bilirefill-actions">
                   <button class="bilirefill-resume"><span class="bilirefill-cup"></span></button>
               </div>
           </div>`
        : '<span class="bilirefill-mark"><span class="bilirefill-badge" data-state="watched"></span></span>';
    return levels
        .map(
            (level) =>
                `<div class="sample bilirefill-cup-theme bilirefill-${theme}" style="--bilirefill-level:${level}%">${cup}</div>`
        )
        .join("");
}

async function waterPixels(page, panel) {
    const grid = page.locator("#cups");
    await grid.evaluate((element, html) => (element.innerHTML = html), themes.map((theme) => row(theme, panel)).join(""));
    const png = await grid.screenshot();
    return page.evaluate(async (base64) => {
        const bytes = Uint8Array.from(globalThis.atob(base64), (char) => char.charCodeAt(0));
        const image = await globalThis.createImageBitmap(new Blob([bytes], { type: "image/png" }));
        const canvas = globalThis.document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        const rows = [];
        for (let y = 0; y < image.height; y += 100) {
            const counts = [];
            for (let x = 0; x < image.width; x += 100) {
                // 只数杯内饱和的蓝色汽水，忽略浅色玻璃、深蓝轮廓和杯把。
                const { data } = ctx.getImageData(x + 10, y + 15, 58, 65);
                let count = 0;
                for (let i = 0; i < data.length; i += 4) {
                    if (data[i] < 140 && data[i + 1] > 145 && data[i + 2] > 220) {
                        count++;
                    }
                }
                counts.push(count);
            }
            rows.push(counts);
        }
        return rows;
    }, png.toString("base64"));
}

test("Firefox 发行版两款水杯的实际水位随进度上升，40% 到 41% 换波形时连续", async (t) => {
    const browser = await firefox.launch();
    t.after(() => browser.close());
    for (const entry of ["content", "history", "popup"]) {
        const page = await browser.newPage({ deviceScaleFactor: 1 });
        await page.setContent('<!doctype html><div id="cups"></div>');
        await page.addStyleTag({ path: `dist/release/firefox/${entry}.css` });
        await page.addStyleTag({
            content: `
                #cups { display:grid; grid-template-columns:repeat(${levels.length},100px); width:max-content; background:white }
                .sample { position:relative; height:100px; overflow:hidden }
                #cups .bilirefill-mark { width:224px }
                #cups .bilirefill-panel, #cups .bilirefill-badge { --cup:80px; position:absolute; inset:0 auto auto 0; padding:0 }
                #cups .bilirefill-resume { padding:0 }
                #cups .bilirefill-cup { margin:0 }
            `,
        });
        for (const panel of entry === "content" ? [false, true] : [false]) {
            const rows = await waterPixels(page, panel);
            for (const [i, theme] of themes.entries()) {
                const [empty, low, fifth, before, after, middle, full] = rows[i];
                const info = `${entry} ${panel ? "续播" : "角标"} ${theme} 蓝色像素数 ${rows[i]}`;
                assert.ok(empty < low && low < full * 0.3, info);
                assert.ok(low < fifth && fifth < before, info);
                assert.ok(Math.abs(before - after) < full * 0.08, info);
                assert.ok(after < middle && middle < full && full > 1000, info);
            }
        }
        await page.close();
    }
});
