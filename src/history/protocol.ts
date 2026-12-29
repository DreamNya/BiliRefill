import type { HistoryRecord } from "../shared/history";
import type { PartKey } from "../shared/identity";

export type Filters = {
    keyword: string;
    status: "all" | "watched" | "visited" | "finished" | "unfinished";
    from: string;
    to: string;
    duration?: "short" | "medium" | "long" | { minMinutes: number; maxMinutes: number };
    byPart: boolean;
};

export type Stats = { videos: number; valid: number; broken: number };
export type DayGroup = { date: string; count: number; items: { record: HistoryRecord; partCount: number }[] };
export type View = { groups: DayGroup[]; matched: number; start: number; end: number; row: number; rows: number };
export type Part = { record: HistoryRecord; matches: boolean };
export type Layout = { columns: number; lines: 1 | 2 };
export type Version = PartKey & { revision: number };
export type Changes = {
    updated: HistoryRecord[];
    rebuild: boolean;
    refresh: boolean;
    valid: number;
    videos: number;
};

export type Request =
    | { type: "INIT" }
    | { type: "SYNC"; keys: Version[] }
    | { type: "QUERY"; requestId: number; filters: Filters; layout: Layout }
    | { type: "LAYOUT"; requestId: number; layout: Layout; anchor: number }
    | { type: "WINDOW" | "PREPARE"; requestId: number; row: number }
    | { type: "GET_PARTS"; requestId: number; bvid: string };

export type Reply =
    | { type: "PROGRESS"; read: number }
    | { type: "SORTING"; total: number }
    | { type: "READY"; stats: Stats }
    | { type: "CHANGED"; changes: Changes }
    | { type: "SYNC_ERROR" }
    | { type: "RESULT" | "PREPARED"; requestId: number; view: View }
    | { type: "PARTS"; requestId: number; parts: Part[] }
    | { type: "ERROR" };
