import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright-core";

// 商店 PNG 留在 dist，标有 readmeName 的模板同时生成随仓库提交的 WebP。
const root = new URL("../", import.meta.url);
const outDir = new URL("dist/store-assets/", root);
const readmeDir = new URL("doc/images/", root);
const readmeWidth = 1920;

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
}

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

// Chrome / Edge 商店截图和宣传图要求 24 位无透明通道 PNG（ColorType 2）。
function encodeRgb24Png(width, height, rgbaBytes) {
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;

    const stride = width * 3 + 1;
    const raw = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++) {
        const rowOut = y * stride;
        raw[rowOut] = 0;
        const rowIn = y * width * 4;
        for (let x = 0; x < width; x++) {
            const src = rowIn + x * 4;
            const dst = rowOut + 1 + x * 3;
            raw[dst] = rgbaBytes[src];
            raw[dst + 1] = rgbaBytes[src + 1];
            raw[dst + 2] = rgbaBytes[src + 2];
        }
    }
    const idat = deflateSync(raw, { level: 9 });
    return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

async function dataUri(relativePath, mime) {
    const buf = await readFile(new URL(relativePath, root));
    return `data:${mime};base64,${buf.toString("base64")}`;
}

const assets = {
    iconSvg: await readFile(new URL("artwork/icon.svg", root), "utf8"),
    iconUri: await dataUri("artwork/icon.svg", "image/svg+xml"),
    coastDay: await dataUri("src/shared/coast-day.webp", "image/webp"),
    coastNight: await dataUri("src/shared/coast-night.webp", "image/webp"),
    historyLight: await dataUri("doc/images/history-light.webp", "image/webp"),
    historyDark: await dataUri("doc/images/history-dark.webp", "image/webp"),
    popupLight: await dataUri("doc/images/popup-light.webp", "image/webp"),
    popupDark: await dataUri("doc/images/popup-dark.webp", "image/webp"),
    transferLight: await dataUri("doc/images/transfer-light.webp", "image/webp"),
    transferDark: await dataUri("doc/images/transfer-dark.webp", "image/webp"),
};

const baseCss = `
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    font-family: "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", "Segoe UI", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
}
.brand-row {
    display: inline-flex;
    align-items: center;
    gap: 14px;
}
.brand-icon {
    width: 64px;
    height: 64px;
    transform: rotate(-7deg);
    filter: drop-shadow(0 3px 0 #ff80ac94);
    flex: none;
}
.brand-cn {
    font-size: 42px;
    font-weight: 900;
    line-height: 1.15;
    letter-spacing: 0.04em;
    color: #ffffff;
    -webkit-text-stroke: 8px #0b2a5c;
    paint-order: stroke fill;
    filter: drop-shadow(0 4px 0 #ff84ad);
}
.brand-en {
    position: relative;
    display: inline-block;
    margin-left: 6px;
    font: italic 900 24px/1.3 "Segoe UI", system-ui, sans-serif;
    color: #112f59;
}
.brand-en::after {
    content: "";
    position: absolute;
    left: 2%;
    bottom: -3px;
    width: 96%;
    border-top: 5px solid #60d7ff;
    border-radius: 50%;
    transform: rotate(-3deg);
}
.dark .brand-en {
    color: #f0f6ff;
}
.highlight {
    position: relative;
    display: inline-block;
    z-index: 1;
}
.highlight::after {
    content: "";
    position: absolute;
    left: -2px;
    right: -2px;
    bottom: 2px;
    height: 11px;
    border-radius: 55% 45% 62% 35%;
    background: #ff92b4;
    z-index: -1;
    transform: rotate(-1deg);
}
.dark .highlight::after {
    background: #ff5b97aa;
}
.highlight-blue::after {
    background: #60d7ff;
}
.dark .highlight-blue::after {
    background: #38bdf888;
}
.pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 16px;
    border-radius: 999px;
    font-size: 16px;
    font-weight: 700;
    background: #ffffff;
    color: #112f59;
    border: 2px solid #183865;
    box-shadow: 0 3px 0 #163862;
}
.pill-dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #ff4f8b;
    flex: none;
}
.pill-dot.blue { background: #1cbdff; }
.dark .pill {
    background: #1b2a45;
    color: #f0f6ff;
    border-color: #547196;
    box-shadow: 0 3px 0 #060f21;
}
.frame {
    background: #ffffff;
    border: 3px solid #183865;
    border-radius: 22px;
    box-shadow: 0 12px 0 #16386228, 0 24px 48px rgba(11, 42, 92, 0.18);
    overflow: hidden;
}
.dark .frame {
    background: #1b2a45;
    border-color: #547196;
    box-shadow: 0 12px 0 #050b18aa, 0 24px 48px rgba(0, 0, 0, 0.45);
}
`;

