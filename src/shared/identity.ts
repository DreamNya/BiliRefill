export type SummaryKey = { bvid: string; p?: number };
export type PartKey = { bvid: string; p: number };
export type VideoIdentity = PartKey & { cid: number | null; explicitPart: boolean };

const bvidPattern = /^BV[A-Za-z0-9]{10}$/;

export function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function positive(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isSummaryKey(value: unknown): value is SummaryKey {
    return (
        isObject(value) &&
        typeof value.bvid === "string" &&
        bvidPattern.test(value.bvid) &&
        (!("p" in value) || positive(value.p))
    );
}

export function isPartKey(value: unknown): value is PartKey & Record<string, unknown> {
    return isSummaryKey(value) && positive(value.p);
}

export function keyId({ bvid, p }: SummaryKey): string {
    return p === undefined ? bvid : bvid + ":" + p;
}

export function parseIdentity(pathname: string, parts: string[], cid: unknown = null): VideoIdentity | null {
    const match = /^\/video\/bv([a-z0-9]{10})\/?$/i.exec(pathname);
    if (!match || parts.length > 1 || (cid !== null && !positive(cid))) {
        return null;
    }
    const raw = parts[0];
    if (raw !== undefined && !/^[1-9]\d*$/.test(raw)) {
        return null;
    }
    const p = raw === undefined ? 1 : Number(raw);
    return positive(p) ? { bvid: "BV" + match[1], p, explicitPart: raw !== undefined, cid } : null;
}
