import { recentDays } from "./dates";
import type { Filters } from "./protocol";

export const form = document.querySelector<HTMLFormElement>("#filters")!;
const keyword = form.querySelector<HTMLInputElement>("#keyword")!;
const status = form.querySelector<HTMLSelectElement>("#status")!;
const mode = form.querySelector<HTMLSelectElement>("#mode")!;
const period = form.querySelector<HTMLSelectElement>("#period")!;
const dates = form.querySelector<HTMLElement>("#dates")!;
const from = form.querySelector<HTMLInputElement>("#from")!;
const to = form.querySelector<HTMLInputElement>("#to")!;
const dateError = form.querySelector<HTMLElement>("#date-error")!;
const duration = form.querySelector<HTMLSelectElement>("#duration")!;
const durationRange = form.querySelector<HTMLElement>("#duration-range")!;
const minDuration = form.querySelector<HTMLInputElement>("#min-duration")!;
const maxDuration = form.querySelector<HTMLInputElement>("#max-duration")!;
const durationError = form.querySelector<HTMLElement>("#duration-error")!;

function readDuration(): Filters["duration"] | null {
    const preset = duration.value;
    durationRange.hidden = preset !== "custom";
    minDuration.disabled = maxDuration.disabled = durationRange.hidden;
    durationError.textContent = "";
    if (durationRange.hidden) {
        return preset === "short" || preset === "medium" || preset === "long" ? preset : undefined;
    }
    if (!minDuration.validity.valid || !maxDuration.validity.valid) {
        durationError.textContent = "请输入大于或等于 0 的分钟数。";
        return null;
    }
    if (!minDuration.value && !maxDuration.value) {
        return undefined;
    }
    const minMinutes = minDuration.value ? minDuration.valueAsNumber : 0;
    const maxMinutes = maxDuration.value ? maxDuration.valueAsNumber : Infinity;
    if (minMinutes > maxMinutes) {
        durationError.textContent = "最长时长不能小于最短时长。";
        return null;
    }
    return { minMinutes, maxMinutes };
}

export function readFilters(): Filters | null {
    dates.hidden = !period.value;
    if (period.value === "7" || period.value === "30") {
        const range = recentDays(Number(period.value));
        from.value = range.from;
        to.value = range.to;
    }
    const invalid =
        !dates.hidden && (from.validity.badInput || to.validity.badInput || (from.value && to.value && from.value > to.value));
    dateError.textContent = invalid ? "请填写有效日期，结束日期不能早于开始日期。" : "";
    const range = readDuration();
    if (invalid || range === null) {
        return null;
    }
    return {
        keyword: keyword.value,
        status: status.value as Filters["status"],
        byPart: mode.value === "part",
        from: dates.hidden ? "" : from.value,
        to: dates.hidden ? "" : to.value,
        duration: range,
    };
}

export function bindFilters(update: (delay: number) => void) {
    let composing = false;
    keyword.addEventListener("compositionstart", () => {
        composing = true;
    });
    keyword.addEventListener("compositionend", () => {
        composing = false;
        update(150);
    });
    keyword.addEventListener("input", () => {
        if (!composing) {
            update(150);
        }
    });
    durationRange.addEventListener("input", () => update(150));
    form.addEventListener("change", (event) => {
        if (event.target === keyword || event.target === minDuration || event.target === maxDuration) {
            return;
        }
        if (event.target === from || event.target === to) {
            period.value = "custom";
        }
        update(0);
    });
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!composing) {
            update(0);
        }
    });
    form.addEventListener("reset", () => queueMicrotask(() => update(0)));
}
