import { bindBadgeHover, setTooltip } from "../content/popover";
import { compactProgress, isFinished, percentage, progressText, timestamp } from "../shared/format";
import type { HistoryRecord } from "../shared/history";
import type { DayGroup, Part, View } from "./protocol";
import type { RemovePart } from "./deletion";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = "") {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
}

function videoLink(record: HistoryRecord) {
    const link = element("a", "video");
    link.href = "https://www.bilibili.com/video/" + record.bvid + "/" + (record.p > 1 ? "?p=" + record.p : "");
    link.target = "_blank";
    link.rel = "noopener";
    return link;
}

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dateTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium", hourCycle: "h23" });

function timeOf(record: HistoryRecord) {
    const date = new Date(record.updatedAt);
    const time = element("time", "", clock.format(date));
    time.dateTime = date.toISOString();
    setTooltip(time, dateTime.format(date));
    return time;
}

function playback(record: HistoryRecord) {
    if (record.status === "visited") {
        return { text: "已访问", percent: null };
    }
    const percent = percentage(record);
    return { text: "已观看 " + progressText(record.positionSec, percent), percent };
}

function drawPlayback(cover: HTMLElement, record: HistoryRecord, partCount: number) {
    cover.querySelector(".bilirefill-mark")?.remove();
    cover.querySelector(".duration")?.remove();
    const mark = element("div", "bilirefill-mark");
    const { text, percent } = playback(record);
    const part = record.p !== 1 || partCount > 1 ? "P" + record.p : "";
    const prefix = part ? part + " · " : "";
    const badge = element("span", "bilirefill-badge", prefix + text);
    bindBadgeHover(badge);
    setTooltip(badge, dateTime.format(record.updatedAt));
    badge.dataset.state = record.status;
    badge.dataset.compact = prefix + (percent === null ? text : percent + "%");
    // 草莓胶囊与站内角标共用短文案，经典主题仍保留原来的时间和分隔符。
    const short = compactProgress(record.positionSec, percent);
    badge.dataset.part = part ? part + " " + short : short;
    if (percent !== null) {
        badge.style.setProperty("--bilirefill-level", percent + "%");
    }
    mark.append(badge);
    if (percent !== null && percent > 0) {
        const bar = element("span", "bilirefill-progress");
        bar.style.setProperty("--bilirefill-width", Math.max(3, percent) + "%");
        mark.append(bar);
    }
    cover.append(mark);
    if (record.status === "watched" && isFinished(record)) {
        // 油猴脚本的满进度记录可能只有片尾位置。
        cover.append(element("span", "duration", timestamp(record.durationSec ?? record.positionSec)));
    } else if (record.durationSec) {
        const position = record.positionSec === null ? "" : timestamp(record.positionSec) + "/";
        const prefix = record.durationSource === "estimated" ? "约" : "";
        cover.append(element("span", "duration", position + prefix + timestamp(record.durationSec)));
    }
}

function deleteButton(p: number, action: () => void) {
    const button = element("button", "delete-part");
    button.type = "button";
    const label = "删除 P" + p + " 的观看记录";
    button.setAttribute("aria-label", label);
    setTooltip(button, label);
    button.setAttribute("aria-haspopup", "dialog");
    button.onclick = action;
    return button;
}

function card(item: DayGroup["items"][number], expand: (bvid: string) => void, remove: RemovePart) {
    const { record, partCount } = item;
    const root = element("article", "card");
    root.dataset.bvid = record.bvid;
    const link = videoLink(record);
    const cover = element("div", "cover");
    drawPlayback(cover, record, partCount);
    const localTitle = record.title || record.bvid;
    const title = element("strong", "title", localTitle);
    title.dataset.local = localTitle;
    setTooltip(title);
    link.append(cover, title);
    root.append(
        link,
        deleteButton(record.p, () => remove(item.record, title.textContent!))
    );
    if (partCount > 1) {
        const details = element("button", "details", partCount + "P");
        const label = partCount + " 条分 P";
        details.setAttribute("aria-label", label);
        setTooltip(details, label);
        details.setAttribute("aria-haspopup", "dialog");
        details.onclick = () => expand(record.bvid);
        root.append(details);
    }
    const footer = element("div", "meta");
    const owner = element("span", "owner");
    owner.append(element("span", "name", "暂无 UP 主信息"));
    footer.append(owner, timeOf(record));
    root.append(footer);
    return root;
}

export function updateProgress(container: HTMLElement, view: View, updated: HistoryRecord[]) {
    const cards = container.querySelectorAll<HTMLElement>(".card");
    view.groups
        .flatMap((group) => group.items)
        .forEach((item, index) => {
            const record = updated.find((next) => next.bvid === item.record.bvid && next.p === item.record.p);
            if (!record) {
                return;
            }
            item.record = record;
            const root = cards[index]!;
            drawPlayback(root.querySelector(".cover")!, record, item.partCount);
            root.querySelector("time")!.replaceWith(timeOf(record));
            const title = root.querySelector<HTMLElement>(".title")!;
            const localTitle = record.title || record.bvid;
            title.dataset.local = localTitle;
            if (!title.dataset.remote) {
                title.textContent = localTitle;
            }
        });
}

export function createTimeline(view: View, expand: (bvid: string) => void, remove: RemovePart) {
    const fragment = document.createDocumentFragment();
    for (const { date, count, items } of view.groups) {
        const group = element("section", "day");
        const heading = element("h2", "date", date.replaceAll("-", "/") + "（" + count + "个）");
        const grid = element("div", "grid");
        for (const item of items) {
            grid.append(card(item, expand, remove));
        }
        group.append(heading, grid);
        fragment.append(group);
    }
    return fragment;
}

export function renderParts(container: HTMLElement, parts: Part[], remove: RemovePart) {
    const fragment = document.createDocumentFragment();
    for (const { record, matches } of parts) {
        const link = videoLink(record);
        const title = "P" + record.p + " · " + (record.partTitle || record.title || record.bvid);
        const status = playback(record).text + " · " + dateTime.format(record.updatedAt) + (matches ? "" : " · 不符合当前筛选");
        link.append(element("strong", "", title), element("span", "", status));
        const row = element("div", "part-row");
        row.append(
            link,
            deleteButton(record.p, () => remove(record, record.title || record.bvid))
        );
        fragment.append(row);
    }
    container.replaceChildren(fragment);
}
