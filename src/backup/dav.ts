import { bounded, check, maxFile } from "./snapshot";
import { checkServer } from "../firefox";

declare const __DEV_BUILD__: boolean;
export const base = typeof __DEV_BUILD__ !== "undefined" && __DEV_BUILD__ ? "BiliRefill-DEV/" : "BiliRefill/";
export function validDevice(name: string) {
    return typeof name === "string" && /^[\p{L}\p{N}_-]{1,32}$/u.test(name);
}

export function endpoint(input: string) {
    check(
        /^https:\/\/[^/?#]+/i.test(input) && input.length <= 2048 && !/[\\?#\s]|%(?:2f|5c|25|2e)|\/\.{1,2}(?:\/|$)/i.test(input),
        "请输入 HTTPS 目录地址，不能含查询参数、反斜杠或上级路径"
    );
    const url = new URL(input);
    check(!url.username && !url.password && !url.hostname.includes("*"), "请单独填写账号和密码");
    if (!url.pathname.endsWith("/")) {
        url.pathname += "/";
    }
    return url;
}
export function originFor(url: URL) {
    return "https://" + url.hostname + "/*";
}

export class DavError extends Error {
    constructor(public status: number) {
        super(
            status === 401 || status === 403
                ? "认证失败或无访问权限，请检查应用密码与目录权限"
                : status === 507
                  ? "WebDAV 空间不足，请释放空间后重试"
                  : status === 404
                    ? "远端文件或目录不存在"
                    : status === 412
                      ? "远端文件发生变化，操作失败"
                      : status
                        ? "WebDAV 请求失败（HTTP " + status + "）"
                        : "连接失败或超时，请检查网络及 HTTPS 地址"
        );
    }
}

export class DavLimitError extends Error {}

type Tag = { name: string; local: string; text: string; children: Tag[] };
// Worker 没有 DOMParser。仅处理 DAV 目录清单的 XML 子集，不展开 DTD 或外部实体。
function xmlTree(xml: string) {
    const root: Tag = { name: "", local: "", text: "", children: [] };
    const stack = [root];
    let tokens = 0;
    for (const token of xml.replace(/^\s*<\?xml[^?]*\?>/i, "").match(/<[^<>]*>|[^<]+|</g) ?? []) {
        if (++tokens >= 120000) {
            throw new DavLimitError("目录响应过大");
        }
        check(stack.length < 32, "目录响应过大");
        const parent = stack.at(-1)!;
        if (!token.startsWith("<")) {
            parent.text += token;
            continue;
        }
        const match = /^<(\/?)([\w.:-]+)(?:\s[^<>]*)?(\/?)>$/.exec(token);
        check(match, "目录 XML 无效");
        const name = match[2]!;
        if (match[1]) {
            check(stack.length > 1 && parent.name === name);
            stack.pop();
        } else {
            const tag = { name, local: name.split(":").pop()!, text: "", children: [] };
            parent.children.push(tag);
            if (!token.endsWith("/>")) {
                stack.push(tag);
            }
        }
    }
    check(
        stack.length === 1 && root.children.length === 1 && !root.text.trim() && root.children[0]!.local === "multistatus",
        "目录响应不完整"
    );
    return root.children[0]!;
}
const child = (tag: Tag, local: string) => tag.children.find((t) => t.local === local);
function good(tag: Tag) {
    return /^HTTP\/[\d.]+\s+2\d\d\b/i.test(child(tag, "status")?.text.trim() ?? "");
}
type ListingEntry = { folder: boolean; size?: number };

function parseEntry(response: Tag, url: URL, base: string, withSize: boolean) {
    const href = child(response, "href")?.text.trim().replaceAll("&amp;", "&");
    check(href && href.length <= 4096 && !/[\\?#]|%(?:2f|5c|25|2e)|(?:^|\/)\.{1,2}(?:\/|$)/i.test(href), "目录路径不安全");
    const target = new URL(href, url);
    const path = decodeURIComponent(target.pathname).replace(/\/$/, "");
    check(
        target.origin === url.origin && !target.username && !target.password && (path === base || path.startsWith(base + "/")),
        "服务器返回了目录外路径"
    );
    const name = path.slice(base.length + 1);
    const states = response.children.filter((t) => t.local === "propstat");
    check(states.length > 0, "目录项状态异常");
    let type: Tag | undefined;
    let rawLength: string | undefined;
    for (const state of states) {
        const prop = child(state, "prop");
        if (good(state)) {
            const found = prop && child(prop, "resourcetype");
            if (found) {
                type = found;
            }
            const length = withSize && prop ? child(prop, "getcontentlength")?.text.trim() : undefined;
            if (length !== undefined) {
                rawLength = length;
            }
        } else {
            // 部分 WebDAV 服务对目录项的 getcontentlength 返回 404 propstat。
            const allowedMissing =
                withSize &&
                /^HTTP\/[\d.]+\s+404\b/i.test(child(state, "status")?.text.trim() ?? "") &&
                !!prop?.children.length &&
                prop.children.every((t) => t.local === "getcontentlength");
            check(allowedMissing, "目录清单包含失败项，已中止操作");
        }
    }
    check(type && (!child(response, "status") || good(response)), "目录项状态异常");
    const folder = !!child(type, "collection");
    let size: number | undefined;
    if (!folder && rawLength !== undefined && rawLength !== "") {
        check(/^\d+$/.test(rawLength), "目录项大小无效");
        const parsed = Number(rawLength);
        check(Number.isSafeInteger(parsed), "目录项大小无效");
        size = parsed;
    }
    return { name, folder, size };
}

function parseListing(xml: string, url: URL, withSize: boolean) {
    const entries = new Map<string, ListingEntry>();
    const base = decodeURIComponent(url.pathname).replace(/\/$/, "");
    for (const response of xmlTree(xml).children) {
        check(response.local === "response", "目录响应包含未知项");
        const entry = parseEntry(response, url, base, withSize);
        check(!entry.name.includes("/") && !entries.has(entry.name), "目录响应重复或超限");
        if (entries.size >= 5000) {
            throw new DavLimitError("目录响应重复或超限");
        }
        entries.set(entry.name, entry.folder ? { folder: true } : { folder: false, size: entry.size });
    }
    check(entries.get("")?.folder, "无法确认 WebDAV 目录");
    entries.delete("");
    return entries;
}
export function listing(xml: string, url: URL) {
    return new Map([...parseListing(xml, url, false)].map(([name, entry]) => [name, entry.folder]));
}
export function listingSizes(xml: string, url: URL) {
    return new Map(
        [...parseListing(xml, url, true)].filter(([, entry]) => !entry.folder).map(([name, entry]) => [name, entry.size])
    );
}
export function fileSize(xml: string, url: URL) {
    const responses = xmlTree(xml).children;
    check(responses.length === 1 && responses[0]!.local === "response", "目录响应包含未知项");
    const base = decodeURIComponent(url.pathname).replace(/\/$/, "");
    const entry = parseEntry(responses[0]!, url, base, true);
    check(entry.name === "" && !entry.folder, "目录项状态异常");
    return entry.size;
}
const sizeQuery = '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>';
export class Dav {
    declare includeSettings?: boolean;
    private readonly root: URL;
    private readonly auth: string;
    constructor(
        address: string,
        user: string,
        password: string,
        private device: string,
        private timeout = 20000
    ) {
        this.root = endpoint(address);
        check(
            user.length > 0 && user.length <= 256 && !user.includes(":") && password.length > 0 && password.length <= 2048,
            "请填写账号和应用密码"
        );
        this.auth = "Basic " + btoa(String.fromCharCode(...new TextEncoder().encode(user + ":" + password)));
    }
    get folder() {
        check(validDevice(this.device), "请先选择备份设备");
        return base + this.device + "/";
    }
    private async send(method: string, path: string, limit: number, body?: Blob, headers: Record<string, string> = {}) {
        check(
            !path.startsWith("/") && /^[\p{L}\p{N}_./-]*$/u.test(path) && !path.split("/").some((s) => s === "." || s === "..")
        );
        const url = new URL(path, this.root);
        check(url.origin === this.root.origin && url.pathname.startsWith(this.root.pathname));
        if (__FIREFOX__) {
            // 每片上传和断点续传也要重新检查，不能只在保存配置时验证。
            await checkServer(originFor(url), method === "PUT", !!this.includeSettings);
        }
        try {
            const response = await fetch(url, {
                method,
                body,
                headers: { Authorization: this.auth, ...headers },
                credentials: "omit",
                redirect: "error",
                cache: "no-store",
                referrerPolicy: "no-referrer",
                signal: AbortSignal.timeout(this.timeout),
            });
            if (
                !response.ok ||
                (method === "PROPFIND"
                    ? response.status !== 207
                    : response.status === 207 || (method === "DELETE" && ![200, 204].includes(response.status)))
            ) {
                await response.body?.cancel();
                throw new DavError(response.status);
            }
            if (!limit) {
                await response.body?.cancel();
                return new Blob();
            }
            return response.body ? await bounded(response.body, limit) : new Blob();
        } catch (e) {
            if (method === "PROPFIND" && e instanceof Error && e.message === "文件或解压后的内容超过安全上限") {
                throw new DavLimitError("目录响应过大");
            }
            if (e instanceof TypeError || e instanceof DOMException) {
                throw new DavError(0);
            }
            throw e;
        }
    }
    async list(path: string, depth = 1) {
        const xml = await this.send(
            "PROPFIND",
            path,
            4 * 1024 * 1024,
            new Blob(['<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>'], { type: "application/xml" }),
            { Depth: String(depth) }
        );
        return listing(new TextDecoder("utf-8", { fatal: true }).decode(await xml.arrayBuffer()), new URL(path, this.root));
    }
    async sizes(path: string) {
        const xml = await this.send("PROPFIND", path, 4 * 1024 * 1024, new Blob([sizeQuery], { type: "application/xml" }), {
            Depth: "1",
        });
        return listingSizes(new TextDecoder("utf-8", { fatal: true }).decode(await xml.arrayBuffer()), new URL(path, this.root));
    }
    async size(path: string) {
        const xml = await this.send("PROPFIND", path, 64 * 1024, new Blob([sizeQuery], { type: "application/xml" }), {
            Depth: "0",
        });
        return fileSize(new TextDecoder("utf-8", { fatal: true }).decode(await xml.arrayBuffer()), new URL(path, this.root));
    }
    get(path: string, limit = maxFile) {
        return this.send("GET", path, Math.min(limit, maxFile));
    }
    mkdir(path: string) {
        return this.send("MKCOL", path, 0);
    }
    remove(path: string) {
        check(/\.(?:manifest\.json|json\.gz(?:\.\d{3})?)$/.test(path), "只能删除备份文件");
        return this.send("DELETE", path, 0);
    }
    put(path: string, file: Blob) {
        return this.send("PUT", path, 0, file, {
            "Content-Type": path.endsWith(".gz")
                ? "application/gzip"
                : path.endsWith(".json")
                  ? "application/json"
                  : "application/octet-stream",
        });
    }
}
