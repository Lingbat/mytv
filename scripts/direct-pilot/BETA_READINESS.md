# MyTV 0.17.2 E6 · B 站受控直连试点就绪评审

**当前决定：NO-GO。** 本次只做静态核对和离线门禁测试，没有执行 B 站试点、联网、部署、回滚、提交或真实账号验证。当前停在 L1 离线准备，不进入 L2 自愿试点。解除 NO-GO 前，必须完成第 5 节准入项并取得对应环境的明确授权。

依据为 [roadmap.md](../../docs/architecture/roadmap.md) 的 L0 至 L4、[contracts.md](../../docs/architecture/contracts.md) 的 `strict-direct` 契约、[operations.md](../../docs/architecture/operations.md) 的验收与回滚边界、[deploy-beta-runbook.md](../../docs/deploy-beta-runbook.md) 以及 [EGRESS_GATE.md](EGRESS_GATE.md)。

## 1. 基线与部署源码边界

- **仓库基线。** 当前分支为 `dev`，跟踪基线 `5785918`，`package.json` 版本为 `0.16.6.4`。工作树已有并行未提交改动，严格试点相关的 `src/worker/routes/playback-v2.ts`、租约与目录实现以及 `scripts/direct-pilot/` 仍为未跟踪文件，不能视为已进入可部署基线。
- **B 构建入口。** `npm run build:pages:beta` 依次执行 [prepare-beta-build.mjs](../../scripts/prepare-beta-build.mjs) 与 [build-pages.mjs](../../scripts/build-pages.mjs) 的 `--beta` 分支。前者核对 A/B 使用不同 D1，只有 Cloudflare Pages 的 `dev` 分支构建才把 beta 配置复制为根配置，本地 beta 构建只校验并保持根配置不变。
- **Pages 产物。** [build-pages.mjs](../../scripts/build-pages.mjs) 复制 `public/` 并把 [src/worker/index.ts](../../src/worker/index.ts) 打包为 `dist/pages/_worker.js`。当前 Worker 入口在播放路径上只引入 `playbackRoutes` 与 `proxyRoutes`，没有引入未跟踪的 v2 路由。`--beta` 会校验并注入已审核媒体主机清单到 `_headers` 的 `media-src` 与 `connect-src`，清单值不在本文重复记录。
- **B 配置与按键。** [wrangler.beta.jsonc](../../wrangler.beta.jsonc) 指向 beta Pages 输出、独立 beta D1 和 `HGHUB_BRIDGE`、`LX_RESOLVER` 两个服务绑定。根 [wrangler.jsonc](../../wrangler.jsonc) 属于 A 站，[deploy-beta-runbook.md](../../docs/deploy-beta-runbook.md) 明确禁止从仓库根目录直接部署 B，并记录自动部署仍关闭，恢复前需单独授权和生产构建验收。
- **Service Worker 与现有页面。** [public/sw.js](../../public/sw.js) 当前版本仍为 `0.16.6.4`，`/p/`、跨源、非 GET、带 `Authorization` 或 `Range` 的请求绕过缓存。现有页面默认仍经 `/api/play` 取得 `/p/` 地址，`--beta` 的 CSP 放行不会自动把现有页面切换到严格直连。
- **桥接与解析侧。** [LX Bridge 源码](../../deploy/lx-bridge/src/index.mjs) 与 [HGhub Bridge 源码](../../services/hghub/bridge/worker.mjs) 通过固定内部通道转发有界 JSON，拒绝重定向、非 JSON 和超限响应。Resolver 与 HGhub 的现有探测、外部插件宿主和出站边界见 [A2 基线](../../docs/architecture/baseline/A2-ecs-media-egress.md)。这些源码不能证明部署环境当前实际进程、绑定或策略。

## 2. 各层当前可采与缺少指标

下表“当前可采”只表示源码或本地隔离工具能产生相关记录，均不构成 B 站现场证据。严格窗口要求六层完整计数，缺一层即拒绝。

