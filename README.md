<p align="center">
  <img src="./doc/images/banner.webp" width="100%" alt="哔哩续杯 BiliRefill，展示观看历史、封面进度角标和扩展弹窗">
</p>

<h1 align="center">哔哩续杯 · BiliRefill</h1>

<p align="center">
  <a href="#功能">功能</a> ·
  <a href="#安装">安装</a> ·
  <a href="#备份与迁移">备份迁移</a> ·
  <a href="#隐私与权限">隐私</a> ·
  <a href="#从源码构建">构建</a>
</p>

「哔哩续杯」是适用于 Chrome、Edge 和桌面版 Firefox 的浏览器扩展，在本地记录 Bilibili 普通视频每个分 P 的观看进度和不同 UP 主的播放偏好。看封面就知道上次看到哪里，打开视频即可一键续播。

## 功能

- **封面进度角标**：一眼区分「已访问」和「已观看」。悬停查看各分 P 的进度和观看时间。
- **播放页一键续播**：点击「续播」回到上次停下的位置。悬浮面板可拖动。
- **本地观看历史**：按标题、分 P 或 BV 号搜索，按状态、日期和时长筛选。可按视频合并查看，逐 P 清理。
- **UP 主偏好记忆**：可设置默认倍速。开启「自动记忆 UP 主」后，可按 UP 主记住倍速和 AI 中文字幕开关。
- **个性化主题**：界面支持日间、夜间或跟随系统。角标可选「经典黑」「莓莓气泡」「晴空苏打」，后两款用杯中水位显示进度。

![日间模式下的观看历史，可按标题或 BV 号搜索，按状态、日期和时长筛选，查看各分 P 的进度](./doc/images/showcase-history.webp)

![夜间模式下的扩展弹窗与观看历史，可切换进度角标主题，按 UP 主记忆倍速和 AI 中文字幕偏好](./doc/images/showcase-dark.webp)

<details>
<summary>查看 6 张原始截图（点击图片放大）</summary>

<p align="center">
  <img src="./doc/images/popup-light.webp" width="16%" alt="日间模式下的莓莓气泡主题，封面显示 60% 观看进度">
  <img src="./doc/images/history-light.webp" width="56%" alt="日间模式下的观看历史，使用莓莓气泡角标展示示例视频的观看进度">
  <img src="./doc/images/transfer-light.webp" width="24%" alt="日间模式下的备份、迁移与恢复页面">
</p>

<p align="center">
  <img src="./doc/images/popup-dark.webp" width="16%" alt="夜间模式下的晴空苏打主题，已开启按 UP 主记忆倍速和 AI 中文字幕">
  <img src="./doc/images/history-dark.webp" width="56%" alt="夜间模式下的观看历史，使用晴空苏打角标展示示例视频的观看进度">
  <img src="./doc/images/transfer-dark.webp" width="24%" alt="夜间模式下的备份、迁移与恢复页面">
</p>

</details>

## 安装

