export const schemeKey = "bilirefill:colorScheme";
export type ColorScheme = "system" | "light" | "dark";
export const schemeNames = { system: "自动（跟随系统）", light: "日间", dark: "夜间" };

export function parseScheme(value: unknown): ColorScheme {
    return value === "light" || value === "dark" ? value : "system";
}
