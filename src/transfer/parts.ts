export function downloadParts(parts: Blob[], name: string, container: HTMLElement, download: (blob: Blob, name: string) => void) {
    container.replaceChildren();
    if (parts.length === 1) {
        download(parts[0]!, name);
        return;
    }
    const title = document.createElement("p");
    title.textContent = "文件较大，已分为 " + parts.length + " 份。请下载全部分卷，恢复时逐份导入。";
    container.append(title);
    for (const [i, part] of parts.entries()) {
        const button = document.createElement("button");
        button.textContent = "下载第 " + (i + 1) + " 份";
        button.onclick = () => download(part, name + "-part-" + (i + 1) + "-of-" + parts.length);
        container.append(button);
    }
    container.scrollIntoView({ block: "nearest" });
}
