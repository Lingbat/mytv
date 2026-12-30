# MyTV 0.17.2 正式试点后端桥接服务

[试点说明](README.md) · [Worker 验收](WORKER_ACCEPTANCE.md) · [正式页面 UI 验收](FORMAL_UI.md)

## 1. 范围与边界

`formal_server.mjs` 是正式编译页面联调使用的本地控制面后端，不是生产服务。它只做下面几件事：

- 直接读取已构建的 `dist/pages-pilot/_worker.js`，不重新打包 TypeScript、不调用 `server-entry.ts`、不注入旧夹具。
- 用 Miniflare 运行真实编译 Worker，挂载临时本地 D1，依次执行 `migrations/` 下全部迁移。
- 在临时 D1 中写入一个合成管理员和一条合成会话，使 `/api/me` 返回真实管理员身份与匹配的 CSRF。
- 显式启用管理员矩阵和唯一一个固定直播条目：`MYTV_PILOT_MATRIX="1"`、`MYTV_PILOT_LIVE="<itemId>"`；不启用紧急停签。
- 只绑定 `127.0.0.1` 的随机端口，向同机 Python 页面层转发 `/api/` 请求，并提供内部出站计数端点。

它不承载静态文件，不转发 `/p/`、`/sw.js` 或其他页面路由，不提供 mock API，不访问远端 D1、服务绑定、真实账号、外部网络或真实媒体。默认构建 `dist/pages`、`public/` 和原有 `/api/play` 业务不被修改。

## 2. 构建与启动

先构建一次独立试点产物，其他联调进程可直接复用：

```sh
node scripts/build-pages.mjs --beta --direct-pilot
```

启动方式：

```sh
node scripts/direct-pilot/formal_server.mjs <itemId>
```

`<itemId>` 必须命中编译后 Worker 中的固定直播白名单。脚本不维护第二份白名单，而是在启动阶段通过真实 `/api/admin/pilot-config` 确认 `adminMatrix=true` 且 `live.itemId`、固定媒体 Origin 和 URL 摘要都有效；未知条目会清理运行时并以退出码 `1` 结束。

成功启动后，进程标准输出的**第一行且仅这一行**为：

```json
{"port":12345,"cookie":"mytv_session=<临时值>","csrf":"<临时值>"}
```

- `cookie` 是 `name=value` 形式，仅用于父进程通过管道读取。
- 标准输出为终端（TTY）时服务拒绝启动；Cookie、CSRF、会话标识和媒体地址不会写入日志、标准错误、HTTP 错误体或测试输出。
- 启动失败只向标准错误写脱敏诊断，不输出 URL 或 Cookie。
- `SIGINT`、`SIGTERM` 和 `SIGHUP` 会先关闭本地 HTTP 服务，再释放 Miniflare、workerd 与临时 D1 目录。

## 3. 运行时组成

| 组件 | 行为 |
| --- | --- |
| 编译 Worker | 读取 `dist/pages-pilot/_worker.js` 原文并交给 Miniflare 的 `modules` 运行时执行；缺失或无效时直接失败，不自动构建 |
| 真实 D1 | 使用 Miniflare 本地 D1 和临时持久化目录；全部 `migrations/*.sql` 按顺序执行，包含 `0019_pilot_leases.sql` 与触发器 |
| 合成管理员 | 临时 D1 中只有合成用户 `formal-pilot-admin`（`role=admin`）和一条随机 32 字节令牌的会话；无真实密码、无真实用户数据 |
| 开关 | `MYTV_PILOT_MATRIX="1"`、`MYTV_PILOT_LIVE="<itemId>"`；`MYTV_PILOT_KILL` 不启用 |
| 静态绑定 | `ASSETS` 仅返回 404；本服务不转发页面静态请求 |
| 出站阻断 | Miniflare `outboundService` 拒绝 Worker 的一切外部 `fetch` 并累计 `attempts`；被拒绝请求不回显目标 URL |
| 隔离 | Miniflare 自身只监听回环随机端口；Node 对外服务只监听 `127.0.0.1:<随机端口>`；启动时不继承代理或云环境变量 |

## 4. 本地 HTTP 协议

### 4.1 `/__pilot_counts`

- 仅 `GET` 可用，其他方法返回 `405`。
- 直接由 Node 桥接层响应 `200` 和 `{ "attempts": <number> }`，带 `Cache-Control: no-store`。
- 请求不会转发给 Worker 或页面。除精确的 `/__pilot_counts` 外，其他包含 `__pilot_counts` 的路径（如 `/__pilot_counts/`、`/api/__pilot_counts`、`/api/__pilot_counts/`）一律在桥接层返回 `404`，避免计数通过代理暴露。

### 4.2 `/api/` 转发

