import assert from "node:assert/strict";
import test from "node:test";
import { initColorScheme } from "../../src/content/color-scheme";
import { schemeKey } from "../../src/shared/color-scheme";

function mockEnvironment({
    initial = {},
    dark = false,
    withHint = true,
    setImpl,
    getImpl,
}: {
    initial?: Record<string, unknown>;
    dark?: boolean;
    withHint?: boolean;
    setImpl?: (items: Record<string, unknown>) => Promise<void>;
    getImpl?: () => Promise<Record<string, unknown>>;
} = {}) {
    const root = { dataset: {} as Record<string, string> };
    const attrs = new Map<string, string>();
    const toggle = Object.assign(new EventTarget(), {
        disabled: true,
        value: "",
        title: "",
        setAttribute(name: string, value: string) {
            attrs.set(name, value);
        },
        getAttribute(name: string) {
            return attrs.get(name) ?? null;
        },
    });
    const hint = withHint ? { textContent: "" } : null;
    const cache = new Map<string, string>();
    const listeners = new Set<(changes: Record<string, { newValue: unknown }>) => void>();
    const media = Object.assign(new EventTarget(), { matches: dark });
    const notify = (value: unknown) => {
        for (const listener of listeners) {
            listener({ [schemeKey]: { newValue: value } });
        }
    };
    const writes: unknown[] = [];
    Object.assign(globalThis, {
        document: {
            documentElement: root,
            querySelector: (selector: string) => (selector === "#toggleScheme" ? toggle : null),
            getElementById: (id: string) => (id === "hint" ? hint : null),
        },
        matchMedia: () => media,
        localStorage: {
            getItem: (key: string) => cache.get(key) ?? null,
            setItem: (key: string, value: string) => {
                cache.set(key, value);
            },
        },
        chrome: {
            storage: {
                local: {
                    onChanged: { addListener: listeners.add.bind(listeners) },
                    get: getImpl ?? (async () => ({ ...initial })),
                    set:
                        setImpl ??
                        (async (items: Record<string, unknown>) => {
                            writes.push(items[schemeKey]);
                            notify(items[schemeKey]);
                        }),
                },
            },
        },
    });
    return { root, toggle, hint, cache, writes, notify };
}

test("连点主题按钮串行合并为最新目标，不被在途通知回跳，保存失败按已提交值回滚", async () => {
    const pending: Array<{ value: unknown; resolve: () => void; reject: (error: Error) => void }> = [];
    const env = mockEnvironment({
        setImpl: (items) =>
            new Promise<void>((resolve, reject) => {
                pending.push({ value: items[schemeKey], resolve, reject });
            }),
    });
    await initColorScheme();
    assert.equal(env.toggle.disabled, false);
    assert.equal(env.root.dataset.scheme, "system");

    env.toggle.dispatchEvent(new Event("click"));
    assert.equal(env.root.dataset.scheme, "dark");
    assert.equal(env.cache.get(schemeKey), "dark");
    assert.equal(pending.length, 1);

    // 首次写入尚未完成时连点两次，界面保持最新目标，并跳过中间态。
    env.toggle.dispatchEvent(new Event("click"));
    assert.equal(env.root.dataset.scheme, "light");
    env.toggle.dispatchEvent(new Event("click"));
    assert.equal(env.root.dataset.scheme, "system");
    assert.equal(pending.length, 1);

    // 首次写入的 onChanged 到达时不能把界面回跳成 dark。
    env.notify("dark");
    assert.equal(env.root.dataset.scheme, "system");
    pending[0]!.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(pending.length, 2);
    assert.equal(pending[1]!.value, "system");

    // 第二次写入失败时，回滚到第一次已成功提交的 dark。
    pending[1]!.reject(new Error("disk full"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(env.root.dataset.scheme, "dark");
    assert.equal(env.cache.get(schemeKey), "dark");
    assert.equal(env.hint?.textContent, "主题保存失败，请重试。");
});

test("首读失败保持禁用并同步无障碍文案，缺少提示节点时保存失败不抛错", async () => {
    const failed = mockEnvironment({ getImpl: async () => Promise.reject(new Error("unavailable")) });
    await initColorScheme();
    assert.equal(failed.toggle.disabled, true);
    assert.equal(failed.toggle.title, "无法读取主题设置，请重新打开。");
    assert.equal(failed.toggle.getAttribute("aria-label"), failed.toggle.title);

    const noHint = mockEnvironment({
        withHint: false,
        setImpl: async () => {
            throw new Error("write failed");
        },
    });
    await initColorScheme();
    assert.equal(noHint.toggle.disabled, false);
    noHint.toggle.dispatchEvent(new Event("click"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(noHint.root.dataset.scheme, "system");
});
