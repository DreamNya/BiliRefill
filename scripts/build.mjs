import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as esbuild from "esbuild";
import { devId, devKey, githubId, githubKey } from "./extension-id.mjs";

const {
    values: { dev, watch: watching, coverage, package: release },
} = parseArgs({
    options: {
        dev: { type: "boolean", default: false },
        watch: { type: "boolean", default: false },
        coverage: { type: "boolean", default: false },
        package: { type: "string" },
    },
});
if (dev ? release !== undefined : !["github", "store", "firefox"].includes(release)) {
    throw new Error("请选择 --dev、--package github、--package store 或 --package firefox 其中一种构建方式");
}
if (!dev && (watching || coverage)) {
    throw new Error("--watch 和 --coverage 仅用于 --dev 构建");
}
if (watching && coverage) {
    throw new Error("--watch 和 --coverage 不能同时使用");
}
const target = dev ? "dev" : release;
const firefox = target === "firefox";
const { key, id } = {
    dev: { key: devKey, id: devId },
    github: { key: githubKey, id: githubId },
    store: { id: "由商店分配 ID" },
    firefox: { id: "使用 Firefox 清单中的 Gecko ID" },
}[target];

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist");
const outdir = dev ? join(dist, "dev") : join(dist, "release", target);
const extension = join(root, "extension");

const common = {
    absWorkingDir: root,
    outdir,
    loader: { ".webp": "file", ".svg": "dataurl" },
    assetNames: "images/[name]",
    platform: "browser",
    target: "es2022",
    bundle: true,
    splitting: false,
    sourcemap: watching,
    minifySyntax: !watching,
    charset: "utf8",
    define: { __DEV__: String(watching), __DEV_BUILD__: String(dev), __FIREFOX__: String(firefox) },
    logLevel: "info",
};

const background = { in: "src/background/main.ts", out: "background" };
const contentScripts = [
    { in: "src/content/main.ts", out: "content" },
    { in: "src/content/player-manifest.ts", out: "player-manifest" },
];
const builds = [
    {
        ...common,
        format: "iife",
        entryPoints: [
            ...(coverage ? [] : contentScripts),
            { in: "src/content/scheme-init.ts", out: "scheme-init" },
            { in: "src/content/popup.ts", out: "popup" },
            { in: firefox ? "src/content/firefox-popup.css" : "src/content/popup.css", out: "popup" },
            { in: "src/history/main.ts", out: "history" },
            { in: firefox ? "src/history/firefox.css" : "src/history/styles.css", out: "history" },
            { in: "src/webdav/main.ts", out: "webdav" },
            { in: "src/webdav/styles.css", out: "webdav" },
            { in: "src/transfer/main.ts", out: "transfer" },
            { in: "src/transfer/styles.css", out: "transfer" },
            { in: firefox ? "src/content/firefox.css" : "src/content/styles.css", out: "content" },
        ],
    },
    {
        ...common,
        format: "esm",
        entryPoints: [...(coverage ? [] : [background]), { in: "src/history/worker/main.ts", out: "history-worker" }],
    },
];
if (coverage) {
    const { coveragePlugin } = await import("./coverage.mjs");
    builds.push({
        ...common,
        entryPoints: [background, ...contentScripts],
        format: "iife",
        minifySyntax: false,
        sourcemap: "external",
        write: false,
        plugins: [coveragePlugin()],
    });
}

// 只同步静态文件，避免覆盖 esbuild 正在写入的脚本和样式。
const copied = new Set();
function copyManifest(source, output) {
    const manifest = JSON.parse(readFileSync(source, "utf8"));
    if ("key" in manifest) {
        throw new Error("源清单不能包含 key，各版本公钥由构建脚本注入");
    }
    if (dev) {
        manifest.name += " [DEV]";
        manifest.short_name += " [DEV]";
        manifest.action.default_title += " [DEV]";
    }
    if (key) {
        manifest.key = key;
        writeFileSync(output, JSON.stringify(manifest, null, 4) + "\n");
    } else {
        copyFileSync(source, output);
    }
}

