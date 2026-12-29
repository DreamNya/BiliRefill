export async function stopWorker(context, page, url) {
    const session = await context.newCDPSession(page);
    const versions = new Map();
    session.on("ServiceWorker.workerVersionUpdated", (event) => {
        for (const version of event.versions) {
            versions.set(version.scriptURL, version);
        }
    });
    await session.send("ServiceWorker.enable");
    async function waitFor(status) {
        for (let i = 0; i < 100; i++) {
            const version = versions.get(url);
            if (version?.runningStatus === status) {
                return version.versionId;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw Error("未观察到后台状态 " + status);
    }
    try {
        const versionId = await waitFor("running");
        await session.send("ServiceWorker.stopWorker", { versionId });
        await waitFor("stopped");
    } finally {
        await session.detach();
    }
}

// 使用内存中的静音 WAV，真实触发 Chromium 的加载、播放、拖动和暂停事件。
export async function loadMedia(page, replace = false, seconds = 180) {
    await page.evaluate(
        async ({ replace, seconds }) => {
            let video = globalThis.document.querySelector(".bpx-player-video-wrap > video");
            if (replace) {
                const next = globalThis.document.createElement("video");
                video.replaceWith(next);
                video = next;
            }
            const samples = 8000 * seconds;
            const bytes = new Uint8Array(44 + samples).fill(128, 44);
            const header = new DataView(bytes.buffer);
            const text = (offset, value) => bytes.set(new TextEncoder().encode(value), offset);
            text(0, "RIFF");
            header.setUint32(4, 36 + samples, true);
            text(8, "WAVEfmt ");
            header.setUint32(16, 16, true);
            header.setUint16(20, 1, true);
            header.setUint16(22, 1, true);
            header.setUint32(24, 8000, true);
            header.setUint32(28, 8000, true);
            header.setUint16(32, 1, true);
            header.setUint16(34, 8, true);
            text(36, "data");
            header.setUint32(40, samples, true);
            video.muted = true;
            const ready = new Promise((resolve, reject) => {
                video.addEventListener("canplay", () => resolve(), { once: true });
                video.addEventListener("error", () => reject(Error("测试媒体无法加载")), { once: true });
            });
            video.src = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
            await ready;
        },
        { replace, seconds }
    );
}