const templates = [
    {
        name: "screenshot-1-overview.png",
        width: 1280,
        height: 800,
        html: `<!doctype html><html><head><meta charset="utf-8"><style>
            ${baseCss}
            body {
                background:
                    radial-gradient(rgba(34, 82, 138, 0.09) 1.2px, transparent 1.5px) 0 0 / 18px 18px,
                    linear-gradient(180deg, #fffbf4 0%, #f1f9ff 100%);
                color: #112f59;
                position: relative;
            }
            .top-banner {
                position: absolute;
                top: 0; left: 0; right: 0;
                height: 220px;
                background: url("${assets.coastDay}") 75% 42% / cover no-repeat;
                opacity: 0.22;
                mask-image: linear-gradient(180deg, black 0%, transparent 100%);
                -webkit-mask-image: linear-gradient(180deg, black 0%, transparent 100%);
            }
            .wrap {
                position: relative;
                z-index: 2;
                width: 100%;
                height: 100%;
                padding: 40px 52px 36px;
                display: flex;
                flex-direction: column;
                gap: 24px;
            }
            .head {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 24px;
            }
            .head-left {
                display: flex;
                flex-direction: column;
                gap: 10px;
            }
            .tagline {
                font-size: 22px;
                font-weight: 900;
                color: #112f59;
                letter-spacing: 0.01em;
                white-space: nowrap;
            }
            .pills {
                display: grid;
                grid-template-columns: repeat(2, max-content);
                gap: 10px;
                justify-content: end;
            }
            .stage {
                position: relative;
                flex: 1;
                min-height: 0;
            }
            .history-card {
                position: absolute;
                top: 8px;
                left: 0;
                width: 970px;
                height: 500px;
                background: #fffbf4;
            }
            .history-card img {
                width: 100%;
                height: 100%;
                object-fit: cover;
                object-position: top center;
                display: block;
            }
            .popup-card {
                position: absolute;
                right: 0;
                bottom: 4px;
                width: 312px;
                background: #fffbf4;
                border-width: 3px;
                box-shadow: 0 14px 0 #16386238, 0 28px 52px rgba(11, 42, 92, 0.28);
            }
            .popup-card img {
                width: 100%;
                display: block;
            }
        </style></head><body>
            <div class="top-banner"></div>
            <div class="wrap">
                <div class="head">
                    <div class="head-left">
                        <div class="brand-row">
                            <img class="brand-icon" src="${assets.iconUri}" />
                            <span class="brand-cn">哔哩续杯</span>
                            <span class="brand-en">BiliRefill</span>
                        </div>
                        <div class="tagline">干杯容易，<span class="highlight">续杯更加贴心～</span> Bilibili 视频历史与偏好记录助手</div>
                    </div>
                    <div class="pills">
                        <span class="pill"><span class="pill-dot"></span>封面进度角标</span>
                        <span class="pill"><span class="pill-dot blue"></span>分 P 断点续播</span>
                        <span class="pill"><span class="pill-dot"></span>UP 主独立倍速</span>
                        <span class="pill"><span class="pill-dot blue"></span>本地持久化 &amp; 自动备份</span>
                    </div>
                </div>
                <div class="stage">
                    <div class="frame history-card">
                        <img src="${assets.historyLight}" />
                    </div>
                    <div class="frame popup-card">
                        <img src="${assets.popupLight}" />
                    </div>
                </div>
            </div>
        </body></html>`,
    },
    {
        name: "screenshot-2-history-light.png",
        readmeName: "showcase-history.webp",
        width: 1280,
        height: 800,
        html: `<!doctype html><html><head><meta charset="utf-8"><style>
            ${baseCss}
            body {
                background:
                    radial-gradient(rgba(34, 82, 138, 0.09) 1.2px, transparent 1.5px) 0 0 / 18px 18px,
                    linear-gradient(180deg, #fffbf4 0%, #eef7ff 100%);
                color: #112f59;
            }
            .wrap {
                width: 100%;
                height: 100%;
                padding: 34px 44px 36px;
                display: flex;
                flex-direction: column;
                gap: 22px;
            }
            .header {
                display: flex;
                align-items: flex-end;
                justify-content: space-between;
                gap: 24px;
            }
            .title {
                font-size: 36px;
                font-weight: 900;
                line-height: 1.25;
                color: #112f59;
            }
            .sub {
                margin-top: 6px;
                font-size: 18px;
                color: #4c607b;
                font-weight: 600;
            }
            .badges {
                display: flex;
                gap: 10px;
                flex-shrink: 0;
            }
            .shot-box {
                flex: 1;
                min-height: 0;
                display: flex;
                align-items: center;
                justify-content: center;
                background: #fffbf4;
                padding: 10px;
            }
            .shot-box img {
                width: 100%;
                height: 100%;
                object-fit: contain;
                border-radius: 12px;
                display: block;
            }
        </style></head><body>
            <div class="wrap">
                <div class="header">
                    <div>
                        <div class="title"><span class="highlight">本地观看历史</span> · 精准检索与分 P 进度管理</div>
                        <div class="sub">IndexedDB 持久记录每个分 P 播放位置 · 支持按标题 / BV 号搜索、状态 / 日期 / 时长筛选</div>
                    </div>
                    <div class="badges">
                        <span class="pill"><span class="pill-dot"></span>封面水位进度</span>
                        <span class="pill"><span class="pill-dot blue"></span>多 P 聚合展开</span>
                    </div>
                </div>
                <div class="frame shot-box">
                    <img src="${assets.historyLight}" />
                </div>
            </div>
        </body></html>`,
    },
    {
        name: "screenshot-3-dark-mode.png",
        readmeName: "showcase-dark.webp",
        width: 1280,
        height: 800,
        html: `<!doctype html><html><head><meta charset="utf-8"><style>
            ${baseCss}
            body {
                background:
                    radial-gradient(rgba(150, 202, 255, 0.11) 1.2px, transparent 1.5px) 0 0 / 18px 18px,
                    linear-gradient(180deg, #0c1426 0%, #13213d 100%);
                color: #f0f6ff;
                position: relative;
            }
            .top-banner {
                position: absolute;
                top: 0; left: 0; right: 0;
                height: 220px;
                background: url("${assets.coastNight}") 75% 42% / cover no-repeat;
                opacity: 0.32;
                mask-image: linear-gradient(180deg, black 0%, transparent 100%);
                -webkit-mask-image: linear-gradient(180deg, black 0%, transparent 100%);
            }
            .wrap {
                position: relative;
                z-index: 2;
                width: 100%;
                height: 100%;
                padding: 36px 46px 36px;
                display: flex;
                flex-direction: column;
                gap: 24px;
            }
            .header {
                display: flex;
                align-items: flex-end;
                justify-content: space-between;
                gap: 20px;
            }
            .title {
                font-size: 35px;
                font-weight: 900;
                color: #f0f6ff;
                line-height: 1.25;
            }
            .sub {
                margin-top: 6px;
                font-size: 18px;
                color: #b5c8e3;
                font-weight: 500;
            }
            .cols {
                flex: 1;
                min-height: 0;
                display: grid;
                grid-template-columns: 320px 1fr;
                gap: 28px;
                align-items: center;
            }
            .popup-frame {
                background: #10192e;
            }
            .popup-frame img {
                width: 100%;
                display: block;
            }
            .right-col {
                display: flex;
                flex-direction: column;
                gap: 18px;
                height: 100%;
                justify-content: center;
            }
            .hist-frame {
                background: #10192e;
                padding: 8px;
            }
            .hist-frame img {
                width: 100%;
                display: block;
                border-radius: 12px;
            }
            .feature-strip {
                display: grid;
                grid-template-columns: repeat(3, 1fr);
                gap: 14px;
            }
            .mini-card {
                background: #182742;
                border: 2px solid #3c567d;
                border-radius: 16px;
                padding: 14px 16px;
            }
            .mini-card h3 {
                font-size: 17px;
                color: #60d7ff;
                margin-bottom: 4px;
            }
            .mini-card p {
                font-size: 14px;
                color: #c7d8ee;
                line-height: 1.45;
            }
        </style></head><body class="dark">
            <div class="top-banner"></div>
            <div class="wrap">
                <div class="header">
                    <div>
                        <div class="title"><span class="highlight highlight-blue">日间 / 夜间主题</span> · 个性化角标与 UP 主偏好</div>
                        <div class="sub">经典黑 / 莓莓气泡 / 晴空苏打三款进度角标 · 自动按 UP 主记住专属播放倍速与 AI 中文字幕</div>
                    </div>
                    <span class="pill"><span class="pill-dot blue"></span>跟随系统深色模式</span>
                </div>
                <div class="cols">
                    <div class="frame popup-frame">
                        <img src="${assets.popupDark}" />
                    </div>
                    <div class="right-col">
                        <div class="frame hist-frame">
                            <img src="${assets.historyDark}" />
                        </div>
                        <div class="feature-strip">
                            <div class="mini-card">
                                <h3>三款进度主题</h3>
                                <p>莓莓气泡与晴空苏打杯中水位随观看进度同步变化</p>
                            </div>
                            <div class="mini-card">
                                <h3>UP 主独立倍速</h3>
                                <p>听课倍速与音乐原速互不干扰，切换视频自动生效</p>
                            </div>
                            <div class="mini-card">
                                <h3>播放页一键续播</h3>
                                <p>悬浮续播面板支持自由拖拽，重开长视频秒回上次位置</p>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </body></html>`,
    },
    {
        name: "screenshot-4-backup-light.png",
        readmeName: "showcase-backup.webp",
        width: 1280,
        height: 800,
        html: `<!doctype html><html><head><meta charset="utf-8"><style>
            ${baseCss}
            body {
                background:
                    radial-gradient(rgba(34, 82, 138, 0.09) 1.2px, transparent 1.5px) 0 0 / 18px 18px,
                    linear-gradient(180deg, #fffbf4 0%, #eff8ff 100%);
                color: #112f59;
            }
            .wrap {
                width: 100%;
                height: 100%;
                padding: 36px 48px;
                display: grid;
                grid-template-columns: 440px 1fr;
                gap: 40px;
                align-items: center;
            }
            .left {
                display: flex;
                flex-direction: column;
                gap: 20px;
            }
            .title {
                font-size: 38px;
                font-weight: 900;
                line-height: 1.25;
                color: #112f59;
            }
            .desc {
                font-size: 18px;
                color: #4c607b;
                line-height: 1.65;
            }
            .card-list {
                display: flex;
                flex-direction: column;
                gap: 14px;
            }
            .info-card {
                background: #ffffff;
                border: 2px solid #183865;
                border-radius: 18px;
                padding: 16px 20px;
                box-shadow: 0 4px 0 #163862;
            }
            .info-card h3 {
                font-size: 19px;
                font-weight: 800;
                color: #112f59;
                margin-bottom: 4px;
            }
            .info-card p {
                font-size: 15px;
                color: #4c607b;
                line-height: 1.5;
            }
            .shot-frame {
                height: 720px;
                background: #fffbf4;
                padding: 8px;
                display: flex;
                align-items: center;
                justify-content: center;
            }
            .shot-frame img {
                width: 100%;
                height: 100%;
                object-fit: contain;
                border-radius: 12px;
                display: block;
            }
        </style></head><body>
            <div class="wrap">
                <div class="left">
                    <div class="brand-row">
                        <img class="brand-icon" style="width:48px;height:48px" src="${assets.iconUri}" />
                        <span class="brand-cn" style="font-size:32px;-webkit-text-stroke:6px #0b2a5c">哔哩续杯</span>
                    </div>
                    <div class="title">轻松<span class="highlight">备份与迁移</span><br/>换设备也能接着看</div>
                    <div class="desc">将观看历史、UP 主偏好和扩展设置导出为 JSON，<br/>换到新设备后，按需选择要导入的内容。</div>
                    <div class="card-list">
                        <div class="info-card">
                            <h3>先预检，再导入</h3>
                            <p>只合并新增和较新的观看记录，<br/>本机已删除的记录不会被恢复。</p>
                        </div>
                        <div class="info-card">
                            <h3>兼容旧版油猴脚本备份</h3>
                            <p>在油猴中导出包含脚本存储的备份。<br/>支持从 JSON、TXT 或 ZIP 文件导入观看历史。</p>
                        </div>
                        <div class="info-card">
                            <h3>WebDAV 定时自动备份</h3>
                            <p>备份按设备分目录保存，支持分卷。<br/>你可以设置备份间隔和保留份数。</p>
                        </div>
                    </div>
                </div>
                <div class="frame shot-frame">
                    <img src="${assets.transferLight}" />
                </div>
            </div>
        </body></html>`,
    },
    {
        name: "screenshot-5-privacy-dark.png",
        width: 1280,
        height: 800,
        html: `<!doctype html><html><head><meta charset="utf-8"><style>
            ${baseCss}
            body {
                background:
                    radial-gradient(rgba(150, 202, 255, 0.11) 1.2px, transparent 1.5px) 0 0 / 18px 18px,
                    linear-gradient(180deg, #0c1426 0%, #152442 100%);
                color: #f0f6ff;
            }
            .wrap {
                width: 100%;
                height: 100%;
                padding: 36px 48px;
                display: grid;
                grid-template-columns: 1fr 440px;
                gap: 40px;
                align-items: center;
            }
            .shot-frame {
                height: 720px;
                background: #10192e;
                padding: 8px;
                display: flex;
                align-items: center;
                justify-content: center;
            }
            .shot-frame img {
                width: 100%;
                height: 100%;
                object-fit: contain;
                border-radius: 12px;
                display: block;
            }
            .right {
                display: flex;
                flex-direction: column;
                gap: 20px;
            }
            .title {
                font-size: 38px;
                font-weight: 900;
                line-height: 1.25;
                color: #f0f6ff;
            }
            .desc {
                font-size: 18px;
                color: #b5c8e3;
                line-height: 1.65;
            }
            .card-list {
                display: flex;
                flex-direction: column;
                gap: 14px;
            }
            .info-card {
                background: #1b2a45;
                border: 2px solid #547196;
                border-radius: 18px;
                padding: 16px 20px;
                box-shadow: 0 4px 0 #060f21;
            }
            .info-card h3 {
                font-size: 19px;
                font-weight: 800;
                color: #60d7ff;
                margin-bottom: 4px;
            }
            .info-card p {
                font-size: 15px;
                color: #cdddf2;
                line-height: 1.5;
            }
            .footer-pills {
                display: flex;
                flex-wrap: wrap;
                gap: 10px;
            }
        </style></head><body class="dark">
            <div class="wrap">
                <div class="frame shot-frame">
                    <img src="${assets.transferDark}" />
                </div>
                <div class="right">
                    <div class="title"><span class="highlight highlight-blue">本地优先</span> · 隐私透明<br/>代码完全开源</div>
                    <div class="desc">开发者不运营数据服务器，所有联网功能默认关闭，按需授权、随时撤销。</div>
                    <div class="card-list">
                        <div class="info-card">
                            <h3>默认纯本地运行</h3>
                            <p>记录进度、封面角标、一键续播与本地搜索完全无需联网，无广告、无第三方统计。</p>
                        </div>
                        <div class="info-card">
                            <h3>最小化按需授权</h3>
                            <p>WebDAV 仅申请你填写的单个 HTTPS 域名权限，断开即自动撤销；凭据支持本地 AES-256-GCM 加密。</p>
                        </div>
                        <div class="info-card">
                            <h3>开源可审计（GPL-3.0）</h3>
                            <p>基于 Manifest V3 与 TypeScript 构建，不含任何远程加载脚本，安全可靠。</p>
                        </div>
                    </div>
                    <div class="footer-pills">
                        <span class="pill"><span class="pill-dot blue"></span>Manifest V3</span>
                        <span class="pill"><span class="pill-dot"></span>GPL-3.0 开源</span>
                    </div>
                </div>
            </div>
        </body></html>`,
    },
    {
        name: "promo-small-440x280.png",
        width: 440,
        height: 280,
        html: `<!doctype html><html><head><meta charset="utf-8"><style>
            ${baseCss}
            body {
                position: relative;
                background: #79d7ff url("${assets.coastDay}") 88% 55% / cover no-repeat;
                color: #112f59;
            }
            .overlay {
                position: absolute;
                inset: 0;
                background: linear-gradient(108deg, rgba(255, 251, 244, 0.96) 0%, rgba(242, 250, 255, 0.92) 62%, rgba(242, 250, 255, 0.25) 100%);
            }
            .wrap {
                position: relative;
                z-index: 2;
                width: 100%;
                height: 100%;
                padding: 26px 24px 22px;
                display: flex;
                flex-direction: column;
                justify-content: space-between;
            }
            .top {
                display: flex;
                align-items: center;
                gap: 12px;
            }
            .icon {
                width: 66px;
                height: 66px;
                transform: rotate(-7deg);
                filter: drop-shadow(0 3px 0 #ff80ac94);
                flex: none;
            }
            .titles {
                display: flex;
                flex-direction: column;
                gap: 2px;
            }
            .cn {
                font-size: 38px;
                font-weight: 900;
                line-height: 1.15;
                color: #ffffff;
                -webkit-text-stroke: 7px #0b2a5c;
                paint-order: stroke fill;
                filter: drop-shadow(0 3.5px 0 #ff84ad);
            }
            .en {
                font: italic 900 18px/1.2 "Segoe UI", system-ui, sans-serif;
                color: #112f59;
                margin-left: 2px;
            }
            .mid {
                max-width: 392px;
            }
            .sub {
                font-size: 19px;
                font-weight: 900;
                color: #0b2a5c;
                line-height: 1.35;
                white-space: nowrap;
            }
            .tags {
                display: flex;
                gap: 8px;
                flex-wrap: wrap;
            }
            .tag {
                padding: 5px 11px;
                border-radius: 999px;
                font-size: 13px;
                font-weight: 800;
                background: #ffffff;
                color: #0b2a5c;
                border: 2px solid #0b2a5c;
                box-shadow: 0 2px 0 #0b2a5c;
            }
            .tag.pink { background: #ffe5ee; }
            .tag.blue { background: #e1f6ff; }
        </style></head><body>
            <div class="overlay"></div>
            <div class="wrap">
                <div class="top">
                    <img class="icon" src="${assets.iconUri}" />
                    <div class="titles">
                        <div class="cn">哔哩续杯</div>
                        <div class="en">BiliRefill</div>
                    </div>
                </div>
                <div class="mid">
                    <div class="sub">Bilibili <span class="highlight">视频历史与偏好</span>记录助手</div>
                </div>
                <div class="tags">
                    <span class="tag pink">封面进度角标</span>
                    <span class="tag blue">本地持久记录</span>
                    <span class="tag">自动备份</span>
                </div>
            </div>
        </body></html>`,
    },
    {
        name: "promo-marquee-1400x560.png",
        readmeName: "banner.webp",
        width: 1400,
        height: 560,
        html: `<!doctype html><html><head><meta charset="utf-8"><style>
            ${baseCss}
            body {
                position: relative;
                background: #79d7ff url("${assets.coastDay}") 82% 52% / cover no-repeat;
                color: #112f59;
            }
            .overlay {
                position: absolute;
                inset: 0;
                background: linear-gradient(98deg, rgba(255, 251, 244, 0.97) 0%, rgba(244, 250, 255, 0.93) 48%, rgba(244, 250, 255, 0.35) 100%);
            }
            .wrap {
                position: relative;
                z-index: 2;
                width: 100%;
                height: 100%;
                padding: 48px 56px;
                display: grid;
                grid-template-columns: 560px 1fr;
                gap: 36px;
                align-items: center;
            }
            .left {
                display: flex;
                flex-direction: column;
                gap: 20px;
            }
            .brand-icon { width: 82px; height: 82px; }
            .brand-cn { font-size: 56px; -webkit-text-stroke: 10px #0b2a5c; }
            .brand-en { font-size: 30px; }
            .headline {
                font-size: 34px;
                font-weight: 900;
                color: #0b2a5c;
                line-height: 1.3;
            }
            .desc {
                font-size: 19px;
                color: #365070;
                font-weight: 600;
                line-height: 1.55;
            }
            .pills {
                display: grid;
                grid-template-columns: repeat(2, max-content);
                gap: 10px;
            }
            .right {
                position: relative;
                height: 460px;
            }
            .hist {
                position: absolute;
                top: 24px;
                left: 0;
                width: 660px;
                height: 344px;
                background: #fffbf4;
                padding: 6px;
                transform: rotate(-1.5deg);
            }
            .hist img {
                width: 100%;
                height: 100%;
                object-fit: contain;
                display: block;
                border-radius: 12px;
            }
            .pop {
                position: absolute;
                right: 0;
                bottom: 4px;
                width: 245px;
                background: #fffbf4;
                transform: rotate(2deg);
                box-shadow: 0 12px 0 #16386238, 0 24px 44px rgba(11, 42, 92, 0.28);
            }
            .pop img {
                width: 100%;
                display: block;
            }
        </style></head><body>
            <div class="overlay"></div>
            <div class="wrap">
                <div class="left">
                    <div class="brand-row">
                        <img class="brand-icon" src="${assets.iconUri}" />
                        <span class="brand-cn">哔哩续杯</span>
                        <span class="brand-en">BiliRefill</span>
                    </div>
                    <div class="headline">干杯容易，<span class="highlight">续杯更加贴心～</span></div>
                    <div class="desc">在本地记录 Bilibili 视频的分 P 进度与 UP 主播放偏好，<br/>支持封面进度角标、一键续播与自动备份。</div>
                    <div class="pills">
                        <span class="pill"><span class="pill-dot"></span>封面进度角标</span>
                        <span class="pill"><span class="pill-dot blue"></span>分 P 断点续播</span>
                        <span class="pill"><span class="pill-dot"></span>UP 主独立倍速</span>
                        <span class="pill"><span class="pill-dot blue"></span>WebDAV 自动备份</span>
                    </div>
                </div>
                <div class="right">
                    <div class="frame hist"><img src="${assets.historyLight}" /></div>
                    <div class="frame pop"><img src="${assets.popupLight}" /></div>
                </div>
            </div>
        </body></html>`,
    },
];

