import type { HistoryClient } from "../content/history-client";
import type { HistoryDraft, HistoryRecord } from "../shared/history";
import { keyId } from "../shared/identity";
import type { Video } from "./metadata";
import type { Version, View } from "./protocol";

const maxAttempted = 2000;

export function resolvedDurationDraft(record: HistoryRecord, partCount: number, video: Video): HistoryDraft | null {
    if (
        partCount !== 1 ||
        record.p !== 1 ||
        video.videos !== 1 ||
        video.duration === null ||
        (record.durationSec !== null && record.durationSource !== "estimated") ||
        (record.positionSec !== null && video.duration < Math.floor(record.positionSec))
    ) {
        return null;
    }
    const draft: HistoryDraft & { revision?: number } = { ...record, durationSec: video.duration };
    delete draft.revision;
    delete draft.durationSource;
    return draft;
}

export function createDurationBackfill(
    client: Pick<HistoryClient, "savePart">,
    view: () => View | undefined,
    verify: (key: Version) => void
) {
    const attempted = new Map<string, number>();

    function remember(id: string, revision: number) {
        if (attempted.size >= maxAttempted && !attempted.has(id)) {
            attempted.delete(attempted.keys().next().value!);
        }
        attempted.set(id, revision);
    }

    function apply(videos: Video[]) {
        const current = view();
        if (!current || !videos.length) {
            return;
        }
        const byBvid = new Map<string, Video>();
        for (const video of videos) {
            if (video.videos === 1 && video.duration !== null) {
                byBvid.set(video.bvid, video);
            }
        }
        if (!byBvid.size) {
            return;
        }
        for (const group of current.groups) {
            for (const { record, partCount } of group.items) {
                const video = byBvid.get(record.bvid);
                if (!video) {
                    continue;
                }
                const id = keyId(record);
                if (attempted.get(id) === record.revision) {
                    continue;
                }
                const draft = resolvedDurationDraft(record, partCount, video);
                if (!draft) {
                    continue;
                }
                remember(id, record.revision);
                void client.savePart(draft, record.revision).then((reply) => {
                    if (reply.ok) {
                        verify({ bvid: record.bvid, p: record.p, revision: reply.data.revision });
                    } else if (reply.error.code === "CONFLICT") {
                        verify({ bvid: record.bvid, p: record.p, revision: record.revision });
                    }
                });
            }
        }
    }

    return {
        apply,
        reset() {
            attempted.clear();
        },
    };
}
