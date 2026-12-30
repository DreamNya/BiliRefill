import "../content/color-scheme";
import { releaseServerData, requestServer, settingsPermission } from "../firefox";
import { unlockError } from "../backup/credential";
import { base, Dav, DavError, endpoint, originFor, validDevice } from "../backup/dav";
import { check, day } from "../backup/snapshot";
import {
    connect,
    defaultPolicy,
    exclusive,
    hasPassword,
    markUnlockError,
    password,
    read,
    readEntries,
    save,
    saveConfiguration,
    schedule,
    watchState,
    type Settings,
} from "../backup/state";
import { deleteVersion, deviceFiles, download, versionPages, type Manifest } from "../backup/storage";
import { isDisableOnly, planSettingsSave, removableOrigin, validatePolicy, type SaveForm } from "./config";
import { click, config, download as saveFile, el, input, notice, reveal, run, time } from "./ui";

let saved: Settings | undefined | null = null;
let lockedKey: string | undefined;
if (__FIREFOX__) {
    // 只控制界面及播放设置是否随 WebDAV 备份，拒绝不影响观看历史和本地导出。
    const label = document.createElement("label");
    label.className = "toggle";
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.id = "backup-settings";
    label.append(toggle, "在 WebDAV 备份中包含扩展设置（Firefox 技术和交互数据权限）");
    const hint = document.createElement("p");
    hint.className = "privacy";
    hint.textContent =
        "此权限只用于备份界面和播放设置，不发送统计信息。测试连接会发送账号和应用密码，保存时还会申请备份观看历史和 UP 主偏好的权限。";
    input("remember").closest("label")!.before(label, hint);
    const sync = async () => {
        toggle.checked = await chrome.permissions.contains(settingsPermission()).catch(() => false);
    };
    toggle.onchange = () =>
        void run(async () => {
            try {
                if (toggle.checked) {
                    if (!(await chrome.permissions.request(settingsPermission()))) {
                        notice("未授权传输扩展设置，仍可备份观看历史和 UP 主偏好。");
                    }
                } else {
                    await chrome.permissions.remove(settingsPermission());
                }
            } finally {
                await sync();
            }
        }, "");
    chrome.permissions.onAdded.addListener(sync);
    chrome.permissions.onRemoved.addListener(sync);
    void sync();
}
function needsWriteConfirm(s: Settings | undefined | null) {
    return !!s && !s.lastSuccess && s.readOnly === undefined;
}
function hideDelete(s: Settings | undefined | null) {
    return !!s?.readOnly || needsWriteConfirm(s);
}
async function refresh() {
    const { settings: s, pending: job } = await readEntries("settings", "pending");
    const pending = s && job;
    const locked = s && !(await hasPassword(s));
    if (__FIREFOX__) {
        lockedKey = locked ? s.secretKey : undefined;
    }
    const configChanged = saved === null || s?.secretKey !== saved?.secretKey;
    if (configChanged) {
        input("address").value = s?.address ?? "";
        input("user").value = s?.user ?? "";
        input("device").value = s?.device ?? "";
        input("device").readOnly = !!s;
        el("devices").replaceChildren();
        input("password").value = "";
        input("remember").checked = !!s?.remember;
        el("versions").replaceChildren();
        config.open = !s || !!locked;
    }
    if (configChanged || s?.intervalDays !== saved?.intervalDays || s?.keepCount !== saved?.keepCount) {
        const policy = s ?? defaultPolicy;
        input("interval-days").valueAsNumber = policy.intervalDays;
        input("keep-count").valueAsNumber = policy.keepCount;
    }
    saved = s;
    el("current-device").textContent = s ? "当前设备 · " + s.device : "";
    el("success").textContent = time(s?.lastSuccess);
    el("next").textContent =
        s && !s.readOnly && s.intervalDays > 0
            ? pending
                ? "优先续传"
                : s.lastSuccess
                  ? time(s.lastSuccess + s.intervalDays * day)
                  : "等待首次备份"
            : "—";
    el("badge").textContent = !s
        ? "未配置"
        : locked
          ? "等待解锁"
          : s.readOnly
            ? "只读 · 待确认写入"
            : s.error
              ? "需处理"
              : pending
                ? "待完成"
                : s.intervalDays > 0
                  ? "每隔 " + s.intervalDays + " 天自动备份"
                  : "手动备份";
    el("badge").classList.toggle("alert", !!locked || !!s?.error || !!s?.readOnly);
    el("state").textContent =
        (locked
            ? "请重新输入应用密码并保存配置。"
            : s?.readOnly
              ? "目录已有文件，为避免覆盖或清理旧备份，当前处于只读保护。如需本机继续备份到此目录，请点击下方「允许写入此目录」并确认；如为换机恢复，请先在下方「历史备份」刷新并下载导入，再断开配置改用新设备名。"
              : (s?.error ?? "")) +
        (pending
            ? " 快照 " + time(pending.meta.createdAt) + " · 已上传 " + pending.next + " / " + pending.meta.parts + " 片"
            : "");
    el("now").textContent = pending ? "继续备份" : "立即备份";
    el("refresh").hidden = !s || !!locked;
    el("now").hidden = el("refresh").hidden || !!s?.readOnly;
    el("enable-write").hidden = el("refresh").hidden || !s?.readOnly;
    el("forget").hidden = !s;
    for (const button of el("versions").querySelectorAll<HTMLButtonElement>(".delete")) {
        button.hidden = hideDelete(s);
    }
    if (locked) {
        el("versions").replaceChildren();
        config.open = true;
    }
}
async function releaseOrigin(address: string, nextAddress?: string) {
    const origin = removableOrigin(address, nextAddress);
    if (!origin) {
        return;
    }
    const permission = { origins: [origin] };
    try {
        if ((await chrome.permissions.remove(permission)) || !(await chrome.permissions.contains(permission))) {
            return;
        }
    } catch {
        // 权限清理失败不应掩盖连接错误或已提交的配置变更。
    }
    el("permission-warning").hidden = false;
}

