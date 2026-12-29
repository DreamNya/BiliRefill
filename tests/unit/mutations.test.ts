import assert from "node:assert/strict";
import test from "node:test";
import { filterRootRecords, playerSilentNoise, timeClass } from "../../src/content/adapters/mutations";

class FakeNode {}

class FakeElement extends FakeNode {
    closestCalls = 0;
    readonly classList: { contains: (name: string) => boolean };
    constructor(
        private readonly classes: string[] = [],
        private readonly noisy = false
    ) {
        super();
        this.classList = { contains: (name: string) => this.classes.includes(name) };
    }
    closest(selector: string) {
        this.closestCalls++;
        return selector === playerSilentNoise && this.noisy ? this : null;
    }
}

function list(...nodes: FakeNode[]) {
    return nodes as unknown as NodeList;
}

function childList(target: FakeNode, added: FakeNode[] = [], removed: FakeNode[] = []) {
    return { type: "childList", target, addedNodes: list(...added), removedNodes: list(...removed) } as MutationRecord;
}

function attr(target: FakeNode) {
    return { type: "attributes", target, addedNodes: list(), removedNodes: list() } as MutationRecord;
}

test("入口降噪拦截单条与多条交替弹幕/字幕/文本噪音，并按节点缓存 closest 查询", () => {
    const previousElement = globalThis.Element;
    Object.assign(globalThis, { Element: FakeElement });
    try {
        const text = new FakeNode();
        const item = new FakeElement();
        const time = new FakeElement([timeClass]);
        const rowA = new FakeElement([], true);
        const rowB = new FakeElement([], true);
        const card = new FakeElement([], false);

        assert.equal(filterRootRecords([]), null);
        assert.equal(filterRootRecords([childList(time, [item])]), null);
        assert.equal(filterRootRecords([childList(card, [text], [text])]), null);
        assert.equal(filterRootRecords([childList(rowA, [item])]), null);
        assert.equal(rowA.closestCalls, 1);

        // 多行弹幕与双语字幕交替变更时整批拦截，且每个轨道节点本批仅查询一次 closest。
        rowA.closestCalls = 0;
        const burst = [
            childList(rowA, [item]),
            childList(rowB, [], [item]),
            childList(rowA, [], [item]),
            childList(rowB, [item]),
            childList(card, [text, text]),
            attr(rowA),
        ];
        assert.equal(filterRootRecords(burst), null);
        assert.equal(rowA.closestCalls, 1);
        assert.equal(rowB.closestCalls, 1);

        // 混合批次只保留有效记录；纯有效批次原样返回不复制数组。
        rowA.closestCalls = 0;
        card.closestCalls = 0;
        const realA = childList(card, [item]);
        const realB = attr(card);
        const mixed = [childList(rowA, [item]), realA, childList(rowB, [item]), realB];
        assert.deepEqual(filterRootRecords(mixed), [realA, realB]);
        assert.equal(card.closestCalls, 1);

        const clean = [realA, realB];
        assert.equal(filterRootRecords(clean), clean);
    } finally {
        Object.assign(globalThis, { Element: previousElement });
    }
});
