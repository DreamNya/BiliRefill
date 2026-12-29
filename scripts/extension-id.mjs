import { createHash, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function idBytes(source) {
    return createHash("sha256").update(source).digest().subarray(0, 16);
}

function extensionId(source) {
    return idBytes(source)
        .toString("hex")
        .replace(/./g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
}

// 只接受规范的 SPKI 公钥，绝不把未经验证的配置内容复制进清单。
function loadIdentity(file) {
    const { key } = JSON.parse(readFileSync(new URL("../config/" + file, import.meta.url), "utf8"));
    const publicKey = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
    const der = publicKey.export({ format: "der", type: "spki" });
    if (publicKey.asymmetricKeyType !== "rsa" || der.toString("base64") !== key) {
        throw new Error(`config/${file} 必须包含 Base64 编码的 RSA SPKI 公钥`);
    }
    return { key, id: extensionId(der) };
}

export const { key: devKey, id: devId } = loadIdentity("dev-public-key.json");
export const { key: githubKey, id: githubId } = loadIdentity("public-key.json");
if (devId === githubId) {
    throw new Error("开发版和 GitHub 发行版必须使用不同的公钥");
}

// 供 Windows 允许列表脚本读取两个版本的 ID。
if (process.argv[2] === "--json" && pathToFileURL(process.argv[1]).href === import.meta.url) {
    console.log(JSON.stringify({ devId, githubId }));
}
