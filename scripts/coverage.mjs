import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import { createInstrumenter } from "istanbul-lib-instrument";
import { collect, isolated, main } from "./coverage-runtime.mjs";

const entries = { SW: "background.js", ISOLATED: "content.js", MAIN: "player-manifest.js" };

function functionKeys(world, fnMap, map) {
    const trace = new TraceMap(map);
    const lines = map.sourcesContent.map((source) => source.split("\n"));
    return Object.values(fnMap).map(({ decl, name }, id) => {
        const pos = originalPositionFor(trace, decl.start);
        // esbuild 的最外层 IIFE 没有源码位置，不属于扩展函数。
        if (id === 0 && !pos.source) {
            return null;
        }
        if (!pos.source) {
            throw new Error("无法定位函数 " + world + " " + name);
        }
        const file = pos.source.replace(/^(\.\.\/)+/, "");
        const line = lines[map.sources.indexOf(pos.source)][pos.line - 1];
        // Istanbul 对类方法和赋给变量的箭头函数也使用 anonymous 名称。
        const method = line
            .slice(pos.column)
            .match(/^(?:(?:private|public|protected|static|async|get|set)\s+)*(?!async\b)([\w$]+)\s*[(<]/)?.[1];
        const variable = line.slice(0, pos.column).match(/([\w$]+)\s*=\s*$/)?.[1];
        return `[${world}] ${file}:${pos.line}:${pos.column + 1} ${pos.name ?? method ?? variable ?? name}`;
    });
}

// 三个入口一起重建，函数表和计数器使用同一版本。采集代码放在插桩之后。
export function coveragePlugin() {
    return {
        name: "playback-coverage",
        setup(build) {
            build.onEnd(({ errors, outputFiles }) => {
                if (errors.length) {
                    return;
                }
                const files = new Map(outputFiles.map((file) => [file.path, file]));
                const keys = {};
                const scripts = {};
                const channel = JSON.stringify("bilirefill:coverage:" + randomUUID());
                const instrumenter = createInstrumenter({
                    coverageGlobalScope: "scope",
                    coverageGlobalScopeFunc: false,
                    produceSourceMap: false,
                    compact: false,
                });
                for (const [world, file] of Object.entries(entries)) {
                    const path = join(build.initialOptions.outdir, file);
                    const map = JSON.parse(files.get(path + ".map").text);
                    const code = instrumenter.instrumentSync(files.get(path).text, file);
                    keys[world] = functionKeys(world, instrumenter.lastFileCoverage().fnMap, map);
                    // 闭包隔离 MAIN 的计数器，不读写站点自身的 __coverage__。
                    scripts[world] =
                        `((scope) => {\n${code}\nconst counts = () => Object.values(scope.__coverage__["${file}"].f);\n`;
                }
                scripts.SW += `(${collect})(counts, ${channel}, ${JSON.stringify(keys)});`;
                scripts.ISOLATED += `(${isolated})(counts, ${channel}, ${keys.MAIN.length});`;
                scripts.MAIN += `(${main})(counts, ${channel});`;
                for (const [world, file] of Object.entries(entries)) {
                    writeFileSync(join(build.initialOptions.outdir, file), scripts[world] + "\n})({});\n");
                }
            });
        },
    };
}