async function renderTemplate(page, item, format) {
    await page.setContent(item.html, { waitUntil: "load" });
    await page.evaluate(() => globalThis.document.fonts.ready);
    const screenshot = await page.screenshot({ type: "png", scale: "device" });
    const width = format === "webp" ? readmeWidth : item.width;
    const height = Math.round((item.height * width) / item.width);
    const base64 = await page.evaluate(
        async ({ b64, w, h, format }) => {
            const img = new globalThis.Image();
            img.src = "data:image/png;base64," + b64;
            await img.decode();
            if (img.naturalWidth !== w || img.naturalHeight !== h) {
                throw new Error(`截图尺寸异常：${img.naturalWidth}×${img.naturalHeight}，预期 ${w}×${h}`);
            }
            const canvas = globalThis.document.createElement("canvas");
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext("2d");
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0);
            if (format === "webp") {
                // Chromium 在质量为 1 时切换到无损编码，0.99 保留小字细节并减小体积。
                const webp = canvas.toDataURL("image/webp", 0.99);
                if (!webp.startsWith("data:image/webp;base64,")) {
                    throw new Error("浏览器无法生成 WebP 图片");
                }
                return webp.split(",")[1];
            }
            const data = ctx.getImageData(0, 0, w, h).data;
            let binary = "";
            const chunk = 0x8000;
            for (let i = 0; i < data.length; i += chunk) {
                binary += String.fromCharCode(...data.subarray(i, i + chunk));
            }
            return globalThis.btoa(binary);
        },
        { b64: screenshot.toString("base64"), w: width, h: height, format }
    );
    const bytes = Buffer.from(base64, "base64");
    const output = format === "webp" ? bytes : encodeRgb24Png(width, height, bytes);
    const [name, dir] = format === "webp" ? [item.readmeName, readmeDir] : [item.name, outDir];
    await writeFile(new URL(name, dir), output);
    console.log(`${name}: ${width}x${height} (${(output.length / 1024).toFixed(1)} KiB)`);
    return output.length;
}

