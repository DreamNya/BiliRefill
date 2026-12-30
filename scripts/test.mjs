import { build } from "esbuild";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const outdir = await mkdtemp(join(tmpdir(), "bilirefill-unit-"));
try {
    const tests = (await readdir("tests/unit")).filter((file) => file.endsWith(".test.ts"));
    const common = {
        platform: "node",
        format: "cjs",
        target: "node22",
        outExtension: { ".js": ".cjs" },
        bundle: true,
        sourcemap: "inline",
        outdir,
    };
    for (const firefox of [false, true]) {
        const entries = tests.filter((name) => name.startsWith("firefox.") === firefox);
        await build({
            ...common,
            entryPoints: entries.map((file) => join("tests/unit", file)),
            define: { __DEV__: "false", __FIREFOX__: String(firefox) },
        });
    }
    const result = spawnSync(
        process.execPath,
        [
            "--enable-source-maps",
            "--test",
            "--test-timeout=10000",
            ...tests.map((file) => join(outdir, file.replace(/\.ts$/, ".cjs"))),
        ],
        { stdio: "inherit" }
    );
    if (result.error) {
        throw result.error;
    }
    process.exitCode = result.status ?? 1;
} finally {
    await rm(outdir, { recursive: true, force: true });
}
