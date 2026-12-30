import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
import { githubKey, idBytes } from "./extension-id.mjs";

function signingKey() {
    const local = process.platform === "win32" && process.env.LOCALAPPDATA;
    const path = process.env.BILIREFILL_PEM || (local && join(local, "BiliRefill", "signing", "bili-refill.pem"));
    if (!path) {
        throw new Error("请设置 BILIREFILL_PEM 指向仓库外的签名私钥");
    }
    try {
        return createPrivateKey(readFileSync(path));
    } catch {
        throw new Error("无法读取签名私钥，请检查 BILIREFILL_PEM 或默认路径");
    }
}

function uint32(value) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    return bytes;
}

// Chromium components/crx_file/crx3.proto 只用到长度前缀字段（wire type 2）。
function varint(value) {
    const bytes = [];
    while (value >= 128) {
        bytes.push((value & 127) | 128);
        value >>>= 7;
    }
    return Buffer.from([...bytes, value]);
}

function field(number, bytes) {
    return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

function createCrx(zip, privateKey) {
    const publicKey = createPublicKey(privateKey);
    const der = publicKey.export({ type: "spki", format: "der" });
    if (privateKey.asymmetricKeyType !== "rsa" || der.toString("base64") !== githubKey) {
        throw new Error("签名私钥与 GitHub 发行公钥不匹配，已停止打包");
    }
    const signedHeader = field(1, idBytes(der));
    const payload = Buffer.concat([Buffer.from("CRX3 SignedData\0"), uint32(signedHeader.length), signedHeader, zip]);
    const signature = sign("sha256", payload, privateKey);
    if (!verify("sha256", payload, publicKey, signature)) {
        throw new Error("CRX3 签名校验失败");
    }
    const proof = Buffer.concat([field(1, der), field(2, signature)]);
    const header = Buffer.concat([field(2, proof), field(10000, signedHeader)]);
    return Buffer.concat([Buffer.from("Cr24"), uint32(3), uint32(header.length), header, zip]);
}

const zipOptions = { level: 9, mtime: new Date(2000, 0, 1) };

// 只收录从干净目录重建 Firefox 包所需的源文件，不复制工作区、签名文件或 node_modules。
function firefoxSource() {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const names = [
        "LICENSE",
        "NOTICE",
        "PRIVACY.md",
        "BUILD.md",
        "package.json",
        "package-lock.json",
        "tsconfig.json",
        ...readdirSync(join(root, "config"))
            .filter((file) => /^tsconfig\.\w+\.json$/.test(file))
            .map((file) => "config/" + file),
        "artwork/icon.svg",
        "config/dev-public-key.json",
        "config/public-key.json",
        "config/firefox/manifest.json",
        "scripts/build.mjs",
        "scripts/extension-id.mjs",
        "scripts/package.mjs",
    ];
    for (const dir of ["src", "extension"]) {
        for (const file of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
            if (file.isFile() && /\.(ts|css|svg|webp|html|json|png)$/.test(file.name)) {
                names.push(relative(root, join(file.parentPath, file.name)).replaceAll("\\", "/"));
            }
        }
    }
    return zipSync(Object.fromEntries(names.sort().map((name) => [name, readFileSync(join(root, name))])), zipOptions);
}

export function packageRelease({ outdir, files, version, target }) {
    if (!/^\d+(\.\d+){0,3}$/.test(version)) {
        throw new Error("扩展版本号格式错误");
    }
    // 只打包已通过清单校验的资源和许可文件。固定 ZIP 时间戳，使相同构建可逐字节对比。
    const entries = Object.fromEntries(files.map((name) => [name, readFileSync(join(outdir, name))]));
    const zip = zipSync(entries, zipOptions);
    const crx = target === "github" ? createCrx(zip, signingKey()) : null;
    const base = join(dirname(outdir), "BiliRefill-" + version + (target === "github" ? "" : "-" + target));
    if (target === "firefox") {
        writeFileSync(base + "-source.zip", firefoxSource());
        console.log(base + "-source.zip");
    }
    writeFileSync(base + ".zip", zip);
    console.log(base + ".zip");
    if (crx) {
        writeFileSync(base + ".crx", crx);
        console.log(base + ".crx");
    }
}