await mkdir(outDir, { recursive: true });
await copyFile(new URL("extension/icons/icon-128.png", root), new URL("chrome-icon-128.png", outDir));

const browser = await chromium.launch({ channel: "chromium" });
try {
    const page = await browser.newPage();

    const edgeIconB64 = await page.evaluate(async (svg) => {
        const size = 300;
        const padding = 24;
        const width = size - 2 * padding;
        const img = new globalThis.Image();
        const sized = svg.replace("<svg ", `<svg width="${width}" height="${width}" `);
        img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(sized);
        await img.decode();
        const canvas = globalThis.document.createElement("canvas");
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext("2d");
        const large = globalThis.document.createElement("canvas");
        large.width = large.height = width * 4;
        const raster = large.getContext("2d");
        raster.drawImage(img, 0, 0, large.width, large.height);
        raster.globalCompositeOperation = "copy";
        raster.drawImage(large, 0, 0, width * 4, width * 4, 0, 0, width * 2, width * 2);
        ctx.drawImage(large, 0, 0, width * 2, width * 2, padding, padding, width, width);
        return canvas.toDataURL("image/png").split(",")[1];
    }, assets.iconSvg);
    await writeFile(new URL("edge-icon-300.png", outDir), Buffer.from(edgeIconB64, "base64"));

    let readmeBytes = 0;
    for (const item of templates) {
        const viewport = { width: item.width, height: item.height };
        await page.setViewportSize(viewport);
        await renderTemplate(page, item, "png");
        if (item.readmeName) {
            // 保持模板布局，按目标像素密度重新渲染文字、矢量图和原始截图。
            const readmePage = await browser.newPage({ viewport, deviceScaleFactor: readmeWidth / item.width });
            readmeBytes += await renderTemplate(readmePage, item, "webp");
            await readmePage.close();
        }
    }
    console.log(`README WebP 合计：${(readmeBytes / 1_000_000).toFixed(2)} MB（${readmeBytes} 字节）`);
} finally {
    await browser.close();
}
