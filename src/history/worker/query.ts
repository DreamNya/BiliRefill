import type { HistoryRecord, StoredRecord } from "../../shared/history";
import { isFinished } from "../../shared/format";
import { localDate } from "../dates";
import type { Changes, DayGroup, Filters, View } from "../protocol";

type Entry = { record: HistoryRecord; date: string };
type Day = { date: string; start: number; count: number; firstRow: number };

function compare(a: HistoryRecord, b: HistoryRecord) {
    return b.updatedAt - a.updatedAt || (a.bvid < b.bvid ? -1 : a.bvid > b.bvid ? 1 : a.p - b.p);
}

function matchesDuration(record: HistoryRecord, duration: NonNullable<Filters["duration"]>) {
    const seconds = record.durationSec ?? record.positionSec;
    if (!seconds) {
        return false;
    }
    // 有总时长时始终优先使用。旧记录按原有的「已看完」判定，用片尾位置代替缺失的时长。
    let min = seconds / 60;
    let max = min;
    if (record.durationSec === null && record.status === "watched" && !isFinished(record)) {
        // 旧脚本按整秒计算并四舍五入到整数百分比。只在可能的时长都符合筛选时命中。
        // 例如 50% 对应 [49.5%, 50.5%)，没有百分比时只能确定视频至少有播放位置那么长。
        const percent = record.legacyPercent;
        max = Infinity;
        if (percent !== undefined && percent < 99.5) {
            min = (Math.floor((seconds * 100) / (percent + 0.5)) + 1) / 60;
        }
        if (percent !== undefined && percent > 0.5) {
            max = Math.floor((seconds * 100) / (percent - 0.5)) / 60;
        }
        if (min > max) {
            return false;
        }
    }
    switch (duration) {
        case "short":
            return max < 10;
        case "medium":
            return min >= 10 && max <= 60;
        case "long":
            return min > 60;
        default:
            return min >= duration.minMinutes && max <= duration.maxMinutes;
    }
}

function matches({ record, date }: Entry, filters: Filters) {
    const { from, to, keyword, status, duration } = filters;
    if ((from && date < from) || (to && date > to)) {
        return false;
    }
    if (duration && !matchesDuration(record, duration)) {
        return false;
    }
    if (status === "finished" || status === "unfinished") {
        if (record.status !== "watched" || isFinished(record) !== (status === "finished")) {
            return false;
        }
    } else if (status !== "all" && status !== record.status) {
        return false;
    }
    return (
        !keyword ||
        record.bvid.toLowerCase().includes(keyword) ||
        record.title?.toLowerCase().includes(keyword) === true ||
        record.partTitle?.toLowerCase().includes(keyword) === true
    );
}

export class Timeline {
    private readonly parts = new Map<string, Entry[]>();
    private readonly entries: Entry[];
    private filtered: Entry[] = [];
    private filters?: Filters;
    private days: Day[] = [];
    private columns = 5;
    private lines: 1 | 2 = 2;
    private rows = 0;

    constructor(records: HistoryRecord[]) {
        this.entries = records.map((record) => {
            const entry = { record, date: localDate(new Date(record.updatedAt)) };
            const parts = this.parts.get(record.bvid);
            if (parts) {
                parts.push(entry);
            } else {
                this.parts.set(record.bvid, [entry]);
            }
            return entry;
        });
        // 整个快照只排序一次。同一 BV 先命中的分 P 就是当前筛选条件下的代表记录。
        this.entries.sort((a, b) => compare(a.record, b.record));
    }

    get videos() {
        return this.parts.size;
    }