async function withConnection(form: SaveForm, work: (dav: Dav, address: string, pass: string) => Promise<void>) {
    const url = endpoint(form.address);
    const same = saved && saved.address === url.href && saved.user === form.user;
    // Firefox 必须在读取保存的密码之前申请权限。授权期间其他页面可能更新 saved。
    if (__FIREFOX__) {
        const initial = saved;
        check(form.user && !form.user.includes(":") && (form.password || same), "请填写账号和应用密码");
        check(form.password || initial?.secretKey !== lockedKey, "请重新输入应用密码解锁");
        const { existing, added } = await requestServer(originFor(url), work !== testConnection);
        try {
            const pass = form.password || (same ? await password(initial!) : "");
            const dav = new Dav(url.href, form.user, pass, form.device, 120000);
            await dav.list("", 0);
            await work(dav, url.href, pass);
        } finally {
            if (!existing || added.length) {
                // 授权可能已被另一个标签页保存的配置采用。
                const current = await read("settings");
                if (!existing) {
                    await releaseOrigin(url.href, current?.address);
                }
                if (!current && !(await releaseServerData(added))) {
                    warnDataPermission();
                }
            }
        }
        return;
    }
    const pass = form.password || (same ? await password(saved!) : "");
    const dav = new Dav(url.href, form.user, pass, form.device, 120000);
    const permission = { origins: [originFor(url)] };
    const granted = await chrome.permissions.contains(permission);
    check(granted || (await chrome.permissions.request(permission)), "未获得服务器访问权限");
    try {
        await dav.list("", 0);
        await work(dav, url.href, pass);
    } finally {
        if (!granted) {
            // 测试或保存期间别的页面也可能已采用这个域名。
            await releaseOrigin(url.href, (await read("settings"))?.address);
        }
    }
}
function warnDataPermission() {
    const warning = el("permission-warning");
    warning.textContent = "未能完全撤销 WebDAV 授权，请在 Firefox 附加组件管理器中检查站点和数据权限。";
    warning.hidden = false;
}
async function backup(automatic = false) {
    check(saved, "请先保存配置");
    try {
        const result = await chrome.runtime.sendMessage({ type: "WEBDAV_BACKUP", configuration: saved.secretKey, automatic });
        check(result.ok, result.message);
        notice(result.message || "配置已保存，请查看备份状态");
        el("versions").replaceChildren();
    } finally {
        await refresh();
    }
}
async function testConnection(dav: Dav) {
    if (!saved) {
        const devices = el("devices");
        devices.replaceChildren();
        try {
            for (const [name, folder] of await dav.list(base)) {
                if (folder && validDevice(name)) {
                    devices.append(new Option(name, name));
                }
            }
        } catch (e) {
            if (!(e instanceof DavError && e.status === 404)) {
                throw e;
            }
        }
        notice(
            devices.childElementCount
                ? "连接成功，请在「备份设备」选择已有设备或输入新设备名，然后点击「保存配置」。"
                : "连接成功，请输入新设备名，然后点击「保存配置」。"
        );
        return;
    }
    notice("连接成功，目录可读取。");
}
click("test", () => withConnection(readSaveForm(), testConnection), "正在测试连接…");
function readSaveForm(): SaveForm {
    return {
        address: input("address").value.trim(),
        user: input("user").value.trim(),
        device: input("device").value.trim(),
        password: input("password").value,
        remember: input("remember").checked,
        intervalDays: input("interval-days").valueAsNumber,
        keepCount: input("keep-count").valueAsNumber,
    };
}

