import assert from "node:assert/strict";
import test from "node:test";
import { CardPathIndex } from "../../src/content/adapters/cards";
import { bindPanelDrag, clampPanelPosition, loadPanelPosition, savePanelPosition } from "../../src/content/panel-position";
import { SummaryCache } from "../../src/content/summary-cache";
import { panelPositionKey } from "../../src/shared/extension-settings";
import type { Summary } from "../../src/shared/history";
import { keyId, type SummaryKey } from "../../src/shared/identity";
import { bvid } from "./sample";

function makeSummary(key: SummaryKey, partCount = 1, revision = 1): Summary {
    if (partCount === 0) {
        return {
            key,
            status: null,
            p: null,
            partCount: 0,
            updatedAt: null,
            positionSec: null,
            durationSec: null,
            legacyPercent: null,
            versions: [],
        };
    }
    return {
        key,
        status: partCount > 1 ? "multiple" : "watched",
        p: key.p ?? 1,
        partCount,
        updatedAt: 1000,
        positionSec: 30,
        durationSec: 120,
        legacyPercent: null,
        versions: [{ p: key.p ?? 1, revision }],
    };
}

test("SummaryCache 失败只短暂冷却，变更和清空可提前解除，失效前的失败不能回填", (t) => {
    let now = 1000;
    t.mock.method(Date, "now", () => now);
    const cache = new SummaryCache();
    const key = { bvid };
    const failure = { key, retryAt: 2000 };
    cache.set(failure);
    assert.equal(cache.get(key), null);
    now = 2000;
    assert.equal(cache.get(key), undefined);
    now = 1500;
    const epoch = cache.beginRequest();
    cache.invalidateBvid(bvid);
    cache.commit(epoch, failure);
    cache.endRequest();
    assert.equal(cache.get(key), undefined);
    cache.set(failure);
    cache.clear();
    assert.equal(cache.get(key), undefined);
});

test("同一分 P 两次查询交错，迟到的失败不能覆盖已返回的有效摘要", async () => {
    const cache = new SummaryCache();
    const key = { bvid, p: 3 };
    const summary = makeSummary(key);
    const { signal } = new AbortController();
    let finish!: () => void;
    const delayed = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const first = cache.fetch(
        {
            getSummaries: async () => {
                await delayed;
                return { ok: true, data: [] };
            },
        },
        [key],
        signal
    );
    await cache.fetch({ getSummaries: async () => ({ ok: true, data: [summary] }) }, [key], signal);
    finish();
    assert.equal((await first)?.get(keyId(key)), summary);
    assert.equal(cache.get(key), summary);
});

test("淘汰一个分 P 后，同 BV 的其余分 P 仍能一起失效，其他 BV 不受影响", () => {
    const cache = new SummaryCache(2);
    const first = { bvid, p: 1 };
    const second = { bvid, p: 2 };
    const other = { bvid: "BV1234567890", p: 2 };
    cache.set(makeSummary(first));
    cache.set(makeSummary(second));
    cache.set(makeSummary(other));
    assert.equal(cache.get(first), undefined);
    assert.ok(cache.get(second));
    cache.invalidateBvid(bvid);
    assert.equal(cache.get(second), undefined);
    assert.ok(cache.get(other));
});