| 层 | 当前可采 | 严格窗口缺少的指标 |
| --- | --- | --- |
| Worker | D1 有 `usage_daily` 请求额度计数、`playback_leases` 活跃租约和 `audit_log`。`/api/health` 汇总客户端上报的线路尝试、成功与耗时。源码可识别旧 `/p/` 中继、清单改写、分片与 Range 转发及云端探测入口。 | 每窗口媒体请求数与字节数、发包前阻止计数、预期与意外阻止拆分、非媒体控制面自检增长、按入口穷尽的覆盖证据、窗口标识、构建与配置摘要、严格计划签发数。当前默认仍属 `legacy-proxy`。 |
| Bridge 聚合层 | 固定内部通道的 JSON 请求与响应、状态码、超时和拒绝路径可由本地测试验证。源码可证明正常路径不访问客户端可控 URL。 | 两个 Bridge Worker 的分层请求数与字节数、媒体零流量计数器、发包前阻止计数、控制面自检、窗口聚合、部署版本与哈希。仓库未实现持久计数器或指标导出。 |
| Resolver | 结构化日志包含 `http_request`、`resolve_success`、`audio_info_success`、失败事件、状态码与耗时。进程内有脚本成功失败统计。现有 `resolve verify=true` 与 `audio-info` 会读取媒体样本或清单。 | 每窗口按操作区分的出站媒体请求数与字节数、strict 发包前拒绝量、插件沙箱响应类型与目的地证据、可持久对账的计数、自检增长、窗口标识。现有日志不能证明云端零媒体。 |
| HGhub | `/v1/health` 返回健康与版本。缓存管理统计命中、未命中、条目数与元数据字节。Go 侧基线用注入测试覆盖 DNS 与 TLS 准入探测。 | 外部插件宿主进程的实际网络请求数、字节数、目的地与响应类型、媒体拦截计数、自检、每窗口汇总。仓库内没有宿主机二进制的出站证据。 |
| ECS 机器层 | 按部署设计与源码边界，Resolver 与 HGhub 属该层，仓库没有机器级采集实现，本次也未确认现场进程。 | 进程与端口清点、网卡或系统调用级请求数与字节数、DNS/TLS/HTTP 出站、发包前拒绝计数、采集覆盖、自检、采样丢弃、进程哈希和窗口边界。本次未读取私密部署配置，现场状态未知。 |
| 客户端 | 本地 Playwright 与合成媒体账本可采浏览器请求数、字节、来源归因、Cookie/Authorization 缺失、CSP、陷阱 Origin、首帧与持续播放。现有页面 [playback-baseline.js](../../public/assets/playback-baseline.js) 仅在内存汇总普通非私密播放的启动、首帧、卡顿和失败，不持久化也不上报网络。 | B 站真实页面在隔离真实 Chrome 中按窗口采集的 `media`、`direct`、`origin_observed`、`legacy_proxy`、`automatic_fallback` 请求数与字节，意外阻止数，真实源、真实权限、用户提示和回滚结果。 |

## 3. 对照、回滚与停试

### 3.1 旧路径对照

- 严格窗口与旧路径窗口必须使用不同 `window_id`，并保持 `environment = isolated`。旧路径只接受 `policy = legacy-proxy`，`claimed_strict = false`，禁止与严格窗口混算。
- 旧路径窗口需证明计数确实工作，`media.requests > 0`、`media.bytes > 0`，且 `client_received` 与 `media` 的请求数和字节完全相等。还要证明旧路径有独立开关，严格失败不会自动切到旧路径。
- 对照时固定来源版本、内容入口、设备族、播放内核和观测方式，分别记录首播、恢复、失败、未测、主动取消与预取弃用字节。合成样本、本地隔离和真实上游分别记账，旧路径覆盖、直连覆盖与未知占比按预定分母计算。

### 3.2 严格窗口门禁

[EGRESS_GATE.md](EGRESS_GATE.md) 与 [egress_gate.py](egress_gate.py) 定义固定 schema `mytv.egress-gate.v1`。证据只能含固定枚举、安全标记和非负整数，不接受地址、Header、Cookie、授权、正文、HAR 或未知字段。缺测和 `partial` 保持 `null` 并判为拒绝。

- 五层云侧 `worker`、`bridge`、`resolver`、`hghub`、`ecs` 的媒体请求数与字节数都必须为 0，包括零字节 HEAD、GET、Range、缓存、改写、转发、探测和预热。每层还要有控制面自检增长和至少一次受控拒绝路径验证。
- 客户端 `media`、`direct`、`origin_observed` 的请求数与字节数必须一致且大于 0，`legacy_proxy` 与意外阻止为 0。运行条件须声明真实 Chrome、隔离配置、匿名、仅获准公开匿名 HTTPS、TLS 校验开启、无自定义 Header、无 Cookie 或凭据、无未批准重定向。
- 本地 `pilot` 合成来源不会因门禁单测通过而成为 B 站证据。B 站严格窗口必须由获批来源、真实 B 站构建与六层现场计量共同产生。

### 3.3 回滚边界

1. 回滚前记录当前构建与进程摘要、契约版本、绑定、开关、已验证回滚版本和数据库兼容性。B Pages、Bridge、ECS、D1 的运行变更分别授权，数据库恢复单列，不由回滚默认执行。
2. 触发回滚后先关闭对应严格能力并停止签发新严格计划，`new_strict_plans_issued = 0`。客户端提示暂不可用或仅提供获准合法替代，禁止自动回退旧中继。
3. 按兼容顺序恢复已验证的应用、Worker、Bridge 或解析器版本，必要时撤销插件权限。回滚产物若默认代理，仍须保留独立网络禁转，`network_deny_retained = true`。
4. 使用拒绝探针证明请求在发包前被拦截，`attempts > 0` 且 `blocked_before_egress = attempts`。回滚后重新核对绑定、版本与哈希、SW 新旧缓存、拒绝路径、六层完整计数和用户提示。
5. 回滚后严格侧六层媒体请求与字节、客户端 `legacy_proxy` 与 `automatic_fallback` 都应为 0，`database_restore_performed = false`。上述边界目前在本地仅有合成测试，没有真实环境演练。

