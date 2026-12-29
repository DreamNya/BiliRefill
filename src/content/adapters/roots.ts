// 仅使用 body 直属的站点容器；旧布局没有这些容器时保留 body 兜底。
const ids = new Set(["app", "playlist-video-app", "i_cecream"]);

export function appRoots(extraClass?: string) {
    const roots: HTMLElement[] = [];
    let hasApp = false;
    for (const child of document.body.children) {
        if (!(child instanceof HTMLElement)) {
            continue;
        }
        if (ids.has(child.id)) {
            hasApp = true;
            roots.push(child);
        } else if (extraClass && child.classList.contains(extraClass)) {
            roots.push(child);
        }
    }
    // 额外容器不能让旧布局丢失 body 兜底。
    return hasApp ? roots : [document.body];
}

export function hasAppRoot(nodes: NodeList, extraClass?: string) {
    for (const node of nodes) {
        if (node instanceof HTMLElement && (ids.has(node.id) || (extraClass && node.classList.contains(extraClass)))) {
            return true;
        }
    }
    return false;
}