function syncAssets() {
    const assets = new Set();
    for (const file of readdirSync(extension, { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) {
            continue;
        }
        const source = join(file.parentPath, file.name);
        const name = relative(extension, source);
        if (
            name !== "manifest.json" &&
            !name.endsWith(".html") &&
            !name.startsWith(`icons${sep}`) &&
            !name.startsWith(`_locales${sep}`)
        ) {
            continue;
        }
        const output = join(outdir, name);
        mkdirSync(dirname(output), { recursive: true });
        if (name === "manifest.json") {
            copyManifest(firefox ? join(root, "config/firefox/manifest.json") : source, output);
        } else {
            copyFileSync(source, output);
        }
        assets.add(output);
        copied.add(output);
    }
    for (const target of copied) {
        if (!assets.has(target)) {
            rmSync(target, { force: true });
            copied.delete(target);
        }
    }
}

function verifyManifest() {
    const manifest = JSON.parse(readFileSync(join(outdir, "manifest.json"), "utf8"));
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (manifest.key !== key) {
        throw new Error("清单公钥与构建目标不符");
    }
    if (manifest.version !== pkg.version) {
        throw new Error("清单和 package.json 的版本不一致");
    }
    const { background, content_scripts: scripts } = manifest;
    const entry = firefox ? background?.scripts?.[0] : background?.service_worker;
    if (
        firefox &&
        (background?.scripts?.length !== 1 || background.service_worker || !manifest.browser_specific_settings?.gecko?.id)
    ) {
        throw new Error("请检查 Firefox 后台脚本与 Gecko ID");
    }
    if (manifest.manifest_version !== 3 || background?.type !== "module" || entry !== "background.js" || !scripts?.length) {
        throw new Error("请检查 MV3 清单的后台和内容脚本配置");
    }
    const files = new Set(
        readdirSync(outdir, { recursive: true, withFileTypes: true })
            .filter((file) => file.isFile())
            .map((file) => relative(outdir, join(file.parentPath, file.name)).replaceAll(sep, "/"))
    );
    const popup = manifest.action?.default_popup;
    const popupHtml = readFileSync(join(outdir, "popup.html"), "utf8");
    if (popup !== "popup.html" || !popupHtml.includes('src="popup.js"') || !popupHtml.includes('href="popup.css"')) {
        throw new Error("请检查工具栏弹窗及其脚本和样式入口");
    }
    if (firefox && (manifest.options_page || manifest.options_ui?.open_in_tab !== true)) {
        throw new Error("Firefox 迁移工具须通过 options_ui 在独立标签页打开");
    }
    const transfer = firefox ? manifest.options_ui.page : manifest.options_page;
    const html = readFileSync(join(outdir, "transfer.html"), "utf8");
    if (transfer !== "transfer.html" || !html.includes('src="transfer.js"') || !html.includes('href="transfer.css"')) {
        throw new Error("请检查迁移工具页及其入口");
    }
    const webdav = readFileSync(join(outdir, "webdav.html"), "utf8");
    if (!html.includes('href="webdav.html"') || !webdav.includes('src="webdav.js"') || !webdav.includes('href="webdav.css"')) {
        throw new Error("请检查 WebDAV 工具页及入口");
    }
    const history = readFileSync(join(outdir, "history.html"), "utf8");
    if (
        !popupHtml.includes('href="history.html"') ||
        !popupHtml.includes('href="transfer.html"') ||
        !history.includes('src="history.js"') ||
        !history.includes('href="history.css"') ||
        !readFileSync(join(outdir, "history.js"), "utf8").includes("history-worker.js")
    ) {
        throw new Error("请检查弹窗链接、观看历史页及其 Worker 入口");
    }
    const refs = [
        entry,
        "scheme-init.js",
        popup,
        "popup.js",
        "popup.css",
        "history.html",
        "history.js",
        "history.css",
        "history-worker.js",
        "webdav.html",
        "webdav.css",
        "webdav.js",
        transfer,
        "transfer.js",
        "transfer.css",
        "images/coast-day.webp",
        "images/coast-night.webp",
    ];
    for (const icons of [manifest.icons, manifest.action.default_icon]) {
        for (const [key, file] of Object.entries(icons)) {
            if (!/^\d+$/.test(key) || file !== `icons/icon-${key}.png` || !files.has(file)) {
                throw new Error(`清单中的 ${key}px 图标路径无效：${file}`);
            }
            // PNG 的 IHDR 块以两个大端整数记录宽高。
            const png = readFileSync(join(outdir, file));
            if (
                png.length < 24 ||
                png.toString("ascii", 1, 4) !== "PNG" ||
                png.readUInt32BE(16) !== Number(key) ||
                png.readUInt32BE(20) !== Number(key)
            ) {
                throw new Error(`图标格式或尺寸不符：${file}`);
            }
            refs.push(file);
        }
    }
    const bridge = scripts.find((script) => script.world === "MAIN");
    const content = scripts.find((script) => script.world === "ISOLATED");
    if (
        scripts.length !== 2 ||
        bridge?.matches?.join() !== "https://www.bilibili.com/video/*" ||
        bridge.run_at !== "document_start" ||
        bridge.js?.join() !== "player-manifest.js" ||
        content?.js?.join() !== "content.js" ||
        content.css?.join() !== "content.css"
    ) {
        throw new Error("仅允许播放器身份脚本在播放页 MAIN 环境运行");
    }
    for (const script of scripts) {
        refs.push(...(script.js ?? []), ...(script.css ?? []));
    }
    if (manifest.default_locale) {
        const localeFile = `_locales/${manifest.default_locale}/messages.json`;
        if (!files.has(localeFile)) {
            throw new Error(`缺少默认语言文件：${localeFile}`);
        }
        const messages = JSON.parse(readFileSync(join(outdir, localeFile), "utf8"));
        for (const text of [manifest.name, manifest.short_name, manifest.description, manifest.action?.default_title]) {
            for (const [, msgKey] of String(text ?? "").matchAll(/__MSG_(\w+)__/g)) {
                if (typeof messages[msgKey]?.message !== "string" || !messages[msgKey].message.trim()) {
                    throw new Error(`默认语言文件缺少消息键：${msgKey}`);
                }
            }
        }
        refs.push(localeFile);
    }
    for (const name of refs) {
        if (
            !files.has(name) ||
            !/^(?:background\.js|history-worker\.js|player-manifest\.js|scheme-init\.js|content\.(?:js|css)|(?:popup|transfer|history|webdav)\.(?:js|css|html)|icons\/[\w.-]+\.png|images\/coast-(?:day|night)\.webp|_locales\/[\w-]+\/messages\.json)$/.test(
                name
            )
        ) {
            throw new Error(`manifest.json 引用了缺失的文件：${name}`);
        }
    }
    files.delete("manifest.json");
    for (const name of files) {
        if (!refs.includes(name)) {
            throw new Error(`发现未声明的发布文件：${name}`);
        }
    }
    return { version: manifest.version, files: ["manifest.json", ...files] };
}

async function watchTypes() {
    const { default: ts } = await import("typescript");
    const host = ts.createSolutionBuilderWithWatchHost(ts.sys);
    ts.createSolutionBuilderWithWatch(host, [join(root, "tsconfig.json")], { preserveWatchOutput: true }).build();
}

rmSync(outdir, { recursive: true, force: true });
syncAssets();
console.log(target, id);

if (watching) {
    const contexts = await Promise.all(builds.map((options) => esbuild.context(options)));
    await Promise.all(contexts.map((context) => context.watch()));
    let timer;
    watch(extension, { recursive: true }, () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            try {
                syncAssets();
            } catch (error) {
                console.error(error);
            }
        }, 100);
    });
    await watchTypes();
} else {
    const results = await Promise.all(builds.map((options) => esbuild.build({ ...options, metafile: true })));
    for (const { metafile } of results) {
        if (
            Object.keys(metafile.inputs).some((name) => !name.startsWith("src/") && name !== "artwork/icon.svg") ||
            Object.values(metafile.outputs).some((output) => output.imports.some((item) => item.external))
        ) {
            throw new Error("发布代码包含外部依赖或测试资源");
        }
    }
    const { version, files } = verifyManifest();
    if (!dev) {
        // 许可文件随各发行渠道一起分发，不属于 manifest 引用的运行时资源。
        for (const name of ["LICENSE", "NOTICE"]) {
            copyFileSync(join(root, name), join(outdir, name));
            files.push(name);
        }
        const { packageRelease } = await import("./package.mjs");
        packageRelease({ outdir, files: files.sort(), version, target });
    }
}