### 3.4 停试与暂停扩量条件

- **立即停该组。** 任一云侧发出媒体请求或传输媒体字节，包括只发 HEAD、Range 或零字节响应。任一隐藏旧代理回退、云端缓存或改写媒体、未批准重定向、私密或越权泄漏、A/B 绑定错配、未分类出站路径出现，均立即停止并保留脱敏证据。
- **立即判窗口无效。** 任一必需层缺测、`partial`、计数类型异常或负值、缺少控制面自检、自检未增长、拒绝探针未在发包前生效，或无法把流量归入唯一窗口。零读数在缺少覆盖证明时按未知处理。
- **暂停扩量并评审。** 控制面可用性、授权与解析时延、起播与恢复超出 [operations.md](../../docs/architecture/operations.md) 的初始目标，或出现失败率上升、队列累积、预算超限、遥测丢弃、采集覆盖不足、未知样本增加。初始目标包括控制面 30 天 99.5%、普通授权 p95 500 ms、依赖解析器 p95 2 s、合成源起播 p95 3 s。真实源尚缺基线时只报告观察值，不宣称达标。
- **单组阻断。** CORS、编解码、终端能力、权限或地区限制不满足时，只对该来源、终端或组返回明确不支持或未知，不扩大策略，不自动切回旧路径，也不把本地模拟替换成真机或真实权限结论。

## 4. 本地模拟账号与现有页面同真实权限的边界

| 项目 | 可以证明 | 不能证明 |
| --- | --- | --- |
| 本地 Playwright 与合成账号 | 临时 D1 中插入 `pilot-user` 合成用户和随机临时会话，可验证夹具页、显式开关、Cookie 不进入媒体、CSRF、租约、租约并发与客户端本地拒绝路径。临时口令和管理页只用于本地角色隔离演示。 | 真实 B 站登录与角色、真实私密授权、锁定或撤销、真实管理员操作、跨账号隔离、真实服务绑定和部署版本。模拟账号无权作为真实权限验收证据。 |
| 现有页面与本地组件 | 现有页面可验证当前 `/api/play` 到 `/p/` 行为、SW 绕过规则、页面内存播放基线和客户端线路健康上报。隔离 v2 夹具与矩阵页可验证协议、失败原因、替代操作和页面可访问性。 | 现有页面未接入未跟踪的 v2 路由，不能证明 B 站严格直连。矩阵页和基线聚合也不能证明真实上游、真实账号、Safari/iOS、Android 真机或生产零媒体流量。 |
| 真实权限与现场环境 | 只有在明确授权后，使用专用测试账号、真实 B 站角色与会话、适用的私密授权、撤销与跨账号负例，并由获准的现场计量产生窗口证据，才能签收该范围。 | 本次未读取账号或私密配置，未进行登录、授权、撤销和跨账号测试。历史本地公开来源报告也不能替代 B 站现场权限验收。 |

## 5. 放行前必须具备

- [ ] 已取得 B 站试点范围、参与者、发布与各服务变更的分别授权，并确认不影响 A 站。
- [ ] 可部署严格构建已包含 v2 路由与默认关闭的分组开关，旧路径与新路径有独立开关，严格失败禁止自动回退。beta 构建产物、绑定和版本已在获准环境核对。
- [ ] Worker、Bridge 聚合层、Resolver、HGhub 与 ECS 机器层均具备可对账的窗口计数、发包前阻止计数、控制面自检和覆盖说明，真实权限隔离与撤销可用。
- [ ] 获准公开匿名 HTTPS 来源已由隔离真实 Chrome 在 B 站完成持续播放，六层严格窗口与独立旧路径窗口均通过离线门禁，原始地址、凭据、正文、媒体和 HAR 未进入仓库或共享证据。
- [ ] 已完成隔离环境回滚演练，证明停签、禁止自动回退、网络禁转保留、拒绝探针、缓存版本、绑定与六层零流量。
- [ ] 终端与来源矩阵保留失败、不支持、未测与主动取消。Safari/iOS、Android 真机和真实权限未测时明确标为未知。

## 6. 本次离线自检与缺口

本次只新增本文件，已运行 `PYTHONDONTWRITEBYTECODE=1 python3 scripts/direct-pilot/egress_gate_test.py`，32 项离线测试通过。另检查本文件相对链接、脱敏模式与空白格式。测试证明门禁对合成证据和缺测的拒绝逻辑，不能产生任何 B 站现场指标。

当前缺口集中在可部署严格路由尚未进入跟踪基线、六层现场计量未建立、真实账号权限与撤销未验证、真实回滚未演练、真机矩阵不完整，以及本次按要求未联网和未读取私密部署配置导致线上状态未知。因此该试点继续保持 NO-GO。
