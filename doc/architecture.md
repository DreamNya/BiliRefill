# 哔哩续杯（BiliRefill）架构与开发文档

本项目是一款独立运行的 Chromium Manifest V3 扩展，使用 TypeScript、原生 Web API 和 CSS，零运行时第三方依赖，本地数据保存在扩展源 IndexedDB 中。专题设计见：

- [独立观看历史页面设计](./history-page.md)（Worker 全量读取、时间轴、可配置的封面与资料缓存）
- [自动备份与 WebDAV 设计](./webdav-backup.md)（`bilirefill` v1 备份格式、断点续传、版本轮换与恢复）
- [实机覆盖率统计指南](./COVERAGE.md)（`--coverage` 插桩构建与函数调用统计方法）

## 1. 构建体系与运行环境

源码使用 ES Modules 组织，`tsc -b` 负责类型检查，[构建脚本](../scripts/build.mjs)通过 esbuild 转译和打包。Node.js 仅用于构建、测试与打包，扩展运行时不依赖本地服务。

### 1.1 运行环境与构建入口

| 输入 | 输出 | 说明 |
| --- | --- | --- |
| `src/content/main.ts` | `content.js` | `iife`，`ISOLATED` 隔离环境内容脚本 |
| `src/content/player-manifest.ts` | `player-manifest.js` | `iife`，`MAIN` 世界 `document_start` 注入，仅限 `https://www.bilibili.com/video/*`，只回传基本视频身份与作者信息 |
| `src/background/main.ts` | `background.js` | `esm`，MV3 Service Worker（`background.type: "module"`），源码不使用动态 `import()` |
| `src/content/styles.css`、`cover.css`、`popover.css`、`icons/*.svg` | `content.css` | 站内封面和工具栏预览共用 `cover.css`，esbuild 内嵌小图标；扩展页品牌样式不注入站点 |
| `extension/popup.html`、`src/content/popup.ts`、`popup.css` | `popup.html`、`popup.js`、`popup.css` | 工具栏设置弹窗，预览使用固定示例进度，不读取个人历史 |
| `extension/history.html`、`src/history/main.ts`、`styles.css`、`src/history/worker/main.ts` | `history.html`、`history.js`、`history.css`、`history-worker.js` | 独立观看历史页及专属 `esm` Dedicated Worker，仅在打开历史页时加载 |
| `extension/transfer.html`、`src/transfer/main.ts`、`styles.css` | `transfer.html`、`transfer.js`、`transfer.css` | 备份、迁移与恢复工具页（扩展选项页） |
| `extension/webdav.html`、`src/webdav/main.ts`、`styles.css` | `webdav.html`、`webdav.js`、`webdav.css` | WebDAV 配置、手动备份、设备版本浏览与下载页 |
| `src/content/scheme-init.ts`、`src/content/color-scheme.ts` | `scheme-init.js` 与各扩展页主脚本 | 扩展页在加载样式前同步读取本地主题缓存，随后与扩展设置同步 |
| `src/shared/brand.css`、`coast-day.webp`、`coast-night.webp`、`artwork/icon.svg` | 各扩展页样式与 `images/` | 扩展页共用品牌样式与插画，本地加载，不注入 B 站页面 |
| `extension/manifest.json`、`extension/icons/` | `manifest.json`、`icons/` | 构建时按目标注入公钥并校验图标尺寸与引用白名单 |

构建约定：

- 仅分 `iife`（内容脚本与扩展页）和 `esm`（Service Worker 与历史页 Worker）两套输出，关闭代码拆分，文件名固定。**共享模块只共享源码定义，各入口打包后各有独立内存**，跨上下文状态通过消息、IndexedDB 和 `chrome.storage` 传递。
- `config/dev-public-key.json` 用于 `dist/dev/`（并自动追加 `[DEV]` 名称后缀）；`config/public-key.json` 用于 GitHub ZIP 与签名 CRX；商店包 `dist/release/store/` 不写入固定 `key`。CRX 签名密钥默认读取 `%LOCALAPPDATA%\BiliRefill\signing\bili-refill.pem` 或环境变量 `BILIREFILL_PEM`，私钥绝不入库。
- 图标原稿位于 `artwork/icon-small.svg`（16/20/24 px）和 `artwork/icon.svg`（32～128 px，128 px 按商店规范预留透明边距）。修改原稿后运行 `npm run icons` 同步生成 PNG。

### 1.2 TypeScript 项目引用

根 [tsconfig.json](../tsconfig.json) 统一维护严格编译选项并通过 `references` 隔离各运行环境，须用 `npm run typecheck`（`tsc -b`）全量检查：