async function currentSettings(initial: Settings | undefined | null) {
    const old = await read("settings");
    check(
        old?.secretKey === initial?.secretKey &&
            old?.intervalDays === initial?.intervalDays &&
            old?.readOnly === initial?.readOnly,
        "配置已改变，请刷新"
    );
    return old;
}

async function disableAutomatic(initial: Settings | undefined | null, intervalDays: number, keepCount: number) {
    // 单独停用无需访问服务器，也不需要解锁会话密码。
    await exclusive(async () => {
        const old = await currentSettings(initial);
        check(old, "配置已改变，请刷新");
        await save({ settings: { ...old, intervalDays, keepCount } });
        await schedule(false);
    });
    await refresh();
    notice("已关闭自动备份");
}

async function commitSettings(initial: Settings | undefined | null, form: SaveForm, dav: Dav, address: string, pass: string) {
    const binding = initial?.address !== address || initial.user !== form.user || initial.device !== form.device;
    const readOnly = binding ? (await deviceFiles(dav)).size > 0 || undefined : initial.readOnly;
    await exclusive(async () => {
        const old = await currentSettings(initial);
        const pending = await read("pending");
        const secretKey = crypto.randomUUID();
        const planned = planSettingsSave(
            old,
            {
                address,
                user: form.user,
                device: form.device,
                remember: form.remember,
                intervalDays: form.intervalDays,
                keepCount: form.keepCount,
                secretKey,
            },
            pending
        );
        check(!planned.needsConfirm || confirm("更换目录或账号将放弃未完成的备份，确认继续？"), "已取消");
        planned.changes.settings.readOnly = readOnly;
        await saveConfiguration(planned.changes, pass);
        if (old) {
            await chrome.storage.session.remove(old.secretKey);
        }
        await schedule(!readOnly && form.intervalDays > 0);
        if (old) {
            await releaseOrigin(old.address, address);
        }
    });
}

