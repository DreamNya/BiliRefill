// 构建时常量。Chromium 包不调用 Firefox 的 data_collection API。
declare global {
    const __FIREFOX__: boolean;
}

type Data = "browsingActivity" | "authenticationInfo" | "websiteContent" | "websiteActivity" | "technicalAndInteraction";
type Permission = { origins: string[]; data_collection: Data[] };

export function mediaPermission(hosts: { origins: string[] }): Permission {
    return { ...hosts, data_collection: ["browsingActivity"] };
}

// 浏览活动由历史页和 WebDAV 共用，设置备份另有用户独立控制的开关。
const serverOnly: Data[] = ["authenticationInfo", "websiteContent", "websiteActivity"];

async function grantedData() {
    const grants: chrome.permissions.Permissions & { data_collection?: Data[] } = await chrome.permissions.getAll();
    return new Set(grants.data_collection);
}

function serverPermission(origin: string, upload: boolean, settings = false): Permission {
    const data: Data[] = ["authenticationInfo"];
    if (upload) {
        data.push("browsingActivity", "websiteContent", "websiteActivity");
        if (settings) {
            data.push("technicalAndInteraction");
        }
    }
    return { origins: [origin], data_collection: data };
}

export async function requestServer(origin: string, upload: boolean) {
    // 先发出原有站点权限查询，再在同一次点击内立即申请。等待任一个 Promise 都会丢失用户手势。
    const permission = serverPermission(origin, upload);
    const [existing, before, granted] = await Promise.all([
        chrome.permissions.contains({ origins: [origin] }),
        grantedData(),
        chrome.permissions.request(permission),
    ]);
    if (!granted) {
        throw new Error("未获得服务器访问或数据传输权限");
    }
    const added = serverOnly.filter((key) => permission.data_collection.includes(key) && !before.has(key));
    return { existing, added };
}

export async function releaseServerData(keys = serverOnly) {
    if (!keys.length) {
        return true;
    }
    try {
        const permission: Permission = { origins: [], data_collection: keys };
        await chrome.permissions.remove(permission);
        const remaining = await grantedData();
        return keys.every((key) => !remaining.has(key));
    } catch {
        return false;
    }
}

export async function checkServer(origin: string, upload: boolean, settings: boolean) {
    if (!(await chrome.permissions.contains(serverPermission(origin, upload, settings)))) {
        throw new Error("WebDAV 授权已撤销，请在 WebDAV 管理页重新保存配置");
    }
}

export function settingsPermission(): Permission {
    return { origins: [], data_collection: ["technicalAndInteraction"] };
}
