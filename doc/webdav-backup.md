# 自动备份与 WebDAV 设计

WebDAV 备份采用**按设备独立全量上传**模型：每次备份将本机数据完整上传到对应设备目录并保留多版本；后台不会自动下载、合并或覆盖本机数据。恢复时由用户手动下载完整 `.json.gz`（或全部分卷）在迁移页预检后合并导入。

## 1. 配置、权限回收与凭据加密

### 1.1 配置约束与只读保护

| 配置项 | 默认值 | 规则 |
| --- | --- | --- |
| 自动备份间隔（天） | `0` | 非负整数；`0` 关闭自动备份与自动续传，正整数按 `24h × N` 计算 |
| 保留备份数量（个） | `7` | 非负整数；`0` 关闭自动清理，正整数对手动与自动备份共同计数 |
| 在本机记住应用密码 | `false` | 默认仅存于 `chrome.storage.session`；勾选后加密持久化于 IndexedDB |

- **设备名锁定**：长度 1～32 字符（支持中文、字母、数字、`_`、`-`），保存后锁定，更换设备须先断开清除本机配置。
- **已有目录只读保护**：首次绑定已有文件的设备目录，或绑定空目录后在首次上传/续传前发现远端出现其他文件时，自动进入只读模式（仅允许浏览与下载，停用闹钟并拒绝写入与删除），需用户显式点击「允许写入此目录」并确认后才可写入和参与轮换。
- **单域名动态权限与回收**：测试连接或保存配置时仅申请所填 HTTPS 主机名（`https://<hostname>/*`）；测试结束、保存失败或取消更换时尝试撤销新增且未使用的域名权限，断开或换服时尝试撤销旧域名权限（跳过与历史页共享的 `api.bilibili.com` / `*.hdslb.com`）。

### 1.2 应用密码加密

- 默认仅保存在 `chrome.storage.session`，会话结束自动失效。
- 勾选「在本机记住应用密码」并保存时，[credential.ts](../src/backup/credential.ts) 使用 Web Crypto API 生成新的**不可导出** AES-256-GCM 密钥与 96 位随机 IV，并以 `["bilirefill-webdav", 1, secretKey, address, user, device]` 作为附加认证数据（AAD）。
- [state.ts](../src/backup/state.ts) 在同一事务中写入 `settings` 与 `credential`（含版本号、密钥对象、IV、密文）。凭据缺失、篡改或配置不匹配时停止连接并等待重新输入。取消勾选并保存或断开配置时同时删除密钥与密文。密钥与密文同处于浏览器配置内，不提供 OS 级密钥隔离，且均不写入备份文件。

## 2. 自动调度与并发互斥

- **触发时机**：[background/main.ts](../src/background/main.ts) 在 `onStartup`、`onInstalled`、`chrome.alarms`（每小时）触发检查，Service Worker 冷启动时按 1 小时节流窗口做一次补充检查。
- **到期判定**：[runner.ts](../src/backup/runner.ts) 优先处理未完成断点；无断点时，仅当首次备份或距上次成功时间**严格超过**设定间隔才创建新快照。当历史、UP 主偏好均为空且设置均为默认值时跳过上传，不更新成功时间。
- **Web Lock 互斥**：备份、续传、配置修改与手动删除共用内核级 Web Lock（`navigator.locks`，锁名 `bilirefill-publish`，`ifAvailable: true`）。自动检查先在锁外只读判断闹钟状态、断点与到期情况，无需操作时不占锁；后台异常退出或浏览器关闭时内核自动释放锁，无假锁残留。
- **超时与保活**：后台 WebDAV 请求超时 20 秒，前台测试连接、列表刷新、下载与手动删除超时 120 秒；后台上传期间每 20 秒调用 `chrome.runtime.getPlatformInfo()` 保活，结束时清除定时器。多个管理页同时保存时，校验配置标识与间隔防止过期提交覆盖较新配置。

## 3. v1 快照格式与远端目录结构

### 3.1 快照结构与上限

[snapshot.ts](../src/backup/snapshot.ts) 为手动导出和 WebDAV 提供统一快照：分别在只读事务内按主键每批 500 条读取 `bilirefill-history` 与 `bilirefill-creators`，合并 7 项白名单扩展设置（[extension-settings.ts](../src/shared/extension-settings.ts)）：

```json
{
    "format": "bilirefill",
    "version": 1,
    "exportedAt": 1798281000000,
    "settings": {
        "rememberCreator": true,
        "defaultPlaybackRate": 1.25,
        "rememberAISubtitle": false,
        "bilirefill:showProgress": true,
        "bilirefill:badgeTheme": "classic",
        "bilirefill:colorScheme": "system",
        "bilirefill:historyPanelPosition": null
    },
    "history": { "records": [] },
    "up": { "records": [] }
}
```

