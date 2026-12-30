# MyTV 0.17.2 直连试点 Worker + D1 独立验收

## 目的与入口

该验收由 F5 独立维护，只新增以下两个文件：

- `scripts/direct-pilot/worker_acceptance.mjs`
- `scripts/direct-pilot/WORKER_ACCEPTANCE.md`

运行方式：

```sh
node scripts/direct-pilot/worker_acceptance.mjs
```

退出码含义：

- `0`：全部验收场景和零出站检查通过。
- `1`：已进入联调，至少一个场景失败。
- `2`：并行交付文件尚未齐备或临时 esbuild 无法完成，验收被阻塞。

## 真实性与隔离边界

- 临时用 `esbuild` 打包真实 `src/worker/index.ts` 与 `src/worker/index-pilot.ts`，并将产物作为内存 module 交给 Miniflare，避免系统临时目录路径影响模块解析；不依赖也不修改 `dist/` 或 `public/`。
- 每个 Miniflare 实例启动后先执行本地探活并确认返回合法 `Response`，才计入“Worker 成功启动”。若没有任何实例成功启动，零出站检查记为失败，避免把启动失败误报成零外联。
- 每个场景启动仅监听回环地址的 Miniflare，使用真实 `migrations/*.sql` 在临时 D1 中建库或升级。
- 会话通过真实 `/api/auth/setup`、`/api/admin/users`、`/api/auth/login`、`/api/auth/logout` 和管理员禁用接口产生、保存、撤销；未伪造鉴权旁路。
- 临时管理员密码、普通用户密码、初始化码、会话 Cookie、CSRF 和媒体地址只保存在进程内存，不输出到日志。
- Worker 的所有外部出站请求均由 Miniflare `outboundService` 拦截并计数；验收要求总出站次数为 `0`。场景不请求真实媒体或任何外部服务。
- 临时构建物、D1 持久化目录和测试数据在结束时删除。

## 覆盖矩阵

| 编号 | 场景 | 关键断言 |
| --- | --- | --- |
| W01 | 默认入口隔离 | 即使存在试点环境变量，默认 `index.ts` 的 `pilot-config`、`pilot-matrix` 和 v2 计划均为 `404`；既有会话、初始化状态接口与静态资源回退保持可用 |
| W02 | 双关与精确开关 | `MYTV_PILOT_MATRIX` 与 `MYTV_PILOT_LIVE` 均关闭时，管理员访问 `/api/admin/pilot-config` 为 `404`；仅 `'1'` 精确开启矩阵；矩阵与直播独立生效 |
| W03 | 管理员矩阵、egress 与鉴权 | 管理员 GET 保留原错误形状，未登录为 `401 unauthorized`、普通用户为 `403 forbidden`、管理员为 `200`；矩阵固定 `40` 行，直连与旧路径全部 `unknown`，无采样、无演示证据、无加载错误；根级 `egress` 快照为 `mytv.direct-egress.v1`，`networkLayer=not-observed`，未测 `mediaRequests` 与 `mediaBytes` 均为 `null` |
| W04 | 普通用户三路由契约 | 普通用户携带真实会话、有效 CSRF 和同源 Origin，调用 `plans`、`renew`、`stop` 三个 v2 路由均为 `403`、`version=2`、`provider_disabled`；其停租请求不能删除管理员租约 |
| W05 | CSRF、跨站与 v2 错误契约 | 管理员访问三路由时，缺 CSRF、错误 CSRF 和跨站 Origin 均为 `403`、`version=2`、`csrf_invalid`，且不能改变或删除租约；合法同源请求正常通过 |
| W06 | 真实直播计划生命周期 | 管理员完成签发、续租、停租；响应全部 `no-store`；配置摘要与计划地址摘要一致；租约表不包含媒体地址或原始会话凭据 |
| W07 | kill 紧急停签 | `MYTV_PILOT_KILL` 非精确 `'1'` 不生效；精确 `'1'` 阻断新计划与续租并返回 `version=2`、`503 strict_direct_unavailable`，不改变已有租约期限；停租仍允许清理租约 |
| W08 | 注销与禁号撤销 | 注销后旧会话访问旧租约续租、重签均为 `401`、`version=2`、`auth_required`，试点租约/幂等绑定被清理；重新登录后由主管理员禁用第二管理员，旧会话失效、续租和重签同样返回 `401 auth_required` 且试点租约/幂等绑定被清理 |
| W09 | 迁移升级 | 先应用 `0018` 及以前迁移，真实建立用户与会话，再应用 `0019+` 迁移；用户、会话和既有设置保留，新增租约表可用，旧会话仍可访问配置、矩阵并签发/停租 |
| W10 | 零外联 | 至少一个 Worker 实例成功启动（探活通过），且所有场景结束后 Worker 出站计数必须为 `0`；零启动时记为失败 |

## 结果解读与未覆盖项

- 该验收证明本地 Miniflare Worker、真实 D1 迁移、真实会话代码与试点路由的集成行为；它不替代云端 D1、B 站部署或生产配置核对。
- 该验收不使用真实媒体，也不验证浏览器播放、HLS 加载、Service Worker、CDN 缓存头生效情况或真实终端兼容性。这些项由客户端、浏览器与发布验收分别负责。
- 矩阵的生产视图按设计全部为未知，不能用 `40/40 unknown` 推导可用覆盖率；它只证明生产矩阵未混入本地演示证据和采样。
- 升级场景要求存在 `0019` 或更高编号的迁移来承载试点表结构；缺少后续迁移时验收会明确失败。
- 该脚本不执行 `scripts/build-pages.mjs`，也不检查 `dist/pages-pilot` 的打包产物；独立 Beta 构建仍由 F4 的构建验收覆盖。

## 最近一次执行

状态：通过。

- 命令：`node scripts/direct-pilot/worker_acceptance.mjs`
- 结果：`6/6` 通过，成功启动并探活 `8` 个 Worker 实例，Worker 出站 `0` 次。
- v2 拒绝契约：未登录调用三个 v2 路由均返回 `401`、`version=2`、`auth_required`；管理员缺 CSRF、错 CSRF 和跨站 Origin 调用三个路由均返回 `403`、`version=2`、`csrf_invalid`；普通用户携带有效 CSRF 调用三个路由均返回 `403`、`version=2`、`provider_disabled`，且管理员租约保持不变。
- 管理员 GET 契约：未登录 `pilot-config`/`pilot-matrix` 保留旧错误 `401 unauthorized`，普通用户保留旧错误 `403 forbidden`，响应不带 v2 版本包装；双关时管理员 `pilot-config` 保持 `404`。
- 矩阵 egress：根级 `egress` 为 `mytv.direct-egress.v1`、`scope=control-handler-only`、`networkLayer=not-observed`，未观测的 `mediaRequests` 与 `mediaBytes` 均严格为 `null`，快照不含媒体地址；矩阵仍为固定 40 行全未知。
- 撤销与升级：注销和管理员禁号后旧会话续租、重签均为 `401`、`version=2`、`auth_required`，对应 `pilot_leases` 与 `pilot_lease_requests` 已清空；`0018` 基线建立的 2 个用户和 2 个真实会话升级到 `0019` 后保持可用。
- 启动失败自检：在 Worker 未成功启动的历史夹具运行中，零出站检查已正确记为失败并显示“结果未知”；当前版本仅在实例探活返回合法响应后才计入启动数。
