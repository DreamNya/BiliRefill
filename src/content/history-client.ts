import { isObject, isSummaryKey, keyId, type PartKey, type SummaryKey } from "../shared/identity";
import { mergeDraft, type HistoryDraft, type HistoryRecord, type Summary } from "../shared/history";
import {
    batchLimit,
    changeKey,
    devPing,
    isBulkChange,
    isChange,
    isFailure,
    type Change,
    type ChangeNotification,
    type HistoryMessage,
    type PartData,
    type Reply,
    type WriteData,
    type WriteMessage,
} from "../shared/protocol";

function interrupted(message: string): Reply<never> {
    return { ok: false, error: { code: "COMMUNICATION_ERROR", message } };
}

async function send<T>(message: HistoryMessage | typeof devPing): Promise<Reply<T>> {
    try {
        const reply: unknown = await chrome.runtime.sendMessage(message);
        if (isFailure(reply)) {
            return reply;
        }
        if (isObject(reply) && reply.ok === true && "data" in reply && reply.data !== undefined) {
            return { ok: true, data: reply.data as T };
        }
    } catch (error) {
        return interrupted(error instanceof Error && error.message ? error.message : "后台通信中断，请刷新后重试");
    }
    return interrupted("后台响应无效，请刷新后重试");
}

export async function ping(): Promise<Reply<"PONG">> {
    const reply = await send<"PONG">(devPing);
    return reply.ok && reply.data !== "PONG" ? interrupted("后台响应无效，请刷新后重试") : reply;
}

function removeChangeListener(listener: Parameters<typeof chrome.storage.onChanged.removeListener>[0]) {
    // 扩展重新加载后旧页面仍会运行脚本，但此时不能再调用扩展 API。
    if (chrome.runtime?.id) {
        chrome.storage.onChanged.removeListener(listener);
    }
}

type Job = { message: WriteMessage; resolve: (reply: Reply<WriteData>) => void };
type Lane = { active: Job; pending?: Job; readers: Array<() => void> };
type Subscriber = { bvid: string | null; listener: (change: ChangeNotification, batch: boolean) => void };
const superseded: Reply<never> = { ok: false, error: { code: "SUPERSEDED", message: "已有更新的快照或删除请求" } };

export class HistoryClient {
    private readonly lanes = new Map<string, Lane>();
    private readonly subscribers = new Set<Subscriber>();
    private readonly source = crypto.randomUUID() + ":";
    private storageListener?: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;
    private nextId = 0;
    private invalidated = false;

    constructor(private readonly onInvalidated?: () => void) {}

    private invalidate() {
        if (!this.invalidated) {
            this.invalidated = true;
            this.onInvalidated?.();
        }
        return interrupted("扩展已重新加载，请刷新页面");
    }

    checkContext() {
        if (this.invalidated || !chrome.runtime?.id) {
            this.invalidate();
            return false;
        }
        return true;
    }

    private async request<T>(message: HistoryMessage): Promise<Reply<T>> {
        // 临时中断只重试一次，写入沿用操作 ID。重载失效则终止整个页面的监听和重试。
        for (let attempt = 0; ; attempt++) {
            if (this.invalidated || !chrome.runtime?.id) {
                return this.invalidate();
            }
            const reply = await send<T>(message);
            if (reply.ok || reply.error.code !== "COMMUNICATION_ERROR") {
                return reply;
            }
            if (!chrome.runtime?.id || /extension context invalidated/i.test(reply.error.message)) {
                return this.invalidate();
            }
            if (attempt === 1) {
                return reply;
            }
        }
    }

    async getPart({ bvid, p }: PartKey) {
        const key = { bvid, p };
        // 快速切回同一 P 时，等旧会话的最后一笔保存（或删除）提交后再读。
        const lane = this.lanes.get(keyId(key));
        if (lane) {
            await new Promise<void>((resolve) => lane.readers.push(resolve));
        }
        return this.readPart(key);
    }

    private readPart({ bvid, p }: PartKey) {
        return this.request<PartData>({ type: "GET_PART", bvid, p });
    }

    listParts(bvid: string) {
        return this.request<HistoryRecord[]>({ type: "LIST_PARTS", bvid });
    }

