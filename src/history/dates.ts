// 使用本地日历日期，与原生 date 输入值保持一致，避免 UTC 转换导致跨日。
export function localDate(date: Date) {
    return [
        String(date.getFullYear()).padStart(4, "0"),
        String(date.getMonth() + 1).padStart(2, "0"),
        String(date.getDate()).padStart(2, "0"),
    ].join("-");
}

export function recentDays(count: number, now = new Date()) {
    const start = new Date(now);
    start.setDate(start.getDate() - count + 1);
    return { from: localDate(start), to: localDate(now) };
}