test("SummaryCache 复用整 BV 空摘要、按容量淘汰并在并发失效时丢弃陈旧响应", () => {
    const cache = new SummaryCache(2, 2);
    const bvidB = "BV1234567890";
    const bvidC = "BV1999999999";

    // 整 BV 无记录时，分 P 查询直接推导空摘要；有记录时不误推。
    cache.set(makeSummary({ bvid }, 0));
    assert.equal(cache.get({ bvid, p: 2 })?.partCount, 0);
    assert.deepEqual(cache.get({ bvid, p: 2 })?.key, { bvid, p: 2 });

    cache.set(makeSummary({ bvid: bvidB }, 1));
    assert.equal(cache.get({ bvid: bvidB, p: 2 }), undefined);

    // 超出容量时淘汰最早写入的键。
    cache.set(makeSummary({ bvid: bvidC }, 1));
    assert.equal(cache.get({ bvid }), undefined);
    assert.ok(cache.get({ bvid: bvidB }));
    assert.ok(cache.get({ bvid: bvidC }));

    // 并发请求期间若目标 BV 失效，旧响应不得回写，其他 BV 仍可正常写入。
    const req1 = cache.beginRequest();
    cache.invalidateBvid(bvidB);
    assert.equal(cache.get({ bvid: bvidB }), undefined);
    cache.commit(req1, makeSummary({ bvid: bvidB }, 1, 1));
    assert.equal(cache.get({ bvid: bvidB }), undefined);
    cache.commit(req1, makeSummary({ bvid }, 1, 1));
    assert.ok(cache.get({ bvid }));
    cache.endRequest();

    // 失效记录超过 bvidEpochLimit 时升级为全量 clearEpoch。
    const req2 = cache.beginRequest();
    cache.invalidateBvid(bvid);
    cache.invalidateBvid(bvidB);
    cache.invalidateBvid(bvidC);
    cache.commit(req2, makeSummary({ bvid: "BV1000000000" }, 1, 1));
    assert.equal(cache.get({ bvid: "BV1000000000" }), undefined);
    cache.endRequest();

    // clear 使在途请求全部失效。
    const req3 = cache.beginRequest();
    cache.clear();
    cache.commit(req3, makeSummary({ bvid }, 1, 2));
    assert.equal(cache.get({ bvid }), undefined);
    cache.endRequest();
});

class FakeElement {
    parentElement: FakeElement | null = null;
    firstElementChild: FakeElement | null = null;
    nextElementSibling: FakeElement | null = null;
    append(...children: FakeElement[]) {
        for (const child of children) {
            child.parentElement = this;
            if (!this.firstElementChild) {
                this.firstElementChild = child;
            } else {
                let tail = this.firstElementChild;
                while (tail.nextElementSibling) {
                    tail = tail.nextElementSibling;
                }
                tail.nextElementSibling = child;
            }
        }
    }
}

test("CardPathIndex 仅沿祖先路径剪枝回收失联卡片并清理越界项", () => {
    const prevElement = globalThis.Element;
    const prevHTMLElement = globalThis.HTMLElement;
    Object.assign(globalThis, { Element: FakeElement, HTMLElement: FakeElement });
    try {
        const body = new FakeElement();
        const root = new FakeElement();
        const trackedBranch = new FakeElement();
        const noiseBranch = new FakeElement();
        const cardA = new FakeElement();
        const cardB = new FakeElement();
        const noiseLeaf = new FakeElement();
        body.append(root);
        root.append(trackedBranch, noiseBranch);
        trackedBranch.append(cardA, cardB);
        noiseBranch.append(noiseLeaf);

        const index = new CardPathIndex();
        index.add(cardA as unknown as HTMLElement, body as unknown as Element);
        index.add(cardB as unknown as HTMLElement, body as unknown as Element);

        assert.equal(index.onPath(root as unknown as Element), true);
        assert.equal(index.onPath(noiseBranch as unknown as Element), false);

        const removedNoise = index.collectRemovedNodes(root as unknown as Element, [noiseBranch as unknown as Node], undefined);
        assert.equal(removedNoise, undefined);

        const removedCards = index.collectRemovedNodes(root as unknown as Element, [trackedBranch as unknown as Node], undefined);
        assert.deepEqual([...(removedCards ?? [])], [cardB as unknown as HTMLElement, cardA as unknown as HTMLElement]);

        const pruned = index.pruneOutside(
            (node) => node === (cardA as unknown as Node),
            () => false,
            undefined
        );
        assert.deepEqual([...(pruned ?? [])], [cardB as unknown as HTMLElement]);
        assert.equal(index.has(cardA as unknown as HTMLElement), false);
    } finally {
        Object.assign(globalThis, { Element: prevElement, HTMLElement: prevHTMLElement });
    }
});

