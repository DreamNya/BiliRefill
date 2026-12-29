import { parseScheme, schemeKey } from "../shared/color-scheme";

// 在样式表之前同步执行，首帧不等待主脚本或 chrome.storage。
try {
    document.documentElement.dataset.scheme = parseScheme(localStorage.getItem(schemeKey));
} catch {
    document.documentElement.dataset.scheme = "system";
}