| 环境配置 | `compilerOptions.lib` | `compilerOptions.types` | 适用范围 |
| --- | --- | --- | --- |
| `config/tsconfig.shared.json` | `["ES2022"]` | `[]` | `src/shared/` 纯数据与业务规则 |
| `config/tsconfig.background.json` | `["ES2022", "WebWorker"]` | `["chrome"]` | `src/background/`、`src/backup/`，禁止访问 DOM |
| `config/tsconfig.worker.json` | `["ES2022", "WebWorker"]` | `[]` | `src/history/worker/`，无 DOM 与扩展 API |
| `config/tsconfig.page.json` | `["ES2022", "DOM", "DOM.Iterable"]` | `["chrome"]` | `src/` 下其余内容脚本、弹窗与扩展页 |
| `config/tsconfig.tests.json` | `["ES2022", "DOM", "DOM.Iterable"]` | `["node", "chrome"]` | `tests/` 单元测试 |

类型导入统一使用 `import type`，配合 `verbatimModuleSyntax` 确保 esbuild 安全转译。

## 2. 源码目录与依赖边界

```text
bili-refill/
├── artwork/                     SVG 图标原稿
├── config/                      开发/发行公钥与各运行环境 tsconfig
├── doc/                         架构文档与截图资源
├── extension/                   清单、PNG 图标与四个扩展页 HTML（popup/history/transfer/webdav）
├── scripts/                     构建、测试、覆盖率插桩、版本号、图标、策略与打包脚本
├── src/
│   ├── shared/
│   │   ├── identity.ts          链接解析与 BV、P、cid、键规范化
│   │   ├── history.ts           记录校验、状态转换、合并与分 P 摘要
│   │   ├── protocol.ts          历史消息类型、请求校验、响应、通知和错误定义
│   │   ├── creator-preferences.ts UP 主偏好模型、设置规范化与消息校验
│   │   ├── extension-settings.ts  7 项可扩展同步设置的默认值与校验
│   │   ├── color-scheme.ts      界面日夜/自动配色偏好解析
│   │   ├── format.ts            时长、时间与进度文案纯函数
│   │   └── brand.css / tools.css / coast-*.webp 扩展页共用品牌样式与插画
│   ├── content/
│   │   ├── main.ts              页面启动、组件装配与清理
│   │   ├── player-manifest.ts   MAIN 世界入口：安全读取播放器 bvid/cid/p 与作者信息
│   │   ├── manifest-events.ts   ISOLATED ↔ MAIN 事件名常量
│   │   ├── history-client.ts    历史读写、串行队列、消息重试和变更订阅
│   │   ├── cover-settings.ts    封面进度、角标主题监听与同步
│   │   ├── creator-settings.ts  UP 主播放偏好设置读取与变更监听
│   │   ├── creator-preferences.ts 播放页 UP 主倍速与 AI 字幕自动应用和记忆
│   │   ├── navigation.ts        路由信号合并、媒体换绑与过期请求作废
│   │   ├── playback.ts          媒体绑定、1 秒采样、60 秒累计保存与离页补写
│   │   ├── progress.ts          有效位置、结束位置和续播范围判定
│   │   ├── cards.ts             卡片状态同步、rAF 合批与异步绘制协调
│   │   ├── summary-cache.ts     页内 BV/分 P 摘要缓存与双代次失效
│   │   ├── panel-position.ts    续播浮层位置持久化、拖拽与视口钳制
│   │   ├── popover.ts           悬浮提示与多 P 详情按需事件绑定
│   │   ├── views.ts             续播浮层、角标与封面进度条渲染
│   │   ├── popup.ts / color-scheme.ts / scheme-init.ts 弹窗与扩展页配色初始化
│   │   ├── adapters/            共享根观察器、卡片路径索引、播放器与偏好控件适配
│   │   └── *.css / icons/       站内与弹窗样式及内嵌 SVG 图标
│   ├── background/
│   │   ├── main.ts              顶层注册消息、存储变更、闹钟与冷启动节流入口
│   │   ├── database.ts          IndexedDB 连接池、升级、关闭与事务封装
│   │   ├── repository.ts        历史库按键读写、并发批查、版本冲突与删除
│   │   ├── creator-preferences.ts UP 主偏好库读写、串行队列与默认倍速清理
│   │   └── changes.ts           事务提交后广播 `bilirefill:changed` 变更通知
│   ├── backup/
│   │   ├── snapshot.ts          双库一致快照、gzip 压缩与手动/WebDAV 分卷打包
│   │   ├── credential.ts        WebDAV 应用密码加密与配置身份校验
│   │   ├── state.ts             WebDAV 状态库连接复用、Web Lock 与闹钟调度
│   │   ├── dav.ts               HTTPS WebDAV 客户端与目录/属性 XML 解析
│   │   ├── storage.ts           设备目录分片上传、分级回读校验、下载与轮换清理
│   │   └── runner.ts            自动检查、断点续传、并发互斥与保活
│   ├── history/                 独立观看历史页（含 worker/ Dedicated Worker）
│   ├── transfer/                备份导出、油猴/扩展格式解析、预检、分批合并与报告
│   └── webdav/                  WebDAV 配置表单、权限回收、版本浏览与下载界面
└── tests/                       unit/、browser/、fixtures/ 与 release.test.mjs
```

