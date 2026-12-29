/* global chrome, document, window, indexedDB */
// 这些函数各自注入对应入口，不能依赖模块作用域。
export function main(counts, channel) {
    document.addEventListener(channel, () => {
        document.dispatchEvent(new CustomEvent(channel + ":reply", { detail: JSON.stringify(counts()) }));
    });
}

export function isolated(counts, channel, size) {
    const id = crypto.randomUUID();
    let sequence = 0;
    function snapshot() {
        const data = { id, sequence: ++sequence, ISOLATED: counts() };
        // 页面只能提供 MAIN 的定长计数数组。键名、来源和其他环境的计数均由扩展控制。
        function reply(event) {
            if (typeof event.detail !== "string" || event.detail.length > size * 18 + 2) {
                return;
            }
            try {
                const values = JSON.parse(event.detail);
                if (Array.isArray(values) && values.length === size && values.every((n) => Number.isSafeInteger(n) && n >= 0)) {
                    data.MAIN = values;
                }
            } catch {
                // 忽略非本扩展的页面事件。
            }
        }
        document.addEventListener(channel + ":reply", reply);
        try {
            document.dispatchEvent(new CustomEvent(channel));
        } finally {
            document.removeEventListener(channel + ":reply", reply);
        }
        return data;
    }
    chrome.runtime.onMessage.addListener((message, sender, respond) => {
        if (sender.id === chrome.runtime.id && message === channel) {
            respond(snapshot());
        }
    });
    // 独立端口不触发业务 onMessage。导出时另行拉取仍打开的页面。
    function send(data) {
        if (chrome.runtime?.id) {
            const port = chrome.runtime.connect({ name: channel });
            port.onDisconnect.addListener(() => void chrome.runtime.lastError);
            port.postMessage(data);
        }
    }
    const save = () => send(snapshot());
    save();
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            save();
        }
    });
    window.addEventListener("pagehide", save);
    // ended 不冒泡，捕获阶段也能监听换 P 后新建的主播放器，跳过卡片预览。
    document.addEventListener(
        "ended",
        (event) => {
            if (event.target.matches?.(".bpx-docker-major .bpx-player-video-wrap > video")) {
                send("ended");
            }
        },
        true
    );
}

export function collect(counts, channel, keys) {
    function complete(transaction) {
        return new Promise((resolve, reject) => {
            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error);
        });
    }
    // storage.session 只标记本次扩展加载。频繁写 storage 会反过来触发业务 onChanged。
    async function open() {
        const marker = "biliCoverage";
        const session = await chrome.storage.session.get(marker);
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open("bilirefill-dev-coverage", 1);
            request.onupgradeneeded = () => request.result.createObjectStore("snapshots", { keyPath: "id" });
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        if (session[marker] !== channel) {
            const tx = db.transaction("snapshots", "readwrite");
            tx.objectStore("snapshots").clear();
            await complete(tx);
            await chrome.storage.session.set({ [marker]: channel });
        }
        return db;
    }
    const database = open();
    async function save(data) {
        const db = await database;
        const tx = db.transaction("snapshots", "readwrite");
        const store = tx.objectStore("snapshots");
        if (data.SW) {
            store.put(data);
        } else {
            // 离页端口和主动拉取可能乱序到达。
            const current = store.get(data.id);
            current.onsuccess = () => {
                if (!current.result || current.result.sequence < data.sequence) {
                    store.put(data);
                }
            };
        }
        await complete(tx);
    }
    chrome.runtime.onConnect.addListener((port) => {
        if (port.name === channel && port.sender?.id === chrome.runtime.id) {
            port.onMessage.addListener(async (data) => {
                port.disconnect();
                if (data === "ended") {
                    const report = await globalThis.biliCoverage();
                    console.log(JSON.stringify(report, null, 2));
                } else {
                    await save(data);
                }
            });
        }
    });

    // 同一实例反复覆盖累计值，SW 重新唤醒、页面刷新后用新 id 累加。
    const id = crypto.randomUUID();
    let previous;
    async function checkpoint() {
        const SW = counts();
        if (!previous || SW.some((value, i) => value !== previous[i])) {
            await save({ id, SW });
            previous = SW;
        }
    }
    setInterval(checkpoint, 2000);
    void checkpoint();

    globalThis.biliCoverage = async () => {
        const tabs = await chrome.tabs.query({ discarded: false });
        await Promise.all(
            tabs.map(async (tab) => {
                const data = await chrome.tabs.sendMessage(tab.id, channel, { frameId: 0 }).catch(() => undefined);
                if (data) {
                    await save(data);
                }
            })
        );
        await checkpoint();
        const db = await database;
        const snapshots = await new Promise((resolve, reject) => {
            const request = db.transaction("snapshots").objectStore("snapshots").getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const result = {};
        for (const [world, labels] of Object.entries(keys)) {
            const rows = snapshots.filter((row) => row[world]);
            if (!rows.length) {
                console.warn("[BiliRefill] 未收到 " + world + " 快照");
            }
            labels.forEach((label, i) => {
                if (label) {
                    result[label] = rows.reduce((sum, row) => sum + row[world][i], 0);
                }
            });
        }
        return Object.fromEntries(Object.entries(result).sort((a, b) => b[1] - a[1]));
    };
}