**[前往 GitHub Releases 下载发行包](https://github.com/DreamNya/BiliRefill/releases)**

支持桌面版 Chrome 125 及以上版本，Edge 建议使用最新版。下方 ZIP 解压版和 CRX 安装步骤适用于 Chrome 和 Edge。

### Firefox 桌面版

Firefox 147 及以上版本使用独立发行包。开发测试时按下方说明安装依赖，运行 `npm run package:firefox`，打开 `about:debugging#/runtime/this-firefox`，点击「临时载入附加组件」，选择 `dist/release/firefox/manifest.json`。此方式只用于测试，重启后会卸载临时扩展。日常使用请安装经 Mozilla 签名的版本。Firefox 版不在隐私窗口中运行。

首次联网加载资料或配置 WebDAV 时，Firefox 会请求相应的站点和数据传输权限。WebDAV 配置页可单独控制是否备份扩展设置。拒绝「技术和交互数据」权限时，仍可远程备份历史和 UP 主偏好，本地 JSON 导出仍包含设置。

> [!WARNING]
> **请仅从本仓库的 Releases 下载发行包。** 浏览器加载解压版时不会验证发行者签名。第三方可以复制公开的扩展公钥，让修改过的解压版显示相同的扩展 ID。请勿仅凭 ID 判断来源，也不要加载来源不明的扩展。

### 加载 ZIP 解压版

1. 下载 `BiliRefill-<版本号>.zip`，解压到准备长期保留的文件夹。若尚无发行包，或下载的是 GitHub 自动生成的 `Source code (zip)`，请先[从源码构建](#从源码构建)。
2. 在地址栏打开 `chrome://extensions/`（Chrome）或 `edge://extensions/`（Edge），开启「开发者模式」。
3. 点击「加载已解压的扩展程序」（Load unpacked），选择直接包含 `manifest.json` 的文件夹。
4. 刷新已打开的 B 站页面，播放一段视频。点击浏览器工具栏中的哔哩续杯图标，打开「观看历史」即可查看记录。

找不到加载按钮时，可参考 [Chrome 图解](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)或 [Edge 图解](https://learn.microsoft.com/en-us/microsoft-edge/extensions/getting-started/extension-sideloading)。

**手动更新**前先导出备份。用新版文件替换原目录中的文件，在扩展管理页点击「重新加载」，最后刷新 B 站页面。切换开发版、GitHub 版或商店版时，扩展 ID 可能不同，建议通过备份迁移数据。

<details>
<summary>安装 CRX 签名版与配置 Windows 组策略</summary>

GitHub 版 ZIP 和 CRX 使用相同的扩展 ID。安装 CRX 时，浏览器会验证数字签名，拒绝签名后被篡改的包。发行者签名和浏览器商店签名的验证方式不同。

如果设备支持安装商店外扩展，可下载 `BiliRefill-<版本号>.crx`，按所在环境的部署方式安装，无需解压。Windows 上的 [Chrome](https://developer.chrome.com/docs/extensions/how-to/distribute) 和 [Edge](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-manage-extensions-webstore) 对商店外安装有额外的管理要求。普通个人设备若无法安装 CRX，建议使用 ZIP 解压版。

如果浏览器通过组策略阻止安装扩展，管理员可将 GitHub 版 ID 加入允许列表。先安装 Node.js 和 npm，下载本仓库源码，再在包含 `package.json` 的目录中打开终端，按浏览器选择命令。

[策略脚本](./scripts/extension-policy.ps1)会根据公钥自动计算扩展 ID，无需手动输入。`-Release` 仅操作 GitHub 版 ID，省略时还会操作开发版 ID。修改策略需要管理员权限，默认影响本机所有 Windows 用户。

**将扩展 ID 加入允许列表**（按浏览器选择一条命令）

```powershell
npm run policy:add -- -Browser Edge -Release
```

```powershell
npm run policy:add -- -Browser Chrome -Release
```

**从允许列表移除扩展 ID**（按浏览器选择一条命令）

```powershell
npm run policy:remove -- -Browser Edge -Release
```

```powershell
npm run policy:remove -- -Browser Chrome -Release
```

运行后打开 `edge://policy` 或 `chrome://policy`，点击「重新加载策略」，检查 `ExtensionInstallAllowlist`。**允许列表不会自动安装扩展，也不能解除浏览器对商店外 CRX 的其他限制。**

</details>

## 为什么不用油猴或脚本猫？

长期使用后，观看历史可能积累到几万甚至几十万条，但每次保存播放进度，只需要更新当前分 P 的一条记录。

油猴（Tampermonkey）和脚本猫（ScriptCat）提供了 `GM_getValue`、`GM_setValue` 等键值存储接口，但没有向用户脚本直接开放扩展自身的 IndexedDB。即使脚本只读写一个键，管理器也可能整批加载数据，或在更新时将整份脚本存储写回。

写入时的开销尤其明显。按旧版脚本的存储格式生成 5 万条示例记录，转成 JSON 后约为 4.8 MB。如果每次更新播放位置都要重写整份数据，哪怕只多看了几秒，也要写入近 5 MB。

因此，哔哩续杯采用独立的 Manifest V3（MV3）扩展，在自己的 IndexedDB 中以 **BV 号和分 P 编号**作为复合主键。即使已有几十万条历史，保存当前分 P 的进度也只需读写这一条记录，无需加载或重写全部历史。

## 备份与迁移

点击扩展图标，进入 **「备份、迁移与恢复」**。建议在卸载、重装或更换浏览器之前，先导出一份最新备份。

![备份、迁移与恢复页面，支持导出 JSON、预检旧版油猴脚本备份和配置 WebDAV 定时备份](./doc/images/showcase-backup.webp)

> [!IMPORTANT]
> 导入观看历史时，只合并新增和较新的有效记录，不会恢复本机已删除的记录。删除本机记录或卸载扩展也不会清除已导出的文件或远端备份。

### 更换浏览器或电脑

1. 在原浏览器点击「导出 JSON 备份」。如果更换电脑，请将备份文件复制到新设备。
2. 在新浏览器点击「选择文件预检」，按需勾选观看历史、UP 主偏好和扩展设置。
3. 核对预检结果后点击「确认导入」。预检会显示跳过了多少项未知或无效的设置。缺失或跳过的设置沿用本机值。

### 从旧版油猴脚本迁移

在 Tampermonkey 的「实用工具」中勾选包含脚本存储，导出 JSON、TXT 或 ZIP 文件。回到扩展的迁移页，点击「选择文件预检」。如果备份含多个脚本，扩展只读取「Bilibili视频观看历史记录」的存储。

旧版脚本保存了播放位置和取整后的进度百分比。扩展会据此估算视频时长，结果可能与实际时长有差异。

### 定期备份到 WebDAV

点击「管理 WebDAV」，填写已有的 HTTPS 目录、用户名、应用密码和设备名。测试连接后，设置备份间隔和保留数量，保存配置。

WebDAV 按设备保存备份，**不会在多台设备间实时同步**。恢复时，从「历史备份」下载完整的 `.json.gz` 文件，再回到迁移页预检并导入。如果使用分卷文件，请一次选齐同一份备份的所有分卷。

## 隐私与权限

观看历史和 UP 主偏好保存在本机 IndexedDB 中，扩展设置保存在浏览器本地存储中。开发者不运营数据服务器，扩展不含广告或第三方统计。记录进度、续播和搜索本地历史无需开启以下联网功能。

- **历史页资料与封面**。主动开启并授权后，扩展按可见视频的 BV 号向 B 站查询公开资料和封面，不携带登录 Cookie。资料默认缓存 7 天（可设 1～30 天），封面默认缓存 30 天（可设 1～365 天）。两者默认各限 10 MiB，封面上限可调至 1～100 MiB。在「缓存管理」中可查看缓存数量和空间占用、调整设置或清除缓存。超出容量时会提前淘汰旧缓存，观看历史和进度不受影响。
- **WebDAV 备份**。由于服务器地址由你选择，清单将 `https://*/*` 声明为可选权限。测试连接或保存配置时，扩展只申请所填服务器域名的访问权限。备份直接传到该服务器，不经过开发者。

**备份文件未加密**，不含 WebDAV 配置、账号或应用密码。应用密码默认只保留到浏览器会话结束。勾选「在本机记住应用密码」并保存后，扩展使用 AES-256-GCM 加密保存密码，重启浏览器后可继续自动备份。密钥和密文都在本机，请使用专用应用密码。取消勾选并保存或断开 WebDAV 会删除本机保存的密钥和密文。

有关权限用途、删除标记和撤销授权的说明，见[隐私政策](./PRIVACY.md)。

## 从源码构建

项目使用 TypeScript、esbuild 和 Manifest V3。建议使用 Node.js 24 或更高版本及 npm。克隆仓库或解压源码后，在包含 `package.json` 的项目根目录安装依赖并构建开发版。

```sh
npm ci
npm run build:dev
```

按[安装步骤](#安装)加载生成的 **`dist/dev/`** 目录。开发版使用独立的扩展 ID，无需发行签名私钥。

### 开发与测试

| 命令                      | 用途                                                                             |
| ------------------------- | -------------------------------------------------------------------------------- |
| `npm run dev`             | 监听源码变化，自动构建并检查类型。修改后需在浏览器中重新加载扩展，刷新目标页面。 |
| `npm test`                | 运行单元测试和打包测试。                                                         |
| `npm run check`           | 检查类型、测试、代码规范、格式及未使用的依赖和导出，最后构建开发版。             |
| `npm run browser:install` | 首次运行浏览器测试或生成展示素材前，安装 Playwright 使用的独立 Chromium。        |
| `npm run store:assets`    | 生成商店 PNG（`dist/store-assets/`）和 4 张 README WebP（`doc/images/`）。       |
| `npm run test:browser`    | 在独立 Chromium 和临时浏览器配置中运行扩展测试。                                 |
| `npm run test:firefox`    | 打包并测试水杯渲染。首次运行前执行 `npx playwright-core install firefox`。       |

### 发行打包

产物位于 `dist/release/`，均包含 `LICENSE` 和 `NOTICE`。

- `npm run package:store` 生成 `BiliRefill-<版本号>-store.zip`，用于提交 Chrome 和 Edge 商店，无需私钥。
- `npm run package:firefox` 生成 `BiliRefill-<版本号>-firefox.zip` 和 `BiliRefill-<版本号>-firefox-source.zip`，分别用于 AMO 扩展上传和源码审核。详见[构建说明](./BUILD.md)和[审核指南](./doc/firefox.md)。
- `npm run package` 生成 GitHub 发行版 ZIP 和签名 CRX。此命令需要与[发行公钥](./config/public-key.json)匹配的私钥，可通过 `BILIREFILL_PEM` 指定仓库外的密钥路径。

**自动发布到 GitHub Releases**。首次发布前，在仓库的 Settings → Secrets and variables → Actions 中添加仓库密钥 `BILIREFILL_PEM`，填入与发行公钥匹配的完整 PEM 私钥内容（含首尾标记）。建议仅允许维护者创建或修改 `v` 开头的标签。

将版本提交推送到 `main` 后，再推送以 `v` 开头的标签（如 `v0.9.0`）。[发布工作流](./.github/workflows/release.yml)会检查标签指向的提交是否在 `main` 历史中，随后打包并上传 ZIP 和 CRX，由 GitHub 自动生成 What's Changed。文件名中的版本号取自项目版本，建议标签与之保持一致。

更多架构与开发说明见[架构与开发文档](./doc/architecture.md)和[浏览器测试覆盖率指南](./doc/COVERAGE.md)。

## 反馈与贡献

欢迎提交 Issue 或 Pull Request。报告问题时，请附上浏览器和扩展版本、安装方式、复现步骤及预期结果。涉及进度异常时，可提供公开视频的 BV 号和分 P 编号。请勿上传完整观看历史、备份文件、账号或应用密码。

## 许可证

哔哩续杯采用 [GNU GPL 第 3 版](./LICENSE)（`GPL-3.0-only`）。再分发修改版时，请遵守该许可证并向接收者提供对应源码。

美术素材主要由 DreamNya 使用 GPT-6.3 Astra 生成并做了部分微调。素材授权范围及第三方权利说明见 [NOTICE](./NOTICE)。