**依赖方向**：各模块均可导入 `shared`，`content` 与 `background` 互不直接导入源文件；`shared` 不访问 DOM、`chrome.*` 或数据库；站内选择器集中在 `src/content/adapters/`；扩展页（`history`、`transfer`、`webdav`）可复用 `background/database.ts`、`backup/*` 等模块，但绝不打入 `content.js`。

## 3. 核心行为与测试边界

- **播放身份与写入**：仅在主视频元数据就绪且地址、选集与 `player-manifest.js` 核对一致后开始记录。首次打开记为 `visited`，首次保存有效进度记为 `watched`；同一分 P 累计播放每满 60 秒保存一次（暂停不计时），播放结束、换源、切视频或离页时按需补写。多主媒体、选集冲突或切页后旧媒体未换源时暂停写入；鼠标左键双击删除按钮后，当前会话停止写入直至重新进入。
- **卡片覆盖**：首页、搜索、侧栏、空间、动态、分区、历史、稍后再看、播放列表和片尾共用增量卡片索引与共享根 `MutationObserver`。裸 BV 展示整部视频摘要，显式 `p` 展示对应分 P，官方历史页按 BV 合并展示；多 P 角标停留 180 ms 展开详情（Esc 收起）；宽度不足 220 px 时缩短角标并将进度条由 3 px 降为 2 px。
- **UP 主偏好**：开启「自动记忆 UP 主」后，按作者 `mid` 保存独立倍速与 AI 中文字幕开关；与全局默认倍速相同的记录自动清理。
- **暂不支持**：稍后再看和列表播放只展示卡片，不写入播放进度；仅有 av/数字 aid、背景图或无法定位封面的条目跳过；番剧、直播、第三方布局和嵌入式播放器不在当前范围内。
- **自动化测试**：`npm run test:browser` 在 Playwright 独立 Chromium 和临时配置中离线运行，使用 `tests/fixtures/` 脱敏 HTML 和内存静音媒体。环境变量 `BILIREFILL_LONG_TEST=1` 启用长列表驻留测试，`BILIREFILL_STRESS=1` 启用 30 万条大库压测。

## 4. 数据模型与消息协议

### 4.1 本地存储

扩展在本地 IndexedDB 维护三个职责分离的数据库：

| 数据库 | 对象仓库 | 主键 / 索引 | 用途 |
| --- | --- | --- | --- |
| `bilirefill-history`（v1） | `records` | 复合主键 `[bvid, p]` | 观看历史、分 P 进度与删除标记 |
| `bilirefill-creators`（v1） | `preferences` | 主键 `mid`，索引 `playbackRate` | UP 主独立倍速与 AI 中文字幕偏好 |
| `bilirefill-webdav`（v1） | `state` | 固定键 `settings`、`credential`、`pending`、`snapshot` | WebDAV 本机配置、可选加密凭据、断点清单与冻结快照 |

`chrome.storage.local` 保存扩展偏好（`bilirefill:showProgress`、`bilirefill:badgeTheme`、`bilirefill:colorScheme`、`bilirefill:historyPanelPosition`、UP 主记忆与历史页缓存设置）、跨页变更通知 `bilirefill:changed` 和导入断点前缀 `bilirefill:transfer:`；`chrome.storage.session` 保存 WebDAV 会话凭据与唤醒节流时间 `bilirefill:webdavWakeCheckedAt`。

`src/shared/history.ts` 核心记录类型（P1 明确存为 `1`，未知可选字段统一为 `null`）：

```ts
export type PartKey = { bvid: string; p: number };
type Metadata = PartKey & {
    cid: number | null;
    title: string | null;
    partTitle: string | null;
    durationSec: number | null;
    durationSource?: "estimated";
    updatedAt: number;
    legacyTime?: string;
};
export type HistoryDraft = Metadata &
    ({ status: "visited"; positionSec: null } | { status: "watched"; positionSec: number; legacyPercent?: number });
export type HistoryRecord = HistoryDraft & { revision: number };
type Deletion = PartKey & {
    status: "deleted";
    updatedAt: number;
    revision: number;
};
export type StoredRecord = HistoryRecord | Deletion;
```

- 删除后仅保留主键、`status: "deleted"`、`updatedAt`、`revision` 用于阻止旧请求复写；重新访问可基于最新版本重建记录。
- 同 `[bvid, p]` 下已知 `cid` 冲突时暂停覆盖。

