import type { Request, Reply } from "../protocol";
import { Timeline } from "./query";
import { readChanges, readSnapshot } from "./store";

let timeline: Timeline | undefined;

function send(message: Reply) {
    self.postMessage(message);
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
    try {
        if (data.type === "INIT") {
            const { records, broken } = await readSnapshot((read) => send({ type: "PROGRESS", read }));
            const valid = records.length;
            send({ type: "SORTING", total: valid });
            timeline = new Timeline(records);
            send({ type: "READY", stats: { videos: timeline.videos, valid, broken } });
            return;
        }
        if (!timeline) {
            throw new Error("尚未读取历史");
        }
        if (data.type === "SYNC") {
            const records = await readChanges(data.keys);
            send({ type: "CHANGED", changes: timeline.sync(records) });
            return;
        }
        const { requestId } = data;
        switch (data.type) {
            case "GET_PARTS":
                send({ type: "PARTS", requestId, parts: timeline.details(data.bvid) });
                break;
            case "QUERY":
                send({ type: "RESULT", requestId, view: timeline.query(data.filters, data.layout.columns, data.layout.lines) });
                break;
            case "LAYOUT":
                send({ type: "RESULT", requestId, view: timeline.layout(data.layout.columns, data.layout.lines, data.anchor) });
                break;
            case "WINDOW":
            case "PREPARE":
                send({ type: data.type === "PREPARE" ? "PREPARED" : "RESULT", requestId, view: timeline.window(data.row) });
                break;
        }
    } catch {
        send({ type: data.type === "SYNC" ? "SYNC_ERROR" : "ERROR" });
    }
};