    async getSummaries(keys: SummaryKey[]): Promise<Reply<Summary[]>> {
        const dedup = new Map<string, SummaryKey>();
        for (let i = 0; i < keys.length; i++) {
            const raw = keys[i]!;
            const normalized: SummaryKey = raw.p === undefined ? { bvid: raw.bvid } : { bvid: raw.bvid, p: raw.p };
            if (!isSummaryKey(normalized)) {
                return { ok: false, error: { code: "INVALID_REQUEST", message: "无效的历史请求" } };
            }
            const id = keyId(normalized);
            if (!dedup.has(id)) {
                dedup.set(id, normalized);
            }
        }
        const unique = [...dedup.values()];
        const summaries: Summary[] = [];
        let failure: Reply<never> | undefined;
        for (let i = 0; i < unique.length; i += batchLimit) {
            const batch = unique.slice(i, i + batchLimit);
            const reply = await this.request<Summary[]>({ type: "GET_SUMMARIES", keys: batch });
            if (!reply.ok) {
                failure = reply;
                if (this.invalidated) {
                    break;
                }
                continue;
            }
            summaries.push(...reply.data);
        }
        if (!summaries.length && failure) {
            return failure;
        }
        return { ok: true, data: summaries };
    }

    savePart(record: HistoryDraft, expectedRevision: number) {
        return this.enqueue({
            type: "SAVE_PART",
            record: { ...record },
            expectedRevision,
            operationId: this.source + ++this.nextId,
        });
    }

    deletePart({ bvid, p }: PartKey, expectedRevision: number) {
        return this.enqueue({ type: "DELETE_PART", bvid, p, expectedRevision, operationId: this.source + ++this.nextId });
    }

    private enqueue(message: WriteMessage): Promise<Reply<WriteData>> {
        const id = keyId(message.type === "SAVE_PART" ? message.record : message);
        return new Promise((resolve) => {
            const job = { message, resolve };
            const lane = this.lanes.get(id);
            if (!lane) {
                const first: Lane = { active: job, readers: [] };
                this.lanes.set(id, first);
                void this.flush(id, first);
            } else if (
                lane.active.message.type === "DELETE_PART" ||
                (lane.pending?.message.type === "DELETE_PART" && message.type === "SAVE_PART")
            ) {
                resolve(superseded);
            } else {
                lane.pending?.resolve(superseded);
                lane.pending = job;
            }
        });
    }

    private write(message: WriteMessage) {
        return this.request<WriteData>(message);
    }

    flushOnExit() {
        // 页面销毁后无法等待前一笔写入应答。直接发送排队的最后一笔，后台核对前一笔的身份，
        // 避免其他标签页恰好写入同一版本（尤其是删除）时被覆盖。
        for (const lane of this.lanes.values()) {
            const pending = lane.pending;
            if (!pending) {
                continue;
            }
            lane.pending = undefined;
            const previous = lane.active.message;
            if (pending.message.expectedRevision === previous.expectedRevision) {
                pending.message.expectedRevision++;
                pending.message.previousOperationId = previous.operationId;
            }
            void this.write(pending.message).then(pending.resolve);
        }
    }

    private async flush(id: string, lane: Lane) {
        for (;;) {
            const { message, resolve } = lane.active;
            const reply = await this.write(message);
            resolve(reply);
            let revision = reply.ok ? reply.data.revision : undefined;
            if (
                !reply.ok &&
                !this.invalidated &&
                message.type === "SAVE_PART" &&
                lane.pending?.message.type === "SAVE_PART" &&
                ["COMMUNICATION_ERROR", "CONFLICT", "STORAGE_UNAVAILABLE", "STORAGE_BLOCKED"].includes(reply.error.code)
            ) {
                // 队列内部不能调用等待本队列清空的 getPart。核对期间可能又来了新快照或删除。
                const current = await this.readPart(message.record);
                const pending = lane.pending?.message;
                if (current.ok && pending?.type === "SAVE_PART") {
                    const { record, revision: actual } = current.data;
                    if (
                        (actual === 0 && pending.expectedRevision === 0) ||
                        (record &&
                            actual >= pending.expectedRevision &&
                            record.updatedAt < pending.record.updatedAt &&
                            typeof mergeDraft(pending.record, record) !== "string")
                    ) {
                        revision = actual;
                    }
                }
            }
            const next = lane.pending;
            if (!next || revision === undefined) {
                next?.resolve(reply);
                this.lanes.delete(id);
                for (const ready of lane.readers) {
                    ready();
                }
                return;
            }
            if (!reply.ok || next.message.expectedRevision === message.expectedRevision) {
                next.message.expectedRevision = revision;
            }
            lane.active = next;
            lane.pending = undefined;
        }
    }

