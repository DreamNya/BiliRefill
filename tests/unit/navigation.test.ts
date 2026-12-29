import assert from "node:assert/strict";
import test from "node:test";
import { watchLifecycle } from "../../src/content/navigation";

test("隐藏不触发写入，恢复及已提交导航核对身份，离页停表，清理后不响应", () => {
    const page = new AbortController();
    const navigation = Object.assign(new EventTarget(), { oncurrententrychange: null });
    const win = Object.assign(new EventTarget(), { navigation });
    const doc = Object.assign(new EventTarget(), { hidden: true });
    Object.assign(globalThis, { window: win, document: doc });
    const events: string[] = [];
    watchLifecycle(
        () => events.push("check"),
        () => events.push("leave"),
        page.signal
    );
    doc.dispatchEvent(new Event("visibilitychange"));
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    win.dispatchEvent(new Event("pagehide"));
    win.dispatchEvent(new Event("pageshow"));
    navigation.dispatchEvent(new Event("currententrychange"));
    win.dispatchEvent(new Event("popstate"));
    win.dispatchEvent(new Event("hashchange"));
    page.abort();
    doc.dispatchEvent(new Event("visibilitychange"));
    win.dispatchEvent(new Event("pagehide"));
    navigation.dispatchEvent(new Event("currententrychange"));
    assert.deepEqual(events, ["check", "leave", "check", "check"]);
});

test("没有 Navigation API 时才用 popstate，忽略 hashchange", () => {
    const page = new AbortController();
    const win = new EventTarget();
    Object.assign(globalThis, { window: win, document: new EventTarget() });
    let checks = 0;
    watchLifecycle(
        () => checks++,
        () => {},
        page.signal
    );
    win.dispatchEvent(new Event("popstate"));
    win.dispatchEvent(new Event("hashchange"));
    assert.equal(checks, 1);
    page.abort();
});