- 只有以 `/api/` 开头的请求会转发给 `dist/pages-pilot/_worker.js`。`/`、`/p/`、`/sw.js`、`/api` 等路径由桥接层直接返回 `404`，不会接触 Worker。
- 每个转发请求必须携带 `x-pilot-origin`，值为页面回环 Origin，例如 `https://127.0.0.1:<页面端口>` 或 `http://localhost:<页面端口>`。允许 `127.0.0.1`、`localhost`、`::1` 和 `[::1]`，允许一个规范化尾斜杠；非回环主机、带路径/查询/凭据或非 `http(s)` 的值返回 `400 invalid_pilot_origin`。
- Worker 的请求 URL 由 `x-pilot-origin + 原请求路径与查询` 构造，并再次校验路径仍位于 `/api/`，阻断 `/api/../p/`、编码点段和反斜杠逃逸。
- 浏览器侧 `Origin`、`Cookie`、`X-CSRF-Token`、`Content-Type` 与 JSON 请求体原样保留；桥接层只移除 `x-pilot-origin`、`Host`、`Content-Length` 和逐跳头。跨站 `Origin` 由正式 Worker 的同源检查拒绝。
- `/api/me`、`/api/auth/*`、原有业务 API、`/api/admin/pilot-config`、`/api/admin/pilot-matrix` 以及三个 `/api/v2/playback/*` 路由全部由真实编译 Worker 和真实 D1 处理，不在桥接层写 mock 响应。
- 转发响应保留状态码、业务头与 `Set-Cookie`，不添加 CORS 允许头；请求/响应正文不打印。

## 5. Python 页面层职责

`formal_server.mjs` 只提供 `/api/` 后端。正式页面联调的其余隔离必须由 Python 侧完成：

- 使用 `dist/pages-pilot` 的正式静态文件、编译脚本和 CSP 响应头，不用 mock API。
- 启动真实 Chrome 时禁用 Service Worker，精确白名单页面 Origin，拦截 `/p/`、`/sw.js`、`/__pilot_counts*` 和旧夹具挂载路径。
- 将浏览器 `/api/` 请求转发到本服务的 `127.0.0.1:<port>`，保留 `Origin`、`Cookie`、`X-CSRF-Token`，附加 `x-pilot-origin: <页面回环 Origin>`。
- 读取 `GET /__pilot_counts` 只能由 Python 直连本服务，不能暴露给页面或浏览器网络。
- 对外部域名实施 DNS 与证书固定/拒绝策略，禁止真实媒体和任意外网请求。

## 6. 测试与已验证范围

```sh
node scripts/build-pages.mjs --beta --direct-pilot
node --test scripts/direct-pilot/formal_server_test.mjs
```

本机需要允许绑定回环端口；测试本身只访问 `127.0.0.1`，不访问外网。`formal_server_test.mjs` 覆盖：

- 回环 `x-pilot-origin` 的合法/非法值与 `/api` 目标逃逸拒绝；
- 出站阻断函数及真实 Miniflare `outboundService` 接线均返回 `503`、累计 `attempts` 且不回显目标；
- 从 `dist/pages-pilot/_worker.js` 启动正式服务，首行只含 `port/cookie/csrf`；
- `/api/me` 返回合成管理员与匹配 CSRF，`/api/auth/setup-status` 保持原有业务行为；
- `/api/admin/pilot-config` 与 `/api/admin/pilot-matrix` 由真实 Worker 返回，矩阵 40 行、管理员视图、初始 egress 快照与未知网络层口径正确；
- 未登录、缺/错 CSRF、跨站 Origin 均被拒绝；
- 正式编译 Worker 的普通用户隔离：独立临时 D1 写入管理员与普通用户真实会话，普通用户以有效 CSRF 访问 `/api/admin/pilot-config` 与 `/api/admin/pilot-matrix` 均返回 `403 forbidden`，访问计划、续租、停租均返回 `403 provider_disabled`，管理员租约保持不变且随后可由管理员正常停止；
- 固定直播计划签发、续租、停租和重复停租幂等，计划摘要与配置一致，矩阵 egress 控制面计数递增；真实登出保留 `Set-Cookie` 并撤销会话；
- 全程 `/__pilot_counts` 为 `0`，非法/无固定条目时启动失败且 stdout 无凭据、stderr 无 URL/Cookie。

## 7. 未覆盖与限制

- 本测试不启动 Chrome，不证明正式页面的 CSP、Service Worker 禁用、DNS/证书固定、静态资源或 `/p/` 页面层拦截；这些由 Python 正式页面联调单独验收。
- 不验证真实媒体播放、真实上游、零媒体字节流量或线上 Cloudflare Pages/D1 绑定；本服务仅证明本地编译 Worker 与本地 D1 的控制面行为。
- `/__pilot_counts` 只统计 Miniflare `outboundService` 中被拒绝的 Worker `fetch`，不覆盖 D1/IPC、操作系统其他进程或浏览器流量。
- 合成管理员与临时 D1 仅存在于单个进程生命周期，不能作为真实登录、权限迁移或持久化数据验收。普通用户权限用例由测试进程单独启动真实编译 Worker 与临时 D1，不改变 `formal_server.mjs` 仅注入合成管理员的运行模型。
