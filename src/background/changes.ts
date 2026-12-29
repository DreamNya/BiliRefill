import { changeKey, type BulkChange, type Change, type WriteData, type WriteMessage } from "../shared/protocol";
import { summarize, type StoredRecord } from "../shared/history";

export async function notifyImport(rows: StoredRecord[], bulk = false) {
    if (!bulk && !rows.length) {
        return;
    }
    const eventId = crypto.randomUUID();
    const payload: BulkChange | Change[] = bulk
        ? { eventId, operation: "import" }
        : rows.map(({ bvid, p, revision, status }) => ({
              bvid,
              p,
              revision,
              eventId,
              operationId: eventId,
              operation: status === "deleted" ? "delete" : "save",
          }));
    try {
        await chrome.storage.local.set({ [changeKey]: payload });
    } catch (error) {
        console.warn("[BiliRefill] 导入已提交，跨页通知失败", error);
    }
}

export async function notifyChange(message: WriteMessage, { revision, record }: WriteData): Promise<void> {
    const { bvid, p } = message.type === "SAVE_PART" ? message.record : message;
    try {
        const change: Change = {
            bvid,
            p,
            revision,
            eventId: crypto.randomUUID(),
            operationId: message.operationId,
            operation: message.type === "SAVE_PART" ? "save" : "delete",
        };
        if (record) {
            // 用合并后的落库值生成摘要，不广播标题等与卡片无关的字段。
            change.summary = summarize({ bvid, p }, [record]);
        }
        await chrome.storage.local.set({ [changeKey]: change });
    } catch (error) {
        console.warn("[BiliRefill] 记录已提交，跨页通知失败", error);
    }
}
