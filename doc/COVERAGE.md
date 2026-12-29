# 实机统计一次视频播放的函数调用次数

1. 运行 `npm run build:coverage`，等三个入口完成插桩。修改源码后需重新执行此命令。
2. 关闭其他 B 站标签页。在 `chrome://extensions` 加载或重新加载 `dist/dev`，开始新一轮统计。沿用 dev ID 和原有权限，观看历史也会照常写入。建议使用单独的浏览器配置。
3. 在扩展管理页点击该扩展的 **Service Worker**，打开 DevTools 控制台。
4. 新开一个视频页，关闭连播和循环，完整播放一次。主播放器每次触发 `ended` 时，Service Worker 会自动调用 `biliCoverage()`，在控制台打印按调用次数降序排列的完整 JSON。卡片预览视频结束不会触发导出。测试期间不要重建或重新加载扩展。

自动报告可能漏掉播放结束后才完成的异步保存。要包含这部分调用，保持视频页打开，等最后一次进度写入完成后，在同一控制台执行以下命令，查看前 30 项并复制完整 JSON。

```js
const report = await biliCoverage();
console.table(
  Object.entries(report)
    .slice(0, 30)
    .map(([fn, calls]) => ({ fn, calls }))
);
copy(JSON.stringify(report, null, 2));
```

自动和手动导出都读取截至此刻的累计值，重复读取不会清零。要重测，重新加载扩展并新开或刷新视频页。

## 如何读报告

- 键格式为 `[环境] TypeScript路径:行:列 函数名`，行列从 1 开始。值为进入函数体的次数，包括 0。匿名回调可按位置定位。相同源码在不同环境执行时分开计数。
- `[SW]` 对应 `background.js`，`[ISOLATED]` 对应 `content.js`，`[MAIN]` 对应 `player-manifest.js`。范围包括三个入口打包后保留的共享代码、所有匹配页面及后台任务。弹窗、独立扩展页、历史页 Worker 和站点自己的脚本不计入。
- 若控制台提示某个环境未收到快照，该环境的零值不可用。确认已在加载扩展后新开 `https://www.bilibili.com/video/*` 视频页。MAIN 运行在网页中，页面可能干扰它的计数。
- 插桩会增加运行开销，不宜据此推算未插桩版本的耗时。

## 采集与验证

esbuild 打包后，Istanbul 在三个入口各自的闭包内计数。ISOLATED 用同步事件读取 MAIN 计数数组，页面初始化、隐藏和退出时通过专用端口保存，导出时由 SW 主动拉取。SW 每 2 秒检查并保存变化的计数。独立 IndexedDB 按页面和 SW 实例覆盖累计快照，汇总时各实例只加一次。`storage.session` 在每轮初始化时写一次标记，可能额外触发一次存储变更监听。强制终止 SW 或页面崩溃可能丢失最近未保存的调用。

运行 `npm run test:coverage` 可使用独立 Playwright Chromium 和本地样本验证。`npm run build:dev` 会将 `dist/dev` 恢复为无插桩版本。监听模式、GitHub 和商店打包均不支持 `--coverage`。
