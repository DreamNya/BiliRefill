import type { HistoryClient } from "../content/history-client";
import type { HistoryRecord } from "../shared/history";
import type { Version } from "./protocol";
import { suggestRefresh } from "./sync";

export type RemovePart = (record: HistoryRecord, title: string) => void;

export function setupDeletion(client: HistoryClient, verify: (key: Version) => void, schedule: () => void) {
    const dialog = document.querySelector<HTMLDialogElement>("#delete-dialog")!;
    const title = dialog.querySelector<HTMLElement>("#delete-title")!;
    const video = dialog.querySelector<HTMLElement>("#delete-video")!;
    const info = dialog.querySelector<HTMLElement>("#delete-info")!;
    const error = dialog.querySelector<HTMLElement>("#delete-error")!;
    const cancel = dialog.querySelector<HTMLButtonElement>("button")!;
    const confirm = dialog.querySelector<HTMLButtonElement>("#delete-confirm")!;
    let target: HistoryRecord | undefined;

    function open(record: HistoryRecord, name: string) {
        target = record;
        title.textContent = "删除 P" + record.p + " 的观看记录？";
        video.textContent = name + (record.partTitle ? " · " + record.partTitle : "");
        info.textContent =
            record.bvid +
            " · " +
            new Date(record.updatedAt).toLocaleString() +
            "。仅删除此分 P 的本地观看记录和进度，其他分 P 不受影响。";
        error.hidden = true;
        confirm.disabled = cancel.disabled = false;
        dialog.showModal();
        schedule();
    }

    dialog.oncancel = (event) => {
        if (cancel.disabled) {
            event.preventDefault();
        }
    };
    dialog.onclose = () => {
        target = undefined;
        schedule();
    };
    confirm.onclick = async () => {
        const record = target;
        if (!record) {
            return;
        }
        confirm.disabled = cancel.disabled = true;
        // 只使用打开确认框时的版本。确认期间即便收到新进度，也不替用户提升删除版本。
        const reply = await client.deletePart(record, record.revision);
        if (reply.ok) {
            verify({ ...record, revision: reply.data.revision });
            if (target === record) {
                dialog.close();
            }
            return;
        }
        if (target !== record) {
            return;
        }
        cancel.disabled = false;
        error.hidden = false;
        if (reply.error.code === "CONFLICT") {
            verify(record);
            error.textContent = "记录已改变，本次未删除。请刷新历史后核对最新进度。";
            suggestRefresh("记录已改变，点击刷新");
        } else {
            error.textContent = "无法确认删除结果，请刷新历史后核对。";
            suggestRefresh("请刷新历史核对删除结果");
        }
    };
    return { open, close: () => dialog.close() };
}
