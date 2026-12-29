import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { unzipSync } from "fflate";

test("升级版本同步项目、锁文件和扩展清单，保留依赖版本", (t) => {
    mkdirSync("dist", { recursive: true });
    const cwd = mkdtempSync(resolve("dist/test-bump-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
    cpSync("scripts/bump.mjs", join(cwd, "scripts/bump.mjs"));
    const bump = (...args) => execFileSync(process.execPath, ["scripts/bump.mjs", ...args], { cwd, stdio: "pipe" });
    const snapshot = (version) => ({
        "package.json": JSON.stringify({ version }),
        "package-lock.json":
            JSON.stringify({ version, packages: { "": { version }, "node_modules/example": { version: "0.7.0" } } }, null, 4) +
            "\n",
        "extension/manifest.json": JSON.stringify({ manifest_version: 3, version, permissions: ["storage"] }),
    });
    mkdirSync(join(cwd, "extension"));
    for (const [file, source] of Object.entries(snapshot("0.7.0"))) {
        writeFileSync(join(cwd, file), source);
    }
    function check(version) {
        for (const [file, source] of Object.entries(snapshot(version))) {
            assert.equal(readFileSync(join(cwd, file), "utf8"), source);
        }
    }

    for (const target of ["0.7.0", "0.6.9", "0.8.0-beta", "0.08.0", "0.8.65536"]) {
        assert.throws(() => bump(target));
        check("0.7.0");
    }
    bump("0.8.0");
    check("0.8.0");
    bump();
    check("0.8.1");
    bump("minor");
    check("0.9.0");
    bump("major");
    check("1.0.0");
});

// 独立解读 crx3.proto 的字节字段，直接检查最终文件中的签名、ID 和 ZIP。
function fields(data) {
    let offset = 0;
    function readVarint() {
        let value = 0;
        for (let shift = 0; shift < 32; shift += 7) {
            const byte = data.readUInt8(offset++);
            value |= (byte & 127) << shift;
            if (byte < 128) {
                return value;
            }
        }
        throw new Error("无效的 CRX3 字段");
    }
    const result = {};
    while (offset < data.length) {
        const tag = readVarint();
        assert.equal(tag & 7, 2);
        const length = readVarint();
        assert.ok(length >= 0 && offset + length <= data.length);
        result[tag >> 3] = data.subarray(offset, offset + length);
        offset += length;
    }
    return result;
}

function verifyCrx(crx, zip, key) {
    assert.equal(crx.toString("ascii", 0, 4), "Cr24");
    assert.equal(crx.readUInt32LE(4), 3);
    const end = 12 + crx.readUInt32LE(8);
    const header = fields(crx.subarray(12, end));
    const proof = fields(header[2]);
    const signed = header[10000];
    assert.equal(proof[1].toString("base64"), key);
    assert.deepEqual(fields(signed)[1], createHash("sha256").update(proof[1]).digest().subarray(0, 16));
    assert.deepEqual(crx.subarray(end), zip);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(signed.length);
    const payload = Buffer.concat([Buffer.from("CRX3 SignedData\0"), size, signed, zip]);
    assert.ok(verify("sha256", payload, { key: proof[1], format: "der", type: "spki" }, proof[2]));
}

test("开发版使用独立固定公钥，GitHub ZIP 与 CRX 共享发行公钥和文件", (t) => {
    // 在隔离副本中使用一次性测试密钥，不接触维护者的 PEM 和现有构建。
    mkdirSync("dist", { recursive: true });
    const cwd = mkdtempSync(resolve("dist/test-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
    const notices = ["LICENSE", "NOTICE"];
    for (const name of ["scripts", "config", "extension", "artwork", "src", "package.json", "tsconfig.json", ...notices]) {
        cpSync(name, join(cwd, name), { recursive: true, filter: (path) => !path.endsWith(".pem") });
    }
    const read = (path) => readFileSync(join(cwd, path));
    const pem = join(cwd, "test.pem");
    const run = (...args) =>
        execFileSync(process.execPath, ["scripts/build.mjs", ...args], {
            cwd,
            env: { ...process.env, BILIREFILL_PEM: pem },
            stdio: "pipe",
            timeout: 15000,
        });
    const version = JSON.parse(read("package.json")).version;
    const base = "dist/release/BiliRefill-" + version;
    const github = ["--package", "github"];
    assert.throws(() => run(), /请选择 --dev/);
    assert.throws(() => run("--dev", ...github), /请选择 --dev/);
    assert.throws(() => run("--package", "zip"), /请选择 --dev/);
    assert.throws(() => run("--dev", "--watch", "--coverage"), /不能同时使用/);
    for (const target of ["github", "store"]) {
        for (const flag of ["--watch", "--coverage"]) {
            assert.throws(() => run("--package", target, flag), /仅用于 --dev/);
        }
    }
    run("--dev");
    const dev = read("dist/dev/manifest.json");
    const baseManifest = JSON.parse(read("extension/manifest.json"));
    const devKey = JSON.parse(read("config/dev-public-key.json")).key;
    assert.deepEqual(JSON.parse(dev), {
        ...baseManifest,
        key: devKey,
        name: baseManifest.name + " [DEV]",
        short_name: baseManifest.short_name + " [DEV]",
        action: { ...baseManifest.action, default_title: baseManifest.action.default_title + " [DEV]" },
    });
    for (const file of ["background.js", "content.js", "player-manifest.js"]) {
        assert.doesNotMatch(read("dist/dev/" + file).toString(), /__coverage__|biliCoverage/);
    }
    assert.ok(!existsSync(join(cwd, "dev")) && !existsSync(join(cwd, "release")));
    run("--package", "store");
    const store = unzipSync(read(base + "-store.zip"));
    assert.ok(!existsSync(join(cwd, base + "-store.crx")));
    for (const name of [
        "_locales/zh_CN/messages.json",
        "webdav.html",
        "webdav.css",
        "webdav.js",
        "player-manifest.js",
        "scheme-init.js",
        "history.html",
        "history.js",
        "history.css",
        "history-worker.js",
    ]) {
        assert.ok(store[name]?.length, name);
        assert.ok(read("dist/dev/" + name).length, name);
    }
    assert.equal(baseManifest.default_locale, "zh_CN");
    assert.deepEqual(JSON.parse(Buffer.from(store["manifest.json"])), baseManifest);
    assert.deepEqual(
        JSON.parse(Buffer.from(store["_locales/zh_CN/messages.json"])),
        JSON.parse(read("extension/_locales/zh_CN/messages.json"))
    );
    for (const page of ["popup", "history", "transfer", "webdav"]) {
        const html = Buffer.from(store[page + ".html"]).toString();
        const init = html.indexOf('<script src="scheme-init.js"></script>');
        assert.ok(init >= 0 && init < html.indexOf('<link rel="stylesheet"'), page);
    }
    assert.deepEqual(read("dist/dev/manifest.json"), dev);
    assert.throws(() => run(...github), /BILIREFILL_PEM/);
    assert.ok(!existsSync(join(cwd, base + ".zip")));

    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(pem, privateKey.export({ format: "pem", type: "pkcs8" }));
    assert.throws(() => run(...github), /私钥与 GitHub 发行公钥不匹配/);
    assert.ok(!existsSync(join(cwd, base + ".zip")));
    assert.ok(!existsSync(join(cwd, base + ".crx")));
    const key = publicKey.export({ format: "der", type: "spki" }).toString("base64");
    writeFileSync(join(cwd, "config/public-key.json"), JSON.stringify({ key }));
    run(...github);
    const manifest = JSON.parse(read("dist/release/github/manifest.json"));
    assert.deepEqual(manifest, { ...baseManifest, key });
    assert.notEqual(manifest.key, devKey);
    const zip = read(base + ".zip");
    const files = unzipSync(zip);
    assert.deepEqual(Object.keys(files), Object.keys(store));
    for (const name of notices) {
        assert.deepEqual(Buffer.from(store[name]), read(name), name);
        assert.deepEqual(Buffer.from(files[name]), read(name), name);
    }
    assert.deepEqual(JSON.parse(Buffer.from(files["manifest.json"])), { ...baseManifest, key });
    assert.ok(!Object.keys(files).some((path) => /\.(pem|map)$/.test(path)));
    verifyCrx(read(base + ".crx"), zip, key);
    run("--dev");
    assert.deepEqual(read("dist/dev/manifest.json"), dev);
    assert.deepEqual(read(base + ".zip"), zip);
    run(...github);
    assert.deepEqual(read(base + ".zip"), zip);
});
