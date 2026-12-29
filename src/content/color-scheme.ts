import { parseScheme, schemeKey, schemeNames, type ColorScheme } from "../shared/color-scheme";

export async function initColorScheme() {
    const root = document.documentElement;
    const toggle = document.querySelector<HTMLButtonElement>("#toggleScheme");
    const system = matchMedia("(prefers-color-scheme: dark)");

    function setLabel(text: string) {
        if (toggle) {
            toggle.title = text;
            toggle.setAttribute("aria-label", text);
        }
    }

    function renderButton() {
        if (!toggle) {
            return;
        }
        const current = parseScheme(root.dataset.scheme);
        const preferred = system.matches ? "dark" : "light";
        const opposite = system.matches ? "light" : "dark";
        const next = current === "system" ? opposite : current === opposite ? preferred : "system";
        toggle.value = next;
        setLabel("当前主题为" + schemeNames[current] + "，点击切换到" + schemeNames[next]);
    }

    function apply(scheme: ColorScheme) {
        root.dataset.scheme = scheme;
        renderButton();
        try {
            localStorage.setItem(schemeKey, scheme);
        } catch {
            // 缓存不可写时仍可通过扩展设置切换和恢复主题。
        }
    }

    renderButton();
    let committed = parseScheme(root.dataset.scheme);
    let changed = false;
    let saving = false;
    let queued: ColorScheme | undefined;

    chrome.storage.local.onChanged.addListener((changes) => {
        if (changes[schemeKey]) {
            changed = true;
            committed = parseScheme(changes[schemeKey].newValue);
            if (queued === undefined) {
                apply(committed);
            }
        }
    });

    async function flush() {
        if (saving) {
            return;
        }
        saving = true;
        try {
            while (queued !== undefined) {
                const target = queued;
                queued = undefined;
                await chrome.storage.local.set({ [schemeKey]: target });
                committed = target;
            }
        } catch {
            queued = undefined;
            apply(committed);
            const hint = document.getElementById("hint");
            if (hint) {
                hint.textContent = "主题保存失败，请重试。";
            }
        } finally {
            saving = false;
        }
    }

    try {
        const settings = await chrome.storage.local.get(schemeKey);
        if (!changed) {
            committed = parseScheme(settings[schemeKey]);
            apply(committed);
        }
        if (toggle) {
            system.addEventListener("change", renderButton);
            toggle.disabled = false;
            toggle.addEventListener("click", () => {
                // 弹窗可能在点击后立即关闭，先更新下一次首屏所需的缓存。
                const next = parseScheme(toggle.value);
                apply(next);
                queued = next;
                void flush();
            });
        }
    } catch {
        setLabel("无法读取主题设置，请重新打开。");
    }
}

if (typeof document !== "undefined") {
    void initColorScheme();
}