### 4.2 消息协议

| 消息 | 请求 | 成功返回 |
| --- | --- | --- |
| `GET_PART` | `bvid, p` | 记录或空值及当前版本（删除后亦返回最新版本号） |
| `GET_SUMMARIES` | 去重的 `[{ bvid, p? }]`（每批最多 100 项） | 状态、位置、时长、最近时间、分 P 数与版本；裸 BV 聚合，显式 P 精确匹配 |
| `LIST_PARTS` | `bvid` | 按数字 P 升序返回未删除记录，仅展开详情时请求 |
| `SAVE_PART` | 合法记录、`expectedRevision`、`operationId`、可选 `previousOperationId` | 已提交版本及规范化记录 |
| `DELETE_PART` | 主键、`expectedRevision`、`operationId`、可选 `previousOperationId` | 删除版本 |
| `GET_CREATOR` / `UPDATE_CREATOR` | `mid`（更新附带 `name` 与单项 `change`） | 对应 UP 主偏好记录或 `null` |
| `WEBDAV_BACKUP` | `configuration` 及可选 `automatic`（仅限 `webdav.html`、`transfer.html`） | 执行结果文案或错误消息 |

历史消息统一返回 `{ ok: true, data }` 或 `{ ok: false, error: { code, message } }`，版本号 `revision` 仅由后台生成：

```ts
type WriteOptions = {
    expectedRevision: number;
    operationId: string;
    previousOperationId?: string;
};
export type HistoryMessage =
    | ({ type: "GET_PART" } & PartKey)
    | { type: "GET_SUMMARIES"; keys: Array<{ bvid: string; p?: number }> }
    | { type: "LIST_PARTS"; bvid: string }
    | ({ type: "SAVE_PART"; record: HistoryDraft } & WriteOptions)
    | ({ type: "DELETE_PART" } & PartKey & WriteOptions);

export type Reply<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };
```

**跨信任边界校验**：页面 `MAIN` 世界消息、内容脚本发往后台的请求、IndexedDB 读取结果、导入文件、B 站 API 及 WebDAV XML 均按 `unknown` 严格校验后再进入业务逻辑；可信后台响应只做外层结构检查。

### 4.3 写入并发与跨页同步

1. 内容脚本按分 P 串行提交，同键只保留最新待写快照；离页前若上一笔未返回，携带 `previousOperationId` 立即发送终笔，供后台同时核对前序操作 ID 与版本。
2. 后台在同一短读写事务内完成版本校验、幂等去重（同 `operationId` 不重复递增版本）与写入，等待事务 `complete` 后才广播 `bilirefill:changed`。超过 100 条的批量导入合并发送轻量全量失效标记 `{ eventId, operation: "import" }`。
3. 页面通过单一共享监听器订阅 `chrome.storage.onChanged`。版本连续时原地更新卡片，增删、导入或版本跳跃时按需批查。卡片按每批最多 100 个键查询，页内缓存上限 1,000 条并按版本/代次失效；缺失键冷却 5 秒，收到相关变更提前失效。
4. 通信临时中断时最多重试一次并复用 `operationId`；扩展重载导致上下文失效时停止监听并单次提示刷新。

## 5. 备份格式与旧版油猴兼容

- **扩展备份格式（`bilirefill` v1）**：手动导出与 WebDAV 共用 `{ format: "bilirefill", version: 1, exportedAt, settings, history: { records }, up: { records } }`。导入采用只读预检 + 分批合并，不会覆盖较新的本机记录，也不会恢复本机已删除的分 P；未知或无效的设置项按项跳过并保留本机值。详情见 [自动备份与 WebDAV 设计](./webdav-backup.md)。
- **旧版油猴数据导入（`src/transfer/legacy.ts`）**：兼容原 Tampermonkey 脚本的 `GM_setValue` 结构（P1 为裸 `BV`，P2+ 为 `BV?p=N`；值为 `["已访问", , , "YYYY-MM-DD HH:mm:ss", "标题"]` 或 `["已观看", "MM:SS", "50%", "YYYY-MM-DD HH:mm:ss", "标题_分P名"]`）。
  - 支持多脚本 JSON/TXT 与未加密 ZIP（Store/Deflate，展开上限 256 MiB），按脚本头 `Bilibili视频观看历史记录` / `Bilibili-video-History` 匹配对应 `.storage.json`，仅解析数据，不执行脚本。
  - 旧时间按本机时区解析并将原文存入 `legacyTime`；缺失总时长且位置与百分比均大于 0 时，按 `round(positionSec × 100 / legacyPercent)` 估算时长并标记 `durationSource: "estimated"`，后续播放器写入实测时长时自动清除该标记。
  - 导入支持暂停与断点续传，重新选择同一文件时按文件摘要和时区跳过已提交记录。
