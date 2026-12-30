import { readFileSync, writeFileSync } from "node:fs";

function parseVersion(version) {
    const parts = version.split(".");
    if (parts.length !== 3 || parts.some((part) => !/^(0|[1-9]\d*)$/.test(part) || Number(part) > 65535)) {
        throw new Error("版本号须为三段整数，每段为 0 到 65535，不能有前导零");
    }
    return parts.map(Number);
}

function nextVersion(current, target = "patch") {
    const previous = parseVersion(current);
    const index = ["major", "minor", "patch"].indexOf(target);
    if (index !== -1) {
        const parts = [...previous];
        parts[index]++;
        parts.fill(0, index + 1);
        target = parts.join(".");
    }
    const next = parseVersion(target);
    const changed = next.findIndex((part, i) => part !== previous[i]);
    if (changed === -1 || next[changed] < previous[changed]) {
        throw new Error(`目标版本必须高于当前版本 ${current}`);
    }
    return target;
}

function bump(target) {
    const files = ["package.json", "package-lock.json", "extension/manifest.json", "config/firefox/manifest.json"].map((name) => {
        const path = new URL("../" + name, import.meta.url);
        const source = readFileSync(path, "utf8");
        return { path, source, data: JSON.parse(source) };
    });
    const [pkg, lock, ...manifests] = files;
    const current = pkg.data.version;
    const version = nextVersion(current, target);
    const root = lock.data.packages?.[""];
    if (lock.data.version !== current || root?.version !== current || manifests.some((file) => file.data.version !== current)) {
        throw new Error("package.json、package-lock.json 和扩展清单的当前版本不一致，请先检查");
    }

    // 保留清单中的紧凑数组格式，锁文件只更新项目自身的两个版本字段。
    for (const file of [pkg, ...manifests]) {
        file.updated = file.source.replace(/("version"\s*:\s*)"[^"]*"/, `$1"${version}"`);
        if (JSON.parse(file.updated).version !== version) {
            throw new Error("无法定位顶层 version 字段");
        }
    }
    lock.data.version = version;
    root.version = version;
    const eol = lock.source.includes("\r\n") ? "\r\n" : "\n";
    lock.updated = JSON.stringify(lock.data, null, 4).replaceAll("\n", eol) + eol;

    const written = [];
    try {
        for (const file of files) {
            writeFileSync(file.path, file.updated);
            written.push(file);
        }
    } catch (error) {
        for (const file of written) {
            writeFileSync(file.path, file.source);
        }
        throw error;
    }
    console.log(`BiliRefill ${current} → ${version}`);
}

try {
    if (process.argv.length > 3) {
        throw new Error("只接受一个版本参数");
    }
    bump(process.argv[2]);
} catch (error) {
    console.error(error.message);
    console.error("用法：npm run bump [-- patch|minor|major|0.8.0]，默认 patch");
    process.exitCode = 1;
}
