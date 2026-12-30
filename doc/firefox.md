# 哔哩续杯 · Firefox 桌面版上架指南

## 提交文件

在项目根目录执行 `npm ci` 和 `npm run check`。首次运行渲染测试前用 `npx playwright-core install firefox` 安装测试浏览器。执行 `npm run test:firefox` 会先运行 `npm run package:firefox`，再用 Firefox 检查发行版样式渲染出的水位。上传前可运行 `npx web-ext lint --source-dir dist/release/firefox`。

| AMO 项目 | 文件或选择 |
| --- | --- |
| 发行渠道和平台 | 在 addons.mozilla.org 上公开发布，Firefox 桌面版 |
| 安装包 | `dist/release/BiliRefill-<版本号>-firefox.zip` |
| 是否使用构建工具 | 是，TypeScript、esbuild 和 fflate |
| 审核源码 | `dist/release/BiliRefill-<版本号>-firefox-source.zip`，根目录含英文 BUILD.md |
| 许可 | GPL-3.0-only |
| 图标 | `extension/icons/icon-128.png` |
| 简体中文隐私政策 | 复制 [PRIVACY.md](../PRIVACY.md) 中的中文版本。更新公开仓库后检查政策链接是否可访问。 |
| 项目主页与反馈 | [GitHub](https://github.com/DreamNya/BiliRefill) · [Issues](https://github.com/DreamNya/BiliRefill/issues) |

首发前确认 Gecko ID `bilirefill@dreamnya.github.io` 可用。签名后保持该 ID 不变。后续用 `npm run bump` 同步两个浏览器清单和 npm 版本。Firefox 包独立于 Chromium 的开发公钥、商店分配的 ID 和 CRX 签名。

## 商店简介

在本机记录 Bilibili 普通视频的分 P 进度和 UP 主偏好。封面显示上次看到哪里，播放页一键续播。支持历史检索、JSON 迁移和可选的 WebDAV 备份。

## 商店详情

打开 B 站普通视频，哔哩续杯会分 P 记住观看进度。在首页、搜索页等支持的页面，封面角标能区分已访问和已观看的视频。回到播放页可从上次的位置继续播放。

你可以按标题、BV 号、日期、时长和观看状态查找本地记录，按 UP 主记住倍速和 AI 中文字幕偏好，也可以自选角标样式和日夜主题。观看历史、偏好和设置可导出为本地 JSON 文件。

默认只在本机保存记录，不在 Firefox 隐私窗口运行。进度和续播提示显示在 B 站页面上，页面脚本可能读取显示内容。开发者不接收观看记录，不投放广告，不收集使用统计。

两项联网功能均由你主动开启。

- 资料和封面加载会将可见视频的 BV 号发给 B 站，并向其图片服务器请求封面。
- WebDAV 备份会向你指定的 HTTPS 服务器发送账号和应用密码进行认证。手动或定时备份会上传观看历史、删除标记和 UP 主偏好。允许「技术和交互数据」后还会包含界面和播放设置。服务器运营方可读取备份内容，请使用可信服务和专用应用密码。

可随时通过扩展页面停用联网功能，或在 Firefox 附加组件管理器中撤销相关权限。关闭功能不会删除已有的远端备份。

## Notes for reviewers

The interface is in Simplified Chinese. The primary feature is managing and resuming Bilibili viewing history. No BiliRefill or Bilibili account is needed to test local history and playback on public videos. Open a regular video available without signing in at https://www.bilibili.com/video/ followed by its BV ID, play for a few seconds, pause, leave and revisit. Use 续播 to resume. Open 观看历史 from the toolbar popup to see the entry. The extension does not operate in private windows.

The MAIN script reads the current player manifest and optionally the creator identity. It sends a small JSON string to the isolated content script. All executable code is bundled. The history database is local to the extension. Optional metadata and thumbnail loading sends visible BV IDs to api.bilibili.com and fetches images from hdslb.com. Enable it with 允许联网加载资料和封面 and disable it with 关闭联网加载. Cached data remains available offline. Use 缓存管理 → 清除缓存 to remove it without deleting viewing history.

For WebDAV, use a dedicated, empty HTTPS WebDAV directory with write access. Under 备份、迁移与恢复 open WebDAV, enter the directory, username, app password and a new device name. Click 测试连接 to test authentication and 保存配置 to save. Set the interval to zero for manual backups or a positive number of days to enable scheduled backups. Click 立即备份 to upload, then refresh 历史备份 and download the archive. Select the downloaded file on the transfer page to preview it before import. Use a disposable folder for testing retention and deletion.

The optional HTTPS wildcard allows users to choose their own server. The extension requests only the chosen host at runtime. WebDAV sends credentials to that server and uploads history, video titles, progress and creator preferences. The technical and interaction permission only controls the inclusion of seven interface and playback settings. There is no analytics endpoint. The developer does not operate a WebDAV service. Build instructions are at the root of the source ZIP.

## AMO 私有审核备注中的测试账号

公开普通视频的本地记录、续播和历史管理无需登录 B 站，扩展也没有自己的账号系统。可选的 WebDAV 备份需要服务器认证。按 [Mozilla 审核政策](https://extensionworkshop.com/documentation/publish/add-on-policies/)，提交时在 AMO 私有审核备注中附上以上英文说明和专用 WebDAV 测试目录的 HTTPS 地址、临时用户名及应用密码。

将测试账号的权限限制在独立空目录内，允许列出、读取、写入和删除测试备份。提交前确认该账号可用，审核结束后撤销。不要提供个人账号、生产目录或真实备份。凭据只填入 AMO 私有审核备注，勿写入仓库、源码包或公开说明。

## 发布前复测

1. 使用独立 Firefox 配置临时载入发行包，确认未授权时仍能本地记录、搜索、导出和导入。
2. 验证播放、暂停、换 P、搜索页角标和重访续播，切换两款水杯主题检查悬浮位置。对照站内角标、历史页和续播面板的水位，检查低进度接近空杯、100% 接近满杯，晴空苏打在 40% 到 41% 之间换波形时没有水位跳变。弹窗预览固定展示 60% 进度。
3. 在历史页依次拒绝、允许和撤销联网权限。关闭联网后确认出现缓存提示，刷新后仍能看到有效缓存，新条目不会自动加载资料。在「缓存管理」中清除缓存后确认观看历史仍保留。
4. 在测试用 WebDAV 目录验证测试连接、保存、手动上传、自动备份、下载和预检。首次仅测试连接后核对临时站点和认证授权已清理。分别开关设置授权，检查解压后的 settings 字段。撤销认证授权后确认后续上传停止。断开时确认仅回收 WebDAV 独占的数据权限。
5. 从附加组件管理器打开选项，确认在独立标签页显示迁移工具。检查缓存管理中的资料和封面进度条，普通模式应分别为蓝色和粉色，强制颜色模式均应使用系统高亮色。
6. 用上文的临时 WebDAV 账号验证测试目录权限，确认 AMO 私有审核备注中已包含测试步骤和访问方式。

参考 [Mozilla 数据授权文档](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)和[审核政策](https://extensionworkshop.com/documentation/publish/add-on-policies/)。