    private readonly dispatchStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
        const value: unknown = changes[changeKey]?.newValue;
        if (area !== "local" || value === undefined) {
            return;
        }
        if (isBulkChange(value)) {
            for (const sub of [...this.subscribers]) {
                if (this.subscribers.has(sub)) {
                    sub.listener(value, true);
                }
            }
            return;
        }
        if (Array.isArray(value)) {
            if (value.length > batchLimit) {
                return;
            }
            const valid: Change[] = [];
            for (let i = 0; i < value.length; i++) {
                const item: unknown = value[i];
                if (isChange(item)) {
                    valid.push(item);
                }
            }
            if (!valid.length) {
                return;
            }
            for (const sub of [...this.subscribers]) {
                if (!this.subscribers.has(sub)) {
                    continue;
                }
                for (let i = 0; i < valid.length; i++) {
                    const change = valid[i]!;
                    if (sub.bvid === null || (change.bvid === sub.bvid && !change.operationId.startsWith(this.source))) {
                        sub.listener(change, true);
                        if (!this.subscribers.has(sub)) {
                            break;
                        }
                    }
                }
            }
            return;
        }
        if (!isChange(value)) {
            return;
        }
        // 通知和 sendMessage 的应答可能以任意顺序抵达。
        // 播放会话从写入应答取得版本，同页的侧栏和片尾仍需接收通知。
        for (const sub of [...this.subscribers]) {
            if (
                this.subscribers.has(sub) &&
                (sub.bvid === null || (value.bvid === sub.bvid && !value.operationId.startsWith(this.source)))
            ) {
                sub.listener(value, false);
            }
        }
    };

    subscribe(bvid: string | null, listener: (change: ChangeNotification, batch: boolean) => void) {
        if (!this.checkContext()) {
            return () => {};
        }
        const sub: Subscriber = { bvid, listener };
        if (!this.storageListener) {
            this.storageListener = this.dispatchStorage;
            chrome.storage.onChanged.addListener(this.storageListener);
        }
        this.subscribers.add(sub);
        return () => {
            this.subscribers.delete(sub);
            if (!this.subscribers.size && this.storageListener) {
                removeChangeListener(this.storageListener);
                this.storageListener = undefined;
            }
        };
    }

    observePart(key: PartKey, listener: (reply: Reply<PartData>) => void, onDelete?: (revision: number) => void) {
        let sequence = 0;
        let revision = -1;
        let target = -1;
        let reading = false;
        let refreshRequested = false;
        let closed = false;
        let retry = false;
        const refresh = async () => {
            if (closed || reading) {
                return;
            }
            reading = true;
            retry = false;
            refreshRequested = false;
            const requested = target;
            const current = ++sequence;
            const reply = await this.getPart(key);
            if (current !== sequence) {
                return;
            }
            reading = false;
            // 查询期间的多条通知只提升目标版本。返回值已覆盖目标时无需补读。
            if (refreshRequested || (target > requested && (!reply.ok || reply.data.revision < target))) {
                void refresh();
                return;
            }
            if (reply.ok) {
                revision = reply.data.revision;
            } else {
                retry = true;
            }
            listener(reply);
        };
        const unsubscribe = this.subscribe(key.bvid, (change) => {
            if (change.operation === "import") {
                if (reading) {
                    refreshRequested = true;
                } else {
                    void refresh();
                }
                return;
            }
            if (change.p === key.p && change.revision > revision && change.revision >= target) {
                target = change.revision;
                if (change.operation === "delete") {
                    sequence++;
                    reading = false;
                    refreshRequested = false;
                    revision = change.revision;
                    retry = false;
                    onDelete?.(change.revision);
                    listener({ ok: true, data: { revision, record: null } });
                    return;
                }
                void refresh();
            }
        });
        const retryFailed = () => {
            if (retry) {
                void refresh();
            }
        };
        const visible = () => {
            if (document.visibilityState === "visible") {
                retryFailed();
            }
        };
        const restore = (event: PageTransitionEvent) => {
            if (event.persisted) {
                void refresh();
            }
        };
        window.addEventListener("pageshow", restore);
        document.addEventListener("visibilitychange", visible);
        void refresh();
        const stop = () => {
            closed = true;
            sequence++;
            unsubscribe();
            window.removeEventListener("pageshow", restore);
            document.removeEventListener("visibilitychange", visible);
        };
        return Object.assign(stop, { retry: retryFailed, refresh });
    }
}
