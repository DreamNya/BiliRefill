# 隐私政策 / Privacy Policy

**扩展名称 / Extension Name**: 哔哩续杯（BiliRefill）  
**最后更新 / Last Updated**: 2026-12-30

[中文版本](#中文版本) | [English Version](#english-version) | [项目主页 / Project homepage](https://github.com/DreamNya/BiliRefill)

---

## 中文版本

### 1. 概述

**哔哩续杯（BiliRefill）** 在 Microsoft Edge、Chrome 和桌面版 Firefox 中本地记录 Bilibili 视频观看历史与分 P 播放进度，用于显示封面进度、断点续播和检索历史。开发者不运营接收扩展数据的服务器，不出售用户数据。扩展不含广告、第三方统计或远程执行代码。

本扩展对用户数据的使用和传输遵守 Chrome 网上应用店用户数据政策，包括[有限使用（Limited Use）要求](https://developer.chrome.com/docs/webstore/program-policies/limited-use)。数据仅用于本政策所述的用户功能。

### 2. 扩展处理的数据及存储位置

1. **观看历史与播放进度**。扩展从 Bilibili 页面和播放器读取视频信息，在本机 IndexedDB 保存 BV 号、分 P 编号、CID、视频与分 P 标题、访问或观看状态、播放位置、时长、更新时间和记录版本号。
2. **UP 主播放偏好**。启用独立记忆后，扩展根据你在播放器中的操作，在 IndexedDB 保存 UP 主 UID、名称、独立倍速、可选的 AI 中文字幕偏好及更新时间。
3. **设置与页面同步**。`chrome.storage.local` 保存进度条开关、角标主题、界面主题、续播面板位置、默认倍速、两项记忆开关、历史页缓存设置及最近的跨页变更通知（可能含 BV 号、分 P 编号与进度摘要）。扩展页面还用 `localStorage` 缓存主题、缓存管理状态和联网请求间隔等信息。
4. **历史页资料与封面**。联网加载后，Cache Storage 可保存视频标题、UP 主信息、时长、分 P 数量和封面等。资料默认有效 7 天，封面默认有效 30 天。可在「缓存管理」中调整期限或清除缓存。关闭联网不会自动清除缓存。
5. **WebDAV 配置与凭据**。保存配置后，本机 IndexedDB 保存 HTTPS 目录地址、用户名、设备名、备份间隔、保留数量和任务状态，也可能暂存未上传完的备份快照。应用密码默认仅保存在 `chrome.storage.session`，浏览器会话结束后清除。勾选「在本机记住应用密码」并保存后，扩展用 **AES-256-GCM** 加密密码，将密文和不可通过 Web Crypto API 导出的密钥保存在本机 IndexedDB，以便重启后继续自动备份。

   密钥和密文位于同一浏览器配置中，无法防范已控制该配置或扩展的攻击者。请使用专用应用密码。取消勾选并保存会删除密钥与密文，改为仅在当前会话中保存密码。

### 3. 数据如何显示、导出和传输

扩展默认在本机处理记录，无需联网查询或上传备份。扩展会在 Bilibili 页面中显示进度、分 P 详情和续播提示，页面脚本可能读取这些显示内容。Bilibili 网站及播放器自身的网络活动由网站控制。

**本地导入与导出**。扩展在本机读取你选择的文件。导出的 JSON 和 WebDAV 备份包含观看历史（含删除标记）、UP 主偏好和第 2 节所列的七项界面与播放设置。Firefox 版仅在获得相应授权后将这七项设置加入 WebDAV 备份。备份不含缓存、跨页通知、WebDAV 配置、凭据或浏览器 Cookie。**两种备份均未加密**，请妥善保管。

**Firefox 数据传输授权**。本扩展不在 Firefox 隐私窗口中运行。历史页将联网开关保存在本机，开启时申请浏览活动权限以发送 BV 号。WebDAV 测试连接申请身份验证信息权限，保存时还会申请浏览活动、网站内容和网站活动权限，以备份视频标识、标题、进度和 UP 主偏好。两项功能共用浏览活动权限，开启一项不会自动开启另一项。可在 Firefox 的附加组件管理器中撤销权限，后续需要该权限的请求将停止。撤销不会删除已上传的副本。

Firefox 的「技术和交互数据」授权只用于在 WebDAV 备份中包含界面和播放设置。可在 Firefox 授权界面或 WebDAV 配置页更改。拒绝或撤销后，新的远程备份不含这七项设置，仍可备份观看历史和 UP 主偏好。本地 JSON 导出不受影响。本扩展不发送使用统计、崩溃报告或设备分析数据。

以下两项联网功能默认关闭。请求通过 HTTPS 发送，不携带浏览器 Cookie 或来源网址，不跟随重定向。接收请求的服务器可以看到你的 IP 地址等连接信息。

1. **WebDAV 备份与恢复**
   - 点击「测试连接」或「保存配置」时，如需授权，扩展只申请所填服务器主机名的访问权限（`https://<hostname>/*`）。测试连接也会向该服务器发送用户名和应用密码用于 HTTP Basic 身份验证。设备名用于远端目录路径。
   - 手动备份或启用自动备份后，扩展将 gzip 压缩的 JSON 及备份清单直接上传到你指定的服务器。为可写目录开启自动备份时会立即检查是否到期。恢复时由你下载备份并在本机导入。
   - 开发者不经手备份。**服务器运营方可以读取备份内容**，其存储与处理方式受所选服务商的隐私政策约束。
2. **历史页资料与封面加载**
   - 点击「允许联网加载资料和封面」可授予相关权限。有权限时，历史页按需把可见条目的 BV 号发送到 `api.bilibili.com` 查询公开资料，并向 `*.hdslb.com` 请求相应封面图片。请求不包含本地播放位置、观看时间或 UP 主偏好。

### 4. 权限说明

- `storage`：保存设置、跨页变更通知、自动备份检查时间和会话级 WebDAV 凭据。
- `unlimitedStorage`：在本地 IndexedDB 中保存大量视频观看进度与备份快照，防止超出默认配额。
- `alarms`：仅在启用 WebDAV 自动备份后按计划定期触发后台备份检查。
- `content_scripts`（仅限 Bilibili 特定页面）：在本地读取当前播放视频的进度与分 P 信息，并在视频卡片与播放页展示进度角标及续播提示。
- `optional_host_permissions`（安装时不请求）：
  - `https://*/*`：仅用于在用户主动配置 WebDAV 时，按所填单个 HTTPS 域名动态申请权限。
  - `https://api.bilibili.com/*`、`https://*.hdslb.com/*`：仅用于在用户主动开启历史页封面与视频资料加载时动态申请权限。

### 5. 你的控制权与数据删除

- **查看与删除观看记录**。你可以在历史页检索记录、逐个删除分 P，也可在播放页双击删除按钮删除当前分 P 的记录。扩展没有一键清空全部历史的功能。为防止旧进度被重新写入，本机保留含 BV 号、分 P 编号、删除时间和版本号的删除标记。导出和 WebDAV 备份也可能包含这些标记。卸载扩展可清除本机扩展数据。
- **已有备份**。删除本地记录、断开 WebDAV 或卸载扩展都不会清除已导出的文件或远端旧备份。请自行删除不再需要的副本。首次绑定已有文件的设备目录时默认只读。允许写入后，自动清理也会计入旧备份。保留数量设为 0 可关闭自动清理。
- **断开 WebDAV**。点击“断开并清除凭据”会清除本机的 WebDAV 配置、应用密码和未完成快照。测试连接、保存失败或取消更换后，扩展会尝试撤销本次新增且未被当前配置使用的域名权限。断开或更换域名时会尝试撤销旧域名权限。WebDAV 不撤销与历史页共享的 Bilibili 资料和封面域名权限。
- **Firefox 的 WebDAV 授权清理**。测试连接或保存失败后，如果没有已保存的配置，扩展还会尝试撤销本次新增的 WebDAV 专用数据权限。断开时会尝试撤销身份验证信息、网站内容和网站活动权限。与历史页共享的浏览活动权限和单独控制的设置备份授权会保留，可在附加组件管理器中撤销。
- **管理站点权限**。在历史页关闭联网加载会请求撤销资料和封面域名权限。若操作中断或撤销失败，可在浏览器扩展管理页检查并手动移除授权。

### 6. 政策更新与联系方式

数据处理方式变更时，我们会更新本政策及日期。仓库公开后，可在 [GitHub Issues](https://github.com/DreamNya/BiliRefill/issues) 提出一般隐私问题。**Issue 内容公开可见**，请勿提交观看记录、备份文件、服务器地址、账号、密码或含有这些信息的截图。

---

## English Version

### 1. Overview

**BiliRefill (哔哩续杯)** records Bilibili viewing history and playback progress for each video part locally in Microsoft Edge, Chrome and Firefox for desktop. It uses these records to show progress, resume playback and search history. The developer runs no server that receives extension data and does not sell user data. The extension contains no ads, third-party analytics or remotely hosted executable code.

BiliRefill uses and transfers user data only for the features described here and complies with the Chrome Web Store User Data Policy, including its [Limited Use requirements](https://developer.chrome.com/docs/webstore/program-policies/limited-use).

### 2. Data Handled and Local Storage

1. **Watch history and progress.** The extension reads video information from Bilibili pages and the player. Local IndexedDB records include BV IDs, part numbers, CIDs, video and part titles, visit or viewing status, playback positions, durations, update times and revisions.
2. **Creator preferences.** With creator memory enabled, the extension uses your player interactions to save creator IDs and names, playback speeds, optional AI Chinese subtitle preferences and update times in IndexedDB.
3. **Settings and updates across tabs.** `chrome.storage.local` stores progress bar visibility, badge and interface themes, resume panel position, default speed, the two memory toggles, history cache settings and the latest change notification. This notification may include BV IDs, part numbers and progress summaries. Extension pages also use `localStorage` for theme, cache management and request timing information.
4. **History page metadata and covers.** Online loading may cache titles, creator details, durations, part counts and cover images in Cache Storage. Metadata stays valid for 7 days and covers for 30 days by default. Use the cache manager to change these periods or clear the cache. Turning off online loading leaves existing cache entries in place.
5. **WebDAV settings and credentials.** Local IndexedDB stores the saved HTTPS folder URL, username, device name, backup interval, retention count and job status. It may also hold a pending backup snapshot. By default, the app password is kept in `chrome.storage.session` until the browser session ends. If you select “Remember app password on this device” and save, the extension encrypts the password with **AES-256-GCM** and stores the ciphertext and a non-exportable Web Crypto key in local IndexedDB. This lets automatic backups resume after browser restarts.

   The key and ciphertext reside in the same browser profile. This cannot protect against someone who controls the profile or extension. Use a dedicated app password. Clearing the checkbox and saving deletes the key and ciphertext and keeps the password only for the current session.

### 3. How Data Is Displayed, Exported and Transmitted

The extension processes records locally by default. It displays progress, part details and resume prompts on Bilibili pages, where page scripts may read the displayed information. Bilibili controls network activity by its own website and player.

**Local import and export.** The extension reads files you select locally. JSON exports and WebDAV backups include history (including deletion markers), creator preferences and the seven interface and playback settings in Section 2. On Firefox, WebDAV backups include those settings only with permission. Backups exclude caches, change notifications, WebDAV configuration, credentials and browser cookies. **Neither type of backup is encrypted.** Keep copies secure.

**Firefox data permissions.** The extension does not run in Firefox private windows. The history page stores the online switch locally. Enabling it requests browsing activity permission to send video IDs. Testing a WebDAV connection requests authentication information permission. Saving the configuration also requests browsing activity, website content and website activity permissions to back up video IDs, titles, progress and creator preferences. The two features share the browsing activity permission. Enabling one does not activate the other. Revoking a permission in Firefox Add-ons Manager blocks subsequent requests that require it. Existing remote copies remain on the server.

The Firefox technical and interaction data permission covers only the seven interface and playback settings in WebDAV backups. You can change it in Firefox or on the WebDAV configuration page. Declining or revoking it excludes these settings from new remote backups. History, creator preferences and local JSON export remain available. The extension sends no usage statistics, crash reports or device analytics.

Both network features below are off by default. Requests use HTTPS, omit browser cookies and referrer URLs, and reject redirects. The receiving servers can see connection information such as your IP address.

1. **WebDAV backup and restore**
   - “Test Connection” and “Save Configuration” request access only to the entered hostname (`https://<hostname>/*`) if needed. Even a connection test sends your username and app password to that server using HTTP Basic authentication. The remote folder path uses your device name.
   - Manual and scheduled backups upload gzip-compressed JSON and a backup manifest directly to your chosen server. Enabling scheduled backups for a writable folder immediately checks whether a backup is due. To restore, download the backup and import it locally.
   - Backups do not pass through the developer. **The server operator can read the contents.** Your provider’s privacy policy governs its storage and processing.
2. **History page metadata and covers**
   - Use the history page’s online loading button to grant access. With access granted, the page sends BV IDs for visible items to `api.bilibili.com` as needed and requests the corresponding images from `*.hdslb.com`. These requests exclude local playback positions, viewing times and creator preferences.

### 4. Permissions Explanation

- `storage`: Stores settings, change notifications across tabs, the last automatic backup check time and session-scoped WebDAV credentials.
- `unlimitedStorage`: Stores large local watch histories and backup snapshots in IndexedDB without hitting default storage limits.
- `alarms`: Schedules periodic background WebDAV backup checks only when automatic backup is enabled by the user.
- `content_scripts` (scoped to specific Bilibili pages): Reads local playback progress and renders progress indicators/resume prompts on Bilibili pages.
- `optional_host_permissions` (never requested on install):
  - `https://*/*`: Allows requesting runtime access to the single HTTPS hostname (`https://<hostname>/*`) that a user voluntarily enters for self-hosted or third-party WebDAV backup.
  - `https://api.bilibili.com/*`, `https://*.hdslb.com/*`: Requested only if the user explicitly enables cover/metadata loading on the extension's history page.

### 5. User Control & Data Deletion

- **Viewing and deleting history.** Search history and delete individual parts on the history page, or double-click the delete button on the playback page to remove the current part. There is no in-app bulk erase option. To prevent stale updates from restoring deleted progress, the extension keeps a deletion marker with the BV ID, part number, deletion time and revision. Exports and WebDAV backups may include these markers. Uninstalling the extension clears its local data.
- **Existing backups.** Deleting a local entry, disconnecting WebDAV or uninstalling the extension leaves exported files and previous remote backups intact. Remove unwanted copies separately. A newly selected device folder containing files opens in read-only mode. If you enable writing, existing backups count toward the retention limit. Set the limit to 0 to disable automatic cleanup.
- **Disconnecting WebDAV.** “Disconnect & clear credentials” removes local WebDAV settings, passwords and pending snapshots. After a connection test, failed save or canceled switch, the extension tries to revoke newly granted host access unused by the saved configuration. It also tries to revoke access to the previous host when you disconnect or switch hosts. WebDAV skips Bilibili metadata and image hosts shared with the history page.
- **WebDAV data permissions in Firefox.** After a connection test or an unsuccessful save, if no configuration is stored, the extension also tries to revoke newly granted WebDAV-only data permissions. Disconnecting attempts to revoke authentication information, website content and website activity permissions. The browsing activity permission shared with the history page and the separate settings backup permission remain under your control in Add-ons Manager.
- **Managing site access.** Turning off online loading on the history page requests removal of metadata and image host permissions. If an operation is interrupted or revocation fails, review and remove permissions in your browser’s extension settings.

### 6. Policy Changes & Contact

We will update this policy and its date when our data practices change. Once the repository is public, use [GitHub Issues](https://github.com/DreamNya/BiliRefill/issues) for general privacy questions. **Issues are public.** Do not post viewing records, backup files, server addresses, account details, passwords or screenshots containing them.
