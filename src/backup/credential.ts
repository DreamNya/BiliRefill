import type { Settings } from "./state";

export type Credential = {
    version: 1;
    key: CryptoKey;
    iv: Uint8Array<ArrayBuffer>;
    ciphertext: ArrayBuffer;
};

export const unlockError = "无法解密已保存的应用密码，请重新输入并保存配置。";

// 仅绑定配置身份。进度、备份间隔和保留数量可以独立更新。
function parameters(s: Settings, iv: Credential["iv"]) {
    const context = ["bilirefill-webdav", 1, s.secretKey, s.address, s.user, s.device];
    return { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(JSON.stringify(context)) };
}

export async function encryptPassword(s: Settings, pass: string): Promise<Credential> {
    try {
        const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ciphertext = await crypto.subtle.encrypt(parameters(s, iv), key, new TextEncoder().encode(pass));
        return { version: 1, key, iv, ciphertext };
    } catch {
        throw new Error("无法加密应用密码，请取消勾选「在本机记住应用密码」后重试。");
    }
}

export async function decryptPassword(s: Settings, credential: Credential | undefined) {
    if (credential?.version !== 1) {
        throw new Error(unlockError);
    }
    try {
        const { key, iv, ciphertext } = credential;
        const bytes = await crypto.subtle.decrypt(parameters(s, iv), key, ciphertext);
        return new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(bytes);
    } catch {
        throw new Error(unlockError);
    }
}
