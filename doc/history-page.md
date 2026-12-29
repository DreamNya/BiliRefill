# 独立观看历史页面设计

独立观看历史页（`history.html`）通过专属 Dedicated Worker 在本机全量读取 `bilirefill-history`，提供按日时间轴、本地检索、筛选、按屏滚动、跨页增量同步及可选的联网资料与封面补全。

## 1. 核心边界

| 环节 | 触发条件 | 处理粒度 | 约束 |
| --- | --- | --- | --- |
| 本地读库 | 打开历史页或主动刷新 | Worker 每批 `getAll(range, 1000)` | 只读 `bilirefill-history` v1 `records`，不新增索引 |
| 排序与统计 | 读库完成或筛选条件变更 | 全部有效本地记录 | 按 `updatedAt` 降序，按本地自然日统计 |
| 可见窗口 | 首屏及每次滚动定位后 | 最多 2 行 × 5 个视频 | 同日不足一行留空，不跨日补位 |
| 本地准备区 | 当前屏本地渲染完成后 | 向下最多预备 10 张本地卡片 | 脱离文档构建，不设置远程图片地址，不请求 API |
| 视频资料 | 卡片可见、已授权且无有效缓存 | 每批最多 10 个不同 BV | 串行请求，上批结束至少 3 秒后发下一批 |
| 视频封面 | 卡片仍可见且封面地址合法 | 单张按需加载 | 最多 3 张并发，默认缓存 30 天 / 10 MiB |

三项数量独立计算：全库读取只在本机发生；仅当卡片在当前视口内可见且未命中缓存时才发起联网请求，后台预备的下一屏不计入网络请求。

## 2. 入口、布局与屏幕容量

- **打开方式**：在 [popup](../extension/popup.html) 中以相对链接 `history.html`（`target="_blank" rel="noopener"`）新开标签页，无需 `tabs` 权限。页面打开时创建专属 Dedicated Worker，关闭时销毁释放；多标签页各自持有内存快照，联网节流跨页共享。
- **响应式容量**：桌面内容区最大宽度 1,760 px，优先 5 列 × 2 行（扣除日期栏、边距与列间距后按最小卡宽 172 px 计算列数，上限 5 列）。视口宽度 ≤ 900 px 时日期移至网格上方，按最小卡宽 220 px 降列。按剩余高度反推 16∶9 封面最大宽度，仅当缩至最小卡宽仍放不下两行时退为一行；窗口缩放时以当前首个可见视频为锚点重排。

## 3. 聚合、时间轴与计数口径

1. 复用 [repository.ts](../src/background/repository.ts) 的 `decode()` 校验，过滤 `deleted` 记录，损坏条目单独计数并提示。
2. 按本地视频标题、分 P 标题、BV 号、观看状态、日期范围与时长筛选有效分 P。
3. 默认按 BV 合并展示：取匹配分 P 中 `updatedAt` 最新者作为代表（并列取分 P 数字较小者）；也可切换为「按分 P 展示」。
4. 排序键固定为 `updatedAt` 降序 → `bvid` 升序 → `p` 升序，远程接口返回顺序不参与排序。
5. 日期标题固定使用本地时间 `YYYY/MM/DD（N个）`（不使用「今天/昨天」或省去年份），日期范围采用本地日历左闭右开区间 `[from 00:00, to+1d 00:00)`。`N` 为整天匹配总数，跨屏重复展示同一天的完整标题和总数；每天独占整行，尾行不足时留空。

## 4. 滚动窗口、预渲染与联网节流

### 4.1 虚拟滚动与本地准备区

- Worker 根据各日期视频数与当前列数计算每天行数，主线程用占位块撑开滚动范围，按实际可滚动距离换算逻辑屏号，每次切换整屏行组，避免露出第三行；键盘支持 `Page Up` / `Page Down` / `Home` / `End`。
- 当前屏本地渲染完成后，空闲时向 Worker 取下一屏最多 10 个摘要并构建脱离文档的节点，**严禁在挂入可见屏前设置远程 `src` / `srcset` / 背景 URL**，防止浏览器提前发图。跳跃滚动、筛选或布局变更时丢弃旧准备区；离屏时解除观察并释放无引用的 Blob URL。

### 4.2 可见性与串行 API 队列

- 以时间轴滚动容器作为 `IntersectionObserver` 的 `root`（`rootMargin: "0px"`），封面至少露出 50%（低高度视口按可视高度折算）且稳定约 200 ms 后才进入候选集合；后台标签页暂停网络任务。
- 视频资料模块默认最多 1 个在途批次、每批最多 10 个去重 BV，禁止用屏外 BV 凑数。首批在视口稳定后可立即发出，后续批次距上一批结束（无论成功、失败、取消或超时）至少间隔 **3 秒**。
- 等待期内若用户继续滚动，新可见集合直接替换旧等待队列；整批离屏过时可用 `AbortController` 取消，但取消不重置冷却时间。
- 多个历史页通过同源 Web Locks 串行协调 API 请求，并用 `localStorage` 共享下次允许时间、限流暂停时刻、缓存清除标记与容量估算（不存 BV 列表）。

## 5. 视频资料、接口容错与 Cache Storage

### 5.1 卡片与资料接口