- 备份不含浏览器权限、缓存、跨页通知、WebDAV 配置和凭据；gzip 仅做压缩不加密。
- 远端清单须声明 `countScope: "visible"`，`records` 只统计有效历史与 UP 主偏好（不含删除标记）。
- 安全上限：两类记录（含删除标记）合计最多 **300,000 条**，UTF-8 JSON 最大 **96 MiB**，gzip 最大 **32 MiB**。遇到损坏记录或超限时中止 WebDAV 备份并保留旧版本。

### 3.2 目录布局与分片

[storage.ts](../src/backup/storage.ts) 将正式版写入 `<base>/BiliRefill/<设备名>/`（开发版为 `BiliRefill-DEV/<设备名>/`）。上传前用 `PROPFIND Depth: 0` 检查目录，仅收到 `404` 时执行 `MKCOL`，不枚举用户父目录。

```text
BiliRefill/家用电脑/
  2026-12-25T103000000Z_<id1>.json.gz
  2026-12-25T103000000Z_<id1>.manifest.json
  2026-12-26T103000000Z_<id2>.json.gz.001
  2026-12-26T103000000Z_<id2>.json.gz.002
  2026-12-26T103000000Z_<id2>.manifest.json
```

- gzip ≤ 1 MiB 上传单文件（清单 `version: 1`）；超过 1 MiB 按 1 MiB 切片为 `.001`～`.032`（清单 `version: 2`），清单记录 `version`、`id`、`createdAt`、`records`、`bytes`、`parts` 与整包 `sha256`。

## 4. 断点续传与分级校验

`bilirefill-webdav` 的 `state` 对象仓库保存四个固定键：`settings`、`credential`、`pending`（清单、格式标识与下一片序号）、`snapshot`（冻结的完整 gzip Blob）。`pending.payload` 为 `bilirefill:1:bilirefill-history`，不匹配时丢弃旧断点重新采集。

| 中断时机 | 下次续传行为 |
| --- | --- |
| 采集或压缩阶段 | 尚未写入远端，直接重新采集 |
| 断点提交后、上传分片中 | 沿用冻结快照与原 ID；按路径核对已传片及应答不确定的当前片，内容一致则跳过，缺失或截断则原位补传 |
| 分片齐全、清单待提交或待核对 | 写入并回读清单，执行分级校验 |
| 清单已到达但本机未登记 | 逐片比对本机快照，补传缺失或损坏分片后重新完成校验与登记 |
| 清理旧版本阶段 | 本次成功时间已登记，下次成功备份时重新计算并清理 |

**分级回读校验**：

1. **常规多版本（`keepCount === 0` 或 `>= 2`）**：回读清单原文后，通过单次目录 `PROPFIND` 核对清单与各分片的存在性及字节大小；目录项数或响应超限时降级为按路径 `PROPFIND Depth: 0` 定向核对；若服务端未返回可信 `getcontentlength`，回读对应分片与本机快照比对 SHA-256。
2. **仅保留 1 份（`keepCount === 1`）**：因轮换将删除唯一旧版，登记前强制执行整包 SHA-256 回读校验，防止等长损坏覆盖旧备份。
3. 校验通过后在同一事务写入 `lastSuccess` 并清除 `pending` 和 `snapshot`；失败则保留断点且不清理旧版本。

## 5. 版本轮换、下载、删除与导入

- **先验后删**：仅当本次已校验版本按快照时间与随机 ID 降序排在首位、且目录下本次正文齐全时才执行轮换，避免并发发布者互删。清单按最多 4 并发分批读取，对超额版本**先删正文分片、最后删清单**。
- **下载与手动删除**：列表每批最多读 20 份清单，下载时拼接分片并校验总字节数和完整 SHA-256。允许写入的目录支持二次确认手动删除（持有 Web Lock，禁止删除当前断点版本，先正文后清单，`404` 视为已删）；中途失败时禁用该行下载并切换为「重试删除」。
- **恢复与导入规则**（[transfer/store.ts](../src/transfer/store.ts)）：
  - **观看历史**：合并新增和较新的有效记录；本机已删除的分 P 不被覆盖，也不计入冲突与待处理报告。
  - **UP 主偏好**：按 `mid` 保留较新记录，并按导入后生效的默认倍速清理冗余条目。
  - **扩展设置**：仅写入有效白名单字段，未知或非法字段跳过；若预检后本机设置变更，要求重新预检。WebDAV 配置不随备份导入。

## 6. 开发测试

使用独立 Chromium 临时配置与内存 WebDAV 回归，无需真实账号：

```powershell
npm run check
node --test --test-name-pattern="WebDAV|工具页|窄屏下预检" tests/browser/history.test.mjs
```

如需运行 30 万条记录及第 300,001 条超限压测，在 PowerShell 中临时设置 `BILIREFILL_STRESS=1`：

```powershell
$env:BILIREFILL_STRESS = "1"
try {
    node --test --test-name-pattern="WebDAV 大库" tests/browser/history.test.mjs
} finally {
    Remove-Item Env:BILIREFILL_STRESS
}
```
