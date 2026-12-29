import type { Summary } from "../shared/history";
import { keyId, type SummaryKey } from "../shared/identity";
import type { HistoryClient } from "./history-client";

type Entry = Summary | { key: SummaryKey; retryAt: number };

// 页内按版本失效的摘要缓存：同页重复出现的 BV 或卡片重建直接复用，收到变更通知或 bfcache 恢复时立即失效。
export class SummaryCache {
    private readonly entries = new Map<string, Entry>();
    private readonly byBvid = new Map<string, Set<string>>();
    private readonly bvidEpoch = new Map<string, number>();
    private epoch = 0;
    private clearEpoch = 0;
    private inFlight = 0;

    constructor(
        private readonly limit = 1000,
        private readonly bvidEpochLimit = 500
    ) {}

    // null 表示失败冷却中，undefined 表示需要查询。失败项与正常摘要共用容量和失效规则。
    get(key: SummaryKey): Summary | null | undefined {
        const hit = this.entries.get(keyId(key));
        if (hit) {
            if ("retryAt" in hit) {
                return Date.now() < hit.retryAt ? null : undefined;
            }
            return hit;
        }
        if (key.p !== undefined) {
            const whole = this.entries.get(key.bvid);
            if (whole && "partCount" in whole && whole.partCount === 0) {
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
        }
        return undefined;
    }

    set(summary: Entry) {
        const bvid = summary.key.bvid;
        const id = keyId(summary.key);
        if (!this.entries.has(id) && this.entries.size >= this.limit) {
            const oldest = this.entries.keys().next().value;
            if (oldest !== undefined) {
                const oldBvid = this.entries.get(oldest)!.key.bvid;
                this.entries.delete(oldest);
                const set = this.byBvid.get(oldBvid);
                set?.delete(oldest);
                if (!set?.size) {
                    this.byBvid.delete(oldBvid);
                }
            }
        }
        this.entries.set(id, summary);
        let ids = this.byBvid.get(bvid);
        if (!ids) {
            ids = new Set();
            this.byBvid.set(bvid, ids);
        }
        ids.add(id);
    }

    async fetch(client: Pick<HistoryClient, "getSummaries">, keys: SummaryKey[], signal: AbortSignal) {
        const requestEpoch = this.beginRequest();
        try {
            const reply = await client.getSummaries(keys);
            if (signal.aborted) {
                return null;
            }
            if (!reply.ok) {
                console.warn(`[BiliRefill] 查询卡片失败 (${reply.error.code}) ${reply.error.message}`);
            }
            const summaries = new Map<string, Summary>();
            for (const summary of reply.ok ? reply.data : []) {
                summaries.set(keyId(summary.key), summary);
                this.commit(requestEpoch, summary);
            }
            if (summaries.size === keys.length) {
                return summaries;
            }
            const retryAt = Date.now() + 5000;
            for (const key of keys) {
                const id = keyId(key);
                if (summaries.has(id)) {
                    continue;
                }
                // 同一键可能由不同卡片并发查询。迟到的失败不能覆盖另一批的成功结果。
                const hit = this.get(key);
                if (hit) {
                    summaries.set(id, hit);
                } else {
                    this.commit(requestEpoch, { key, retryAt });
                }
            }
            return summaries;
        } finally {
            this.endRequest();
        }
    }

    beginRequest() {
        this.inFlight++;
        return this.epoch;
    }

    commit(requestEpoch: number, summary: Entry) {
        if (requestEpoch >= this.clearEpoch && (this.bvidEpoch.get(summary.key.bvid) ?? 0) <= requestEpoch) {
            this.set(summary);
        }
    }

    endRequest() {
        if (--this.inFlight === 0) {
            this.bvidEpoch.clear();
        }
    }

    invalidateBvid(bvid: string) {
        if (this.inFlight > 0) {
            if (this.bvidEpoch.size >= this.bvidEpochLimit) {
                this.clearEpoch = ++this.epoch;
                this.bvidEpoch.clear();
            } else {
                this.bvidEpoch.set(bvid, ++this.epoch);
            }
        }
        const ids = this.byBvid.get(bvid);
        if (ids) {
            for (const id of ids) {
                this.entries.delete(id);
            }
            this.byBvid.delete(bvid);
        }
    }

    clear() {
        this.clearEpoch = ++this.epoch;
        this.entries.clear();
        this.byBvid.clear();
        this.bvidEpoch.clear();
    }
}
