import { DavError, DavLimitError } from "../backup/dav";

export const el = (id: string) => document.getElementById(id)!;
export const input = (id: string) => el(id) as HTMLInputElement;
export const config = el("config") as HTMLDetailsElement;
export const time = (n?: number) => (n ? new Date(n).toLocaleString() : "—");
let revealed = false;
export function reveal(target = el("feedback")) {
    revealed = true;
    target.scrollIntoView({
        block: "nearest",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
}
export function notice(message: string, error = false) {
    const p = document.querySelector<HTMLElement>("[role=status]")!;
    p.textContent = message;
    p.classList.toggle("error", error);
}
let busy = false;
export async function run(action: () => Promise<void>, message = "正在处理…") {
    if (busy) {
        return;
    }
    busy = true;
    const main = document.querySelector("main")!;
    main.setAttribute("aria-busy", "true");
    main.inert = true;
    notice(message);
    if (message) {
        reveal();
    }
    revealed = false;
    try {
        await action();
    } catch (e) {
        revealed = false;
        notice(
            e instanceof DavError || e instanceof DavLimitError || (e instanceof Error && e.constructor === Error)
                ? e.message
                : "操作失败，请检查连接、授权或备份格式",
            true
        );
    } finally {
        main.inert = false;
        main.removeAttribute("aria-busy");
        busy = false;
        if (!revealed && document.querySelector("[role=status]")!.textContent) {
            reveal();
        }
    }
}
export function click(id: string, action: () => Promise<void>, message?: string) {
    el(id).onclick = () => void run(action, message);
}
export function download(blob: Blob, name: string) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "bilirefill-" + name + ".json.gz";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
