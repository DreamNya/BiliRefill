import { isHistoryDraft, type HistoryDraft, type HistoryRecord, type Summary } from "./history";
import { isObject, isPartKey, isSummaryKey, keyId, positive, type PartKey, type SummaryKey } from "./identity";

export const changeKey = "bilirefill:changed";
export const batchLimit = 100;
export const devPing = { type: "DEV_PING" } as const;

export type Change = PartKey & {
    eventId: string;
    operationId: string;
    operation: "save" | "delete";
    revision: number;
    summary?: Summary;
};
export type BulkChange = {
    eventId: string;
    operation: "import";
};
export type ChangeNotification = Change | BulkChange;
type WriteOptions = { expectedRevision: number; operationId: string; previousOperationId?: string };
export type WriteMessage = WriteOptions & ({ type: "SAVE_PART"; record: HistoryDraft } | ({ type: "DELETE_PART" } & PartKey));
export type HistoryMessage =
    | WriteMessage
    | ({ type: "GET_PART" } & PartKey)
    | { type: "GET_SUMMARIES"; keys: SummaryKey[] }
    | { type: "LIST_PARTS"; bvid: string };
export type PartData = { record: HistoryRecord | null; revision: number };
export type WriteData = { revision: number; record?: HistoryRecord };

const codes = [
    "INVALID_REQUEST",
    "CONFLICT",
    "CID_CONFLICT",
    "STORAGE_UNAVAILABLE",
    "STORAGE_BLOCKED",
    "INVALID_RECORD",
    "COMMUNICATION_ERROR",
    "SUPERSEDED",
] as const;
type ErrorCode = (typeof codes)[number];

export type Reply<T> = { ok: true; data: T } | { ok: false; error: { code: ErrorCode; message: string } };
export class HistoryError extends Error {
    constructor(
        readonly code: ErrorCode,
        message: string
    ) {
        super(message);
    }
}

function validId(value: unknown): value is string {
    return typeof value === "string" && value.length <= 128 && value.trim().length > 0;
}

function version(value: unknown): value is number {
    return value === 0 || positive(value);
}

export function isChange(value: unknown): value is Change {
    return (
        isObject(value) &&
        isPartKey(value) &&
        validId(value.eventId) &&
        validId(value.operationId) &&
        positive(value.revision) &&
        (value.operation === "save" || value.operation === "delete")
    );
}

export function isBulkChange(value: unknown): value is BulkChange {
    return isObject(value) && validId(value.eventId) && value.operation === "import";
}

export function isHistoryMessage(message: unknown): message is HistoryMessage {
    if (!isObject(message)) {
        return false;
    }
    switch (message.type) {
        case "GET_PART":
            return isPartKey(message);
        case "LIST_PARTS":
            return isSummaryKey(message) && Object.keys(message).length === 2;
        case "GET_SUMMARIES": {
            const keys: unknown = message.keys;
            if (!Array.isArray(keys) || keys.length < 1 || keys.length > batchLimit) {
                return false;
            }
            const seen = new Set<string>();
            for (let i = 0; i < keys.length; i++) {
                const key: unknown = keys[i];
                if (!isSummaryKey(key) || Object.keys(key).length !== (key.p === undefined ? 1 : 2)) {
                    return false;
                }
                const id = keyId(key);
                if (seen.has(id)) {
                    return false;
                }
                seen.add(id);
            }
            return true;
        }
        case "SAVE_PART":
        case "DELETE_PART":
            return (
                validId(message.operationId) &&
                (message.previousOperationId === undefined || validId(message.previousOperationId)) &&
                version(message.expectedRevision) &&
                (message.type === "SAVE_PART" ? isHistoryDraft(message.record) : isPartKey(message))
            );
        default:
            return false;
    }
}

export function isFailure(reply: unknown): reply is Extract<Reply<never>, { ok: false }> {
    if (!isObject(reply) || reply.ok !== false || !isObject(reply.error)) {
        return false;
    }
    const { code, message } = reply.error;
    return codes.some((c) => c === code) && typeof message === "string";
}
