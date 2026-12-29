import { parseScheme, schemeKey, type ColorScheme } from "./color-scheme";
import { creatorDefaults, creatorSettings, type CreatorSettings } from "./creator-preferences";
import { isObject } from "./identity";

export const progressKey = "bilirefill:showProgress";
export const themeKey = "bilirefill:badgeTheme";
export const panelPositionKey = "bilirefill:historyPanelPosition";
export type BadgeTheme = "classic" | "strawberry" | "sky-soda";
export type PanelPosition = { left: number; top: number };

export function parseBadgeTheme(value: unknown): BadgeTheme {
    return value === "strawberry" || value === "sky-soda" ? value : "classic";
}

export function isPanelPosition(value: unknown): value is PanelPosition {
    return isObject(value) && Number.isFinite(value.left) && Number.isFinite(value.top);
}

export type ExtensionSettings = CreatorSettings & {
    [progressKey]: boolean;
    [themeKey]: BadgeTheme;
    [schemeKey]: ColorScheme;
    [panelPositionKey]: PanelPosition | null;
};

export const extensionDefaults: ExtensionSettings = {
    ...creatorDefaults,
    [progressKey]: true,
    [themeKey]: "classic",
    [schemeKey]: "system",
    [panelPositionKey]: null,
};

// 只复制持久化的用户选项，排除通知、临时状态和任何未知字段。
export function extensionSettings(values: Record<string, unknown>): ExtensionSettings {
    const position = values[panelPositionKey];
    return {
        ...creatorSettings(values),
        [progressKey]: values[progressKey] !== false,
        [themeKey]: parseBadgeTheme(values[themeKey]),
        [schemeKey]: parseScheme(values[schemeKey]),
        [panelPositionKey]: isPanelPosition(position) ? { left: position.left, top: position.top } : null,
    };
}

// 仅从规范化后的白名单取值。缺失或无效的字段不能用默认值覆盖本机设置。
export function importableSettings(values: Record<string, unknown>): Partial<ExtensionSettings> {
    return Object.fromEntries(
        Object.entries(extensionSettings(values)).filter(([key, expected]) => {
            if (!Object.hasOwn(values, key)) {
                return false;
            }
            const value = values[key];
            return key === panelPositionKey && expected !== null
                ? isPanelPosition(value) && Object.keys(value).length === 2
                : value === expected;
        })
    );
}

export function sameSettings(a: ExtensionSettings, b: ExtensionSettings) {
    return JSON.stringify(extensionSettings(a)) === JSON.stringify(extensionSettings(b));
}
