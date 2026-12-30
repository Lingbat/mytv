# MyTV 0.17.2 本地产品集成夹具

[直连试点说明](README.md) · [兼容矩阵](MATRIX.md) · [真实链路](REAL_CHAIN.md)

## 1. 结论与边界

`app_demo.py` 提供本地隔离、可运行的真实产品页集成夹具。它在 `127.0.0.1` 临时回环 HTTPS Origin 上通过 Playwright 加载仓库真实的 `public/index.html` 与 `public/assets/app.js`，不修改 `public/`、`src/` 或生产构建，不访问外部网络，不读取真实账号或私密配置，不提交、推送或部署。

夹具在真实 `app.js` 之后加载 ES 模块 `/scripts/direct-pilot/app-integration.js`，调用：

```js
mountAppPilot({ adminMatrix, directLive, mediaOrigin, csrf, Hls: window.Hls })
```

`--admin-matrix` 和 `--direct-live` 是两个独立开关且默认关闭。不带开关运行只加载真实页面和默认关闭状态。

## 2. 隔离、证书与接口

- 仅启动已安装 Google Chrome（`terminal_qa.py` 的安装版选择与 `BROWSER_BASE_ARGS`），不使用 bundled Chromium，不提供全局证书忽略参数。
- 临时回环证书只通过 `terminal_qa.py` 的 `_pinned_browser_args` 计算精确 SPKI，并传给 `--ignore-certificate-errors-spki-list`；上下文固定 `ignore_https_errors=False`。同时使用 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`，只允许回环解析。
- 站点、媒体和陷阱 Origin 复用 `PilotCluster` 的临时回环证书与合成资源。Chrome 158 的 Local Network Access 权限只授予临时站点 Origin，使真实 Chrome 能跨端口访问本地媒体；CORS、CSP、TLS 校验保持启用，非精确允许的 Origin 在路由层中止。
- Playwright 只拦截站点 Origin 的本地页面、脚本、同源业务 API 与固定身份 mock；媒体 Origin 不拦截，由真实 Chrome 直接加载本地合成 HTTPS `live-1`/`live-2`。
- 固定身份由夹具端配置为 `admin` 或 `user`，页面侧不能切换。管理员同源 `GET /api/admin/pilot-matrix` 返回 `matrix.MatrixApplication.payload("admin")`；普通用户固定返回 `403` 与 `admin_required`。
- v2 的 `/api/v2/playback/plans`、`/leases/renew`、`/leases/stop` 不模拟，透传到真实本地 Node 控制面（`demo.DemoBackend` / `qa.NodeBackend`，合成 `live` 频道、并发 2）。
- 直播复用真实 `#video-player` 和 `createPilotPlayer`，管理员入口按钮为 `#pilot-matrix-open`，直播按钮与提示为 `#pilot-live-1`、`#pilot-live-2`、`#pilot-stop`、`#pilot-retry`、`#pilot-status`。
- `/p/` 与 `/__pilot_counts` 在夹具路由层阻断；Service Worker 通过 `service_workers="block"` 禁用，`/sw.js` 返回 404。
- 媒体 Cookie 隔离、CSP 观察器、网络跟踪器、Node 出站计数和浏览器启动基础参数复用 `qa.py`、`demo.py`、`terminal_qa.py`。

## 3. 运行

```sh
python3 -B scripts/direct-pilot/app_demo.py --admin-matrix --direct-live
python3 -B scripts/direct-pilot/app_demo.py --admin-matrix
python3 -B scripts/direct-pilot/app_demo.py --direct-live
python3 -B scripts/direct-pilot/app_demo.py --smoke
```

- 手动模式默认无头关闭，打开安装版 Chrome 窗口；`--role user` 固定普通用户身份观察 403。
- `--smoke` 使用安装版 Chrome 无头执行完整联调：关闭、仅管理员矩阵、仅直播、双开、普通用户 403 mock（`user_403_mock`）、真实后台页面点击 `#pilot-matrix-open`。
- 管理员矩阵点击后直接断言 `#pilot-matrix-content` 可见、`#pilot-matrix-error-state` 隐藏、`#pilot-matrix-rows` 恰好 40 行，且未知行数、`data-unknown-count` 与“其中未知 N 个”文案一致。
- 直播流程逐段按本次账本增量验证 `live-1` 解码、切到 `live-2`、停止释放租约、静默、手动重播与再次停止。停播静默在点击前记录媒体账本快照，点击后等待停止并用 `page.wait_for_timeout` 完整派发，再要求新增媒体请求为 0。
- 离线复核：在 `live-2` 正在解码时切换 `context.set_offline(True)`，确认本地播放停止；恢复在线并等待后确认没有自动重播/新计划，再点击 `#pilot-retry` 完成手动重播、停租和静默检查。
- `--smoke` 要求 Node `/__pilot_counts` 的 `attempts` 初值和终值均已知且都为 0，不接受仅增量为 0；同时核对无外部/陷阱请求、无 `/p/` 或隐藏计数访问、无活跃 Service Worker、无页面错误/CSP 违规。

## 4. 截图与清理

- `--smoke` 将实际页面截图写到仓库外供主控查看，不入库：`/private/tmp/mytv-app-demo-live.png`（播放中的 `live-2`）、`/private/tmp/mytv-app-demo-admin-matrix.png`（管理员矩阵）、`/private/tmp/mytv-app-demo-both-admin.png`（双开后的后台矩阵）。
- 临时证书、合成媒体、Miniflare D1 与 Node 子进程在 `finally` 中关闭，`PilotCluster` 删除本次临时目录；被强制终止时可能留下临时文件，清理前先确认对应进程已退出。

## 5. 验证范围与缺口

- 已验证范围以 `python3 -B scripts/direct-pilot/app_demo.py --smoke` 当次输出为准；仅覆盖本机安装版 Chrome、临时回环 HTTPS、合成 `live-1/live-2` 与本地 Node v2。
- 不覆盖真实第三方来源、真实账号、生产 API、D1/Pages/ECS 部署、Safari/iOS、Android、PWA 独立窗口或真实弱网；合成媒体成功不等于线上匿名直连验收。
- 矩阵默认 TTL 24 小时，状态会随当前时钟和仓库既有证据记录变化；固定分母 40、管理员权限边界及 Node 初末零出站要求不变。
