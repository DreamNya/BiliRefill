import { defaultRates, type CreatorSettings } from "../shared/creator-preferences";
import { parseBadgeTheme } from "../shared/extension-settings";
import "./color-scheme";
import { watchCreatorSettings } from "./creator-settings";
import { setBadgeTheme, setProgress, watchCoverSettings } from "./cover-settings";
import { setTooltip, startTooltips } from "./popover";

const toggle = document.querySelector<HTMLInputElement>("#progress")!;
const themes = document.querySelectorAll<HTMLButtonElement>(".theme button");
const status = document.querySelector<HTMLElement>("#hint")!;
const progressHint = status.textContent;
let previousProgress: boolean | undefined;
const popup = new AbortController();
window.addEventListener("pagehide", () => popup.abort(), { once: true });

const about = document.querySelector<HTMLDialogElement>("#about")!;
document.querySelector<HTMLElement>("#aboutVersion")!.textContent = chrome.runtime.getManifest().version;
document.querySelector("#openAbout")!.addEventListener("click", () => about.showModal());
about.addEventListener("click", (event) => {
    if (event.target === about) {
        about.close();
    }
});

void watchCoverSettings(document.body, popup.signal, (enabled, theme) => {
    if (previousProgress !== enabled) {
        previousProgress = enabled;
        status.textContent = enabled ? progressHint : "完全使用原生进度条和观看角标";
    }
    toggle.checked = enabled;
    toggle.disabled = false;
    themes.forEach((button) => {
        button.setAttribute("aria-pressed", String(button.value === theme));
        button.disabled = false;
    });
}).catch(() => {
    status.textContent = "无法读取设置，请重新打开。";
});

themes.forEach((button) => {
    button.addEventListener("click", async () => {
        const theme = parseBadgeTheme(button.value);
        try {
            await setBadgeTheme(theme);
            status.textContent = theme === "classic" ? "已切换到经典黑主题。" : "杯中水位会随观看进度变化。";
        } catch {
            status.textContent = "保存失败，请重试。";
        }
    });
});

toggle.addEventListener("change", async () => {
    const enabled = toggle.checked;
    toggle.disabled = true;
    try {
        await setProgress(enabled);
    } catch {
        toggle.checked = !enabled;
        status.textContent = "保存失败，请重试。";
    } finally {
        toggle.disabled = false;
    }
});

const remember = document.querySelector<HTMLInputElement>("#rememberCreator")!;
const options = document.querySelector<HTMLElement>("#creatorOptions")!;
const speed = document.querySelector<HTMLSelectElement>("#defaultPlaybackRate")!;
const subtitle = document.querySelector<HTMLInputElement>("#rememberAISubtitle")!;
for (const rate of defaultRates) {
    speed.add(new Option(rate + "×", String(rate)));
}
let saved: CreatorSettings;
function renderSettings(settings: CreatorSettings) {
    saved = settings;
    remember.checked = settings.rememberCreator;
    remember.disabled = false;
    options.hidden = !remember.checked;
    speed.value = String(settings.defaultPlaybackRate);
    subtitle.checked = settings.rememberAISubtitle;
}
void watchCreatorSettings(popup.signal, renderSettings).catch(() => {
    status.textContent = "无法读取播放偏好，请重新打开。";
});
startTooltips(popup.signal);
for (const [control, description] of [
    [remember, "同一 UP 主的所有视频都会沿用你上次设置的倍速。你也可以选择记住 AI 中文字幕的开关状态。"],
    [speed, "如果你没有为某位 UP 主单独设置倍速，该 UP 主的所有视频都会按此倍速播放。"],
    [subtitle, "按 UP 主记住 AI 中文字幕的开关状态。下次观看同一 UP 主的视频时，自动沿用你的选择。"],
] as const) {
    setTooltip(control.closest("label")!, description);
    setTooltip(control, description);
    control.addEventListener("change", async () => {
        const value = control instanceof HTMLSelectElement ? Number(control.value) : control.checked;
        control.disabled = true;
        try {
            await chrome.storage.local.set({ [control.id]: value });
        } catch {
            renderSettings(saved);
            status.textContent = "播放偏好保存失败，请重试。";
        } finally {
            control.disabled = false;
        }
    });
}