- 卡片复用 [format.ts](../src/shared/format.ts) 纯函数，播放进度、状态与时间始终以本地记录为准，多 P 视频的接口总时长不得用作单个分 P 的时长；点击跳转时 P1 使用 `https://www.bilibili.com/video/{bvid}/`，P2+ 追加 `?p={p}`。
- 授权后请求 `GET https://api.bilibili.com/x/article/cards?ids=<bv1>,<bv2>...`（最多 10 个通过校验的 BV），不携带 Cookie 和 Referer，拒绝重定向。仅提取 `bvid`、`title`、`pic`、`owner.name`、`owner.mid`、`videos`、`duration`。
- 封面地址统一规范化为 HTTPS 且仅允许 B 站图片 CDN 白名单主机与路径，优先加载 `@480w_270h_1c.webp`（大卡 640×360），单张图片最大并发 3；所有远程文本通过 `textContent` 写入。

| 异常情况 | 处理策略 |
| --- | --- |
| 离线或未授权 | 正常本地浏览与筛选，禁用远程请求 |
| 超时（8 秒）或普通网络/数据错误 | 保留本地卡片，对应项冷却 60 秒 |
| `429` / `412` 或访问限制 | 暂停自动请求，遵守 `Retry-After`（无则至少暂停 60 秒），提示稍后手动重试 |
| 接口成功但缺少某 BV | 静默保留本地卡片，该 BV 写入 24 小时缺失冷却（不据此删除本地历史） |
| 撤销权限 | 立即中止排队与在途任务，回退本地展示 |

### 5.2 Cache Storage 策略

资料与封面仅存于 Cache Storage，绝不写入 IndexedDB 或备份文件。缓存设置保存在 `chrome.storage.local` 并跨标签页同步：

| 缓存名 | 键 | 有效期 | 容量上限 |
| --- | --- | --- | --- |
| `bilirefill-covers-v1` | 规范化的 HTTPS 缩略图 URL（含尺寸） | 默认 30 天（可设 1～365 天） | 默认 10 MiB（可设 1～100 MiB） |
| `bilirefill-metadata-v1` | 按单 BV 构造的稳定缓存键 | 资料默认 7 天（可设 1～30 天）；缺失标记固定 24 小时 | 10 MiB |

- 批量响应拆为单 BV 存储；以写入时的 `fetchedAt` 计时（读取不续期），未命中或过期重取时使用 `cache: "no-store"`。
- 页面空闲时分批清理过期项；写入超限时按最早写入顺序淘汰至上限 90% 以内并为新条目留出空间。清除缓存仅清理上述两个命名缓存，不影响观看历史。

## 6. Worker 协议、增量同步与删除

### 6.1 Worker 通信

| 消息 | 方向 | 说明 |
| --- | --- | --- |
| `INIT` | 页面 → Worker | 全量读取本地库；主动刷新时终止旧 Worker 重建 |
| `PROGRESS` / `SORTING` / `READY` | Worker → 页面 | 分批读取进度、有效分 P 总数、视频数与损坏数 |
| `QUERY` | 页面 → Worker | 关键词（150 ms 防抖，忽略 IME 组词期）、状态、日期、时长、展示模式与布局 |
| `WINDOW` / `LAYOUT` | 页面 → Worker | 复用筛选结果定位目标行，或按首条可见记录锚点重算行偏移 |
| `PREPARE` / `PREPARED` | 双向 | 取下一屏最多 10 个本地摘要供空闲预构建 |
| `GET_PARTS` / `PARTS` | 双向 | 展开多 P 弹窗时按需返回该 BV 全部分 P |
| `SYNC` / `CHANGED` | 双向 | 增量复核指定键并决定原地更新或提示刷新 |
| `SYNC_ERROR` / `ERROR` | Worker → 页面 | 增量失败保留快照并提示刷新；初始化失败提供重试 |

每次筛选、刷新和切屏递增版本号 / `requestId`，丢弃一切过时响应。搜索仅匹配本地标题、分 P 标题与 BV 号，不为搜索拉取全库远程资料。

### 6.2 跨页同步与单条删除

- 页面先订阅 `HistoryClient.subscribe(null, ...)` 再初始化 Worker，读库期间收到的变更按主键合并，就绪后统一复查。
- [sync.ts](../src/history/sync.ts) 在 60 ms 窗口内按主键保留最高版本，单批最多复查 100 键：同位置进度变化原地更新；新增、跨日、排序变动或批量导入则在顶部提示「刷新历史」，保持当前浏览位置不跳动。
- 删除操作通过 [deletion.ts](../src/history/deletion.ts) 弹窗确认，携带打开弹窗时的 `revision` 提交 `DELETE_PART`，版本冲突时拒绝覆盖新进度；删除末条分 P 后移除该卡片并按需回退有效屏。单向备份与恢复见 [自动备份与 WebDAV 设计](./webdav-backup.md)。

## 7. 模块职责

| 位置 | 职责 |
| --- | --- |
| `extension/history.html` | 独立历史页结构与弹窗（分 P、删除确认、缓存管理） |
| `src/history/main.ts`、`protocol.ts` | 页面生命周期、Worker 协议与状态编排 |
| `src/history/timeline.ts`、`scroll.ts`、`filters.ts`、`duration.ts`、`dates.ts`、`styles.css` | 时间轴渲染、虚拟滚动、本地准备区、筛选与样式 |
| `src/history/sync.ts`、`deletion.ts` | 跨页订阅合并、按版本确认删除与冲突处理 |
| `src/history/media-controls.ts`、`media.ts`、`media-cards.ts`、`network.ts` | 可选权限、可见性判定、跨标签页节流与限流暂停 |
| `src/history/metadata.ts`、`covers.ts`、`cache.ts`、`cache-settings.ts`、`cache-dialog.ts` | 资料解析、缩略图校验、Cache Storage 淘汰与设置同步 |
| `src/history/worker/main.ts`、`store.ts`、`query.ts` | IndexedDB 分批读库、聚合、筛选、日期统计与按行定位 |