test("浮层位置钳制、异步读写与拖拽状态机正确处理阈值、取消和中止", async () => {
    assert.deepEqual(clampPanelPosition({ left: -20, top: 999 }, { width: 800, height: 600 }, { width: 120, height: 40 }), {
        left: 8,
        top: 552,
    });

    const prevChrome = globalThis.chrome;
    const stored: Record<string, unknown> = {};
    Object.assign(globalThis, {
        chrome: {
            storage: {
                local: {
                    get: async () => ({ ...stored }),
                    set: async (items: Record<string, unknown>) => {
                        Object.assign(stored, items);
                    },
                },
            },
        },
    });
    try {
        const controller = new AbortController();
        assert.equal(await loadPanelPosition(controller.signal), undefined);
        await savePanelPosition({ left: 40, top: 60 }, controller.signal);
        assert.deepEqual(await loadPanelPosition(controller.signal), { left: 40, top: 60 });
        stored[panelPositionKey] = { left: "bad", top: 1 };
        assert.equal(await loadPanelPosition(controller.signal), undefined);
        controller.abort();
        stored[panelPositionKey] = { left: 10, top: 20 };
        assert.equal(await loadPanelPosition(controller.signal), undefined);
    } finally {
        Object.assign(globalThis, { chrome: prevChrome });
    }

    const listeners = new Map<string, ((event: PointerEvent) => void)[]>();
    const captured = new Set<number>();
    const panel = {
        addEventListener(type: string, fn: (event: PointerEvent) => void) {
            listeners.set(type, [...(listeners.get(type) ?? []), fn]);
        },
        setPointerCapture(id: number) {
            captured.add(id);
        },
        hasPointerCapture(id: number) {
            return captured.has(id);
        },
        releasePointerCapture(id: number) {
            captured.delete(id);
        },
    };
    const emit = (type: string, props: Partial<PointerEvent>) => {
        for (const fn of listeners.get(type) ?? []) {
            fn({ type, target: panel, isPrimary: true, button: 0, preventDefault() {}, ...props } as unknown as PointerEvent);
        }
    };

    const dragged: { left: number; top: number }[] = [];
    const dropped: ({ left: number; top: number } | undefined)[] = [];
    const dragController = new AbortController();
    bindPanelDrag({
        panel: panel as unknown as HTMLElement,
        getOrigin: () => ({ left: 100, top: 50 }),
        fit: (pos) => clampPanelPosition(pos, { width: 500, height: 400 }, { width: 100, height: 40 }),
        onDrag: (pos) => dragged.push(pos),
        onDrop: (pos) => dropped.push(pos),
        signal: dragController.signal,
    });

    // 小于 4px 阈值不触发拖动，松开时不保存位置。
    emit("pointerdown", { pointerId: 1, clientX: 10, clientY: 10 });
    emit("pointermove", { pointerId: 1, clientX: 12, clientY: 11 });
    assert.equal(dragged.length, 0);
    emit("pointerup", { pointerId: 1, clientX: 12, clientY: 11 });
    assert.deepEqual(dropped, [undefined]);

    // 超过阈值拖动并松开时提交钳制后的位置。
    emit("pointerdown", { pointerId: 2, clientX: 10, clientY: 10 });
    emit("pointermove", { pointerId: 2, clientX: 30, clientY: 25 });
    assert.deepEqual(dragged, [{ left: 120, top: 65 }]);
    emit("pointerup", { pointerId: 2, clientX: 30, clientY: 25 });
    assert.deepEqual(dropped, [undefined, { left: 120, top: 65 }]);

    // 取消和中止不提交位置，且中止会释放指针捕获。
    emit("pointerdown", { pointerId: 3, clientX: 10, clientY: 10 });
    emit("pointermove", { pointerId: 3, clientX: 40, clientY: 40 });
    emit("pointercancel", { pointerId: 3, clientX: 40, clientY: 40 });
    assert.deepEqual(dropped, [undefined, { left: 120, top: 65 }, undefined]);

    emit("pointerdown", { pointerId: 4, clientX: 10, clientY: 10 });
    assert.equal(captured.has(4), true);
    dragController.abort();
    assert.equal(captured.has(4), false);
});