async function saveConfig() {
    // 验证连接期间其他页面可能刷新 saved，提交时仍须以点击保存时的配置为准。
    const initial = saved;
    const form = readSaveForm();
    validatePolicy(form.intervalDays, form.keepCount);
    if (isDisableOnly(form, initial)) {
        await disableAutomatic(initial, form.intervalDays, form.keepCount);
        return;
    }
    check(validDevice(form.device), "请填写 1 至 32 个字符的设备名，只能使用文字、数字、下划线和短横线");
    await withConnection(form, (dav, address, pass) => commitSettings(initial, form, dav, address, pass));
    await refresh();
    config.open = false;
    if (saved?.readOnly) {
        notice(
            "配置已保存，但所选目录已有文件，当前处于只读保护状态。如需本机写入并开启备份，请点击上方「允许写入此目录」并确认；若仅需恢复旧备份，请在下方「历史备份」刷新下载。"
        );
    } else if (form.intervalDays > 0) {
        await backup(true);
    } else {
        notice("配置已保存，可点击上方「立即备份」手动备份。");
    }
    reveal(el("overview"));
}

click("save", saveConfig, "正在连接…");
click("enable-write", async () => {
    const initial = saved;
    check(initial?.readOnly, "配置已改变，请刷新");
    const retention = initial.keepCount
        ? "仅保留 " + initial.keepCount + " 份备份，超出数量的旧备份会被删除。"
        : "目前不自动清理，今后开启清理时旧备份也会计入保留数量。";
    const timing = initial.intervalDays ? "确认后将立即检查自动备份。" : "";
    if (!confirm("确认允许本机向「" + initial.device + "」写入？" + retention + timing)) {
        notice("已取消");
        return;
    }
    await exclusive(async () => {
        const old = await currentSettings(initial);
        check(old?.readOnly, "配置已改变，请刷新");
        await save({ settings: { ...old, readOnly: false } });
        await schedule(old.intervalDays > 0);
    });
    await refresh();
    if (initial.intervalDays > 0) {
        await backup(true);
    } else {
        notice("已允许写入，可点击上方「立即备份」手动备份。");
    }
});
click("forget", async () => {
    if (!confirm("清除本机配置、密码和未完成的备份？远端文件将保留。")) {
        notice("已取消");
        return;
    }
    await exclusive(async () => {
        const s = await read("settings");
        check(s && s.secretKey === saved?.secretKey, "配置已改变，请刷新");
        await save({ settings: undefined, pending: undefined, snapshot: undefined });
        await chrome.storage.session.remove(s.secretKey);
        await schedule(false);
        await releaseOrigin(s.address);
        if (__FIREFOX__ && !(await releaseServerData())) {
            warnDataPermission();
        }
    });
    await refresh();
    notice("已断开");
});
click("now", () => backup(), "正在备份，可关闭本页");

async function connectForeground(settings: Settings) {
    const configuration = settings.secretKey;
    return connect(settings, true).catch(async (error) => {
        if (error instanceof Error && error.message === unlockError) {
            await markUnlockError(configuration).catch(() => undefined);
            await refresh().catch(() => undefined);
            if (configuration === saved?.secretKey) {
                config.open = true;
            }
        }
        throw error;
    });
}

async function lockUnconfirmedDirectory(configuration: string, items: Manifest[]) {
    if (!items.length || !needsWriteConfirm(saved)) {
        return false;
    }
    let switched = false;
    try {
        await exclusive(async () => {
            const { settings: current, pending } = await readEntries("settings", "pending");
            if (
                current?.secretKey === configuration &&
                needsWriteConfirm(current) &&
                items.some((meta) => meta.id !== pending?.meta.id)
            ) {
                await save({ settings: { ...current, readOnly: true, error: undefined } });
                await schedule(false);
                switched = true;
            }
        });
    } catch {
        // 若已有备份任务持有锁，由该任务自行核对目录状态。
    }
    if (switched) {
        await refresh();
    }
    return switched;
}