    sync(records: StoredRecord[]): Changes {
        const updated: HistoryRecord[] = [];
        let refresh = false;
        let rebuild = false;
        for (const record of records) {
            const group = this.parts.get(record.bvid);
            const entry = group?.find((item) => item.record.p === record.p);
            if (!group || !entry) {
                if (record.status !== "deleted") {
                    refresh = true;
                }
                continue;
            }
            if (record.revision <= entry.record.revision) {
                continue;
            }
            const index = this.entries.indexOf(entry);
            if (record.status === "deleted") {
                this.entries.splice(index, 1);
                group.splice(group.indexOf(entry), 1);
                if (!group.length) {
                    this.parts.delete(record.bvid);
                }
                rebuild = true;
                continue;
            }
            // 仅在排序、日期都不变时替换快照。否则保留原版本，旧卡片不能删除新进度。
            const before = this.entries[index - 1];
            const after = this.entries[index + 1];
            if (
                localDate(new Date(record.updatedAt)) !== entry.date ||
                (before && compare(before.record, record) > 0) ||
                (after && compare(record, after.record) > 0)
            ) {
                refresh = true;
                continue;
            }
            const filters = this.filters;
            const previouslyMatched = filters && matches(entry, filters);
            entry.record = record;
            if (filters && previouslyMatched !== matches(entry, filters)) {
                rebuild = true;
            }
            updated.push(record);
        }
        if (rebuild && this.filters) {
            this.query(this.filters, this.columns, this.lines);
        }
        return { updated, rebuild, refresh, valid: this.entries.length, videos: this.videos };
    }

    query(filters: Filters, columns: number, lines: 1 | 2 = 2) {
        this.filters = { ...filters, keyword: filters.keyword.trim().toLowerCase() };
        this.filtered = [];
        this.days = [];
        const seen = new Set<string>();
        let day: Day | undefined;
        for (const entry of this.entries) {
            const { record, date } = entry;
            if (seen.has(record.bvid) || !matches(entry, this.filters)) {
                continue;
            }
            if (!filters.byPart) {
                seen.add(record.bvid);
            }
            if (!day || day.date !== date) {
                day = { date, count: 0, start: this.filtered.length, firstRow: 0 };
                this.days.push(day);
            }
            day.count++;
            this.filtered.push(entry);
        }
        return this.layout(columns, lines, 0);
    }

    // 尺寸变化只重算每一天的行偏移。anchor 是旧屏第一条记录在筛选结果中的位置。
    layout(columns: number, lines: 1 | 2, anchor: number) {
        anchor = Math.min(anchor, this.filtered.length - 1);
        this.columns = Math.min(5, Math.max(1, columns));
        this.lines = lines;
        this.rows = 0;
        let row = 0;
        for (const day of this.days) {
            day.firstRow = this.rows;
            if (anchor >= day.start && anchor < day.start + day.count) {
                row = day.firstRow + Math.floor((anchor - day.start) / this.columns);
            }
            this.rows += Math.ceil(day.count / this.columns);
        }
        return this.window(row - (row % this.lines));
    }

    window(target: number): View {
        const row = Math.max(0, Math.min(target, this.rows - 1));
        const groups: DayGroup[] = [];
        let start = 0;
        let end = 0;
        // 按整日累计行数二分定位，日期间的留白不占用记录下标。
        let low = 0;
        let high = this.days.length;
        while (low + 1 < high) {
            const mid = (low + high) >>> 1;
            if (this.days[mid]!.firstRow <= row) {
                low = mid;
            } else {
                high = mid;
            }
        }
        for (let i = low; i < this.days.length; i++) {
            const day = this.days[i]!;
            if (day.firstRow >= row + this.lines) {
                break;
            }
            const first = day.start + Math.max(0, row - day.firstRow) * this.columns;
            if (!groups.length) {
                start = first;
            }
            end = day.start + Math.min(day.count, (row + this.lines - day.firstRow) * this.columns);
            const items = this.filtered
                .slice(first, end)
                .map(({ record }) => ({ record, partCount: this.parts.get(record.bvid)!.length }));
            groups.push({ date: day.date, count: day.count, items });
        }
        return { groups, matched: this.filtered.length, start, end, row, rows: this.rows };
    }

    details(bvid: string) {
        const filters = this.filters;
        if (!filters) {
            return [];
        }
        return (this.parts.get(bvid) ?? [])
            .map((entry) => ({ record: entry.record, matches: matches(entry, filters) }))
            .sort((a, b) => a.record.p - b.record.p);
    }
}
