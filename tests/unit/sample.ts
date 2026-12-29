import type { HistoryDraft } from "../../src/shared/history";

export const bvid = "BV1xx411c7mD";
export const key = { bvid, p: 2 };
export const draft = {
    ...key,
    cid: 123,
    title: null,
    partTitle: null,
    durationSec: 180,
    updatedAt: 1000,
    status: "watched",
    positionSec: 90,
} satisfies HistoryDraft;
export const write = { type: "SAVE_PART", record: draft, operationId: "first", expectedRevision: 0 } as const;
export const remove = { type: "DELETE_PART", ...key, operationId: "remove", expectedRevision: 1 } as const;