function versionRow(dav: Dav, m: Manifest, configuration: string) {
    const row = document.createElement("article");
    const label = document.createElement("p");
    const downloadButton = document.createElement("button");
    const deleteButton = document.createElement("button");
    row.append(label, downloadButton, deleteButton);
    const settings = m.records === 0 ? "（含扩展设置）" : "";
    label.textContent = time(m.createdAt) + " · " + m.records + " 条记录" + settings + " · " + Math.ceil(m.bytes / 1024) + " KiB";
    downloadButton.textContent = "下载";
    downloadButton.onclick = () =>
        void run(async () => {
            const file = await download(dav, m);
            saveFile(file, m.id);
            notice("已校验并开始下载，请在迁移工具中预检后导入");
        }, "正在下载并校验…");
    deleteButton.textContent = "删除";
    deleteButton.className = "delete";
    deleteButton.hidden = hideDelete(saved);
    let partialDelete = false;
    deleteButton.onclick = () => {
        if (
            !confirm(
                "确认从服务器永久删除 " +
                    time(m.createdAt) +
                    " 的备份（" +
                    m.records +
                    " 条记录" +
                    settings +
                    "）？此操作不可撤销。"
            )
        ) {
            notice("已取消");
            return;
        }
        void run(async () => {
            try {
                await exclusive(async () => {
                    const { settings: current, pending } = await readEntries("settings", "pending");
                    check(current?.secretKey === configuration, "配置已改变，请刷新");
                    check(!current.readOnly, "当前设备目录只读，请先允许写入");
                    check(pending?.meta.id !== m.id, "该备份正在上传中，请稍后重试");
                    if (needsWriteConfirm(current)) {
                        await save({ settings: { ...current, readOnly: true, error: undefined } });
                        await schedule(false);
                        await refresh();
                        check(false, "目录已有其他设备的备份，已切换为只读，请先允许写入");
                    }
                    const active = await connectForeground(current);
                    await deleteVersion(active, m, () => {
                        partialDelete = true;
                    });
                });
            } catch (e) {
                if (partialDelete) {
                    downloadButton.disabled = true;
                    deleteButton.textContent = "重试删除";
                    if (e instanceof DavError || (e instanceof Error && e.constructor === Error)) {
                        throw new Error(e.message + "；已删除部分文件，请直接点击「重试删除」完成清理", { cause: e });
                    }
                }
                throw e;
            }
            row.remove();
            notice("已删除备份：" + time(m.createdAt));
        }, "正在删除备份…");
    };
    return row;
}

click(
    "refresh",
    async () => {
        check(saved);
        const configuration = saved.secretKey;
        const dav = await connectForeground(saved);
        const pending = await read("pending");
        const next = await versionPages(dav, pending?.meta.id);
        const list = el("versions");
        const button = document.createElement("button");
        button.textContent = "加载更多";
        button.onclick = () => void run(loadMore, "正在读取历史备份…");
        async function loadMore() {
            const { items, more } = await next();
            check(configuration === saved?.secretKey && saved.error !== unlockError, "配置已改变，请刷新");
            const switched = await lockUnconfirmedDirectory(configuration, items);
            check(configuration === saved?.secretKey && saved.error !== unlockError, "配置已改变，请刷新");
            button.remove();
            list.append(...items.map((meta) => versionRow(dav, meta, configuration)));
            const count = list.childElementCount;
            if (more) {
                list.append(button);
            }
            notice(
                switched
                    ? "已读取 " +
                          count +
                          " 份完整备份，目录已有其他设备的备份，已切换为只读；如需写入或删除请点击上方「允许写入此目录」并确认"
                    : count || more
                      ? "已读取 " + count + " 份完整备份"
                      : "目录内暂无完整备份"
            );
        }
        list.replaceChildren();
        await loadMore();
    },
    "正在读取历史备份…"
);
void run(async () => {
    await refresh();
    notice("");
}, "");
watchState(() => void refresh());
