# MyTV 0.17.1 real C3 · 隔离真实 Chrome 端到端链路

[直连试点说明](README.md) · [真实直播探测](REAL_LIVE.md) · [真实来源阶段验收](../../docs/architecture/real-source-review.md)

## 1. 结论

- 本次仅新增 `scripts/direct-pilot/real_chain.py`、`real_chain_test.py`、`REAL_CHAIN.md`，未改 C1/C2 的控制面/播放器文件，未提交、推送或部署，未读取账号私密配置。
- 固定接口 `pilot / r1 / general`、频道 `live`、引擎 `mse`、格式 `hls`；仅处理与 `real_live.PRE_REGISTERED` 对齐的五个条目：`cgtn`、`cgtn_documentary`、`zhejiang_tv`、`zhejiang_intl`、`zhijiang_doc`。第六条（三沙卫视）不在本次范围。
- 每条目串行：独立 Node 控制面进程（`MYTV_PILOT_REAL_LIVE=<itemId>`、`MYTV_PILOT_CHANNELS=live`，argv 使用占位 `http://127.0.0.1:9999`，读取首行 `{port,cookie,csrf}`）→ 独立回环 HTTP 站点/页面 → 独立真实 Chrome 上下文。原有合成模式默认行为未改。
- 2026-12-30 在共享 `dev` 联调三轮：首轮 0/5 系 Cookie `sameSite` 规范化脚本误报且无实际泄露，第二轮 Cookie 修正后 5/5，第三轮按独立审查修正 quiet 全窗口与 Node 计数严格判据后 **5/5 `ok`**。离线测试增至 `36/36` 通过，新增三类判据负例。
- 第三轮严格复跑每条 8 秒内均出现首帧、稳态进度/有效窗口 ≥ 4.8 秒、实发请求 > 0，Node `GET /__pilot_counts` 的 before/after 均为 0，quiet 全窗口 `ledger_final.sent - ledger_8s.sent == 0`。
- 结果仅是当前桌面 Chrome、当前时间窗、本地隔离来源证据，不代表生产零中转现场验收、其他终端或长期稳定性。

## 2. 入口与依赖

```sh
# 离线测试（仅 127.0.0.1 回环，无外网、无 Chrome、无真实 Node；沙箱禁回环绑定时需按环境规则放行）
python3 scripts/direct-pilot/real_chain_test.py

# 仅列出五个预登记条目
python3 scripts/direct-pilot/real_chain.py --list

# 真实 Chrome 端到端（串行五条，每条 8 秒；运行时从现有来源文件解析地址）
python3 scripts/direct-pilot/real_chain.py
```

- 复用 `real_live.py` 的预登记表与 `_resolve_targets`/`_eligible_https_queryless` 筛选；复用 `real_browser.py` 的精确 HTTPS 目标校验、一次性公网 DNS 解析与 `--host-resolver-rules` 固定、`_classify_cdp_request` 外部请求策略、`_Ledger` 计数、`_sustained_progress`/`_decide_status` 判定与 Chrome 可执行路径探测。
- 不使用生产 Worker、D1、KV/R2、真实账号或外部代理；不新增真实地址。运行时样本、Origin、SHA-256 仅保存在内存与临时回环站点配置中，不进入报告。
- 依赖：仓库内 `node_modules/hls.js/dist/hls.min.js`、`scripts/direct-pilot/player.js`、`scripts/media-lab/playback-v2-lab.js`、`node`、Python Playwright 与真实 Chrome。

## 3. 链路结构

### 3.1 每条目的隔离组件

1. **Node 控制面**：`node scripts/direct-pilot/server.mjs http://127.0.0.1:9999`，使用仅含必要系统变量的最小环境（不继承 `MYTV_PILOT_MAX_CONCURRENT`、`PILOT_DEBUG`、云凭据等）；设置 `MYTV_PILOT_REAL_LIVE=<itemId>`、`MYTV_PILOT_CHANNELS=live`；首行校验 `{port,cookie,csrf}`；`/__pilot_counts` 仅由 Python 直连 `127.0.0.1:<port>` 读取。
2. **回环 HTTP 站点**：每个条目独立 `127.0.0.1` 临时端口；只提供静态页面/模块与三个精确 v2 POST 转发：
   - `/api/v2/playback/plans`
   - `/api/v2/playback/leases/renew`
   - `/api/v2/playback/leases/stop`
   转发保留 `Host`/`Origin`/`Cookie`/`X-CSRF-Token`，并附加 `x-pilot-origin: http://127.0.0.1:<site-port>`；其余 `/api/*`、`/p/`、`/__pilot_counts` 一律不转发（分别 404/410/404）。响应中的 `Set-Cookie` 若出现则重写为 `Path=/api/`。
3. **页面 Cookie**：站点页面响应设置 Node 会话 Cookie，属性为 `Path=/api/; HttpOnly; SameSite=Strict`；静态资源与媒体 Origin 不应收到该 Cookie。
4. **页面配置**：`window.__CHAIN_CONFIG__` 仅含 `{itemId, csrf, mediaOrigin, urlSha256}`；`urlSha256` 为当前样本完整 URL 的 UTF-8 SHA-256 小写十六进制，`mediaOrigin` 为当前样本精确 HTTPS Origin；完整 URL 不进入页面、配置脚本或报告。
5. **播放器**：`/chain.js` 按既有模块导入 `createPilotPlayer({ element, csrf, mediaOrigin, Hls, enabledChannels: ['live'], realLive: { itemId, urlSha256 } })`；页面只暴露 `play(itemId)`、`stop()`、只读状态快照与负例探针。
6. **真实 Chrome**：无头、全新上下文、`ignore_https_errors=False`、`service_workers="block"`、`bypass_csp=False`、`--no-proxy-server`、`--dns-prefetch-disable`、`--host-resolver-rules` 固定已核公网 IP；不伪造媒体请求头、不忽略外部证书、不跟随重定向、不携带凭据。

### 3.2 精确 CSP

```
default-src 'none'; script-src 'self'; connect-src 'self' <media-origin>;
media-src <media-origin> blob:; img-src data:; style-src 'none'; font-src 'none';
worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none';
form-action 'none'; frame-ancestors 'none'
```

`connect-src` 仅站点自身与当前样本 Origin；`media-src` 仅当前样本 Origin 与 MSE `blob:`，不含 `'self'`、通配符或跨源陷阱 Origin。

### 3.3 CDP 策略

- 本地：仅允许站点精确静态路径与三个 v2 POST；带查询/编码问号的本地地址、`/p/`、`/__pilot_counts` 与其他本地路径在请求阶段拦截。
- 外部：全部委托 `real_browser._classify_cdp_request`，仅允许当前 HTTPS 媒体 Origin 的 GET/OPTIONS、无 query、无 URL 凭据、无 Cookie/Authorization/Proxy-Authorization、非重定向目标；3xx 与重定向后续请求拦截并按策略计数。
- 响应阶段校验 `remoteIPAddress` 与固定公网 IP；统计响应状态、CORS、失败原因（仅固定错误码）和白名单请求类型。

## 4. 验收口径与检查项

每条目固定观测 8.0 秒，不提供降低时长的参数；门槛复用 `real_browser`：首帧后有效观察窗口与稳态媒体进度均 `>= 4.8s`（`0.6 × 8`），至少两次正常进度增量，实发请求 `> 0`，无致命/解码错误、无策略阻断、无 CORS 拒绝、无固定 IP 失配、无播放期 CSP 违规。

逐条检查项（全部为真才计通过）：

- `sample_eligible`：来源筛选、HTTPS、无 query、公网 DNS 固定。
- `playback_*`：首帧、稳态 ≥4.8s、有效窗口 ≥4.8s、实发 >0、`real_browser._decide_status == ok/playback_sustained`、无致命错误/策略阻断/CORS/固定 IP 失配/播放期 CSP 违规。
- `node_counts_zero`：直读 Node `GET /__pilot_counts`，before 与 after 必须均为已知且**分别等于 0**；未知或任意一次非 0 均不通过，delta 仅作展示。
- `authorization_plan_ok` / `lease_stop_ok`：浏览器 `plans` 与 `stop` 走同源 v2、带会话 Cookie 与 CSRF、Origin 与站点一致；`post_stop_renew_rejected` 在停租后用捕获的租约引用直接请求 renew 被拒绝（403/404/409）。
- `stop_quiet`：用 `page.wait_for_timeout` 派发 CDP 事件并等待 550ms+400ms，取状态后再等 50ms 排空 CDP 才冻结账本。`quiet_delta = ledger_final.sent - ledger_8s.sent`，从 8 秒快照起算全窗口（含停播调用与 550ms 空档）必须为 0，且停租成功、媒体已暂停。
- `legacy_proxy_site_410` / `legacy_proxy_browser_blocked`：站点 `/p/` 返回 410 不转发；浏览器侧发起 `/p/` 被 CDP 本地策略拦截。
- `counts_endpoint_blocked`：站点 `/__pilot_counts` 返回 404 且不含 attempts 字段。
- `anonymous_plan_rejected` / `csrf_missing_rejected`：无 Cookie 请求返回 401/403，有 Cookie 无 CSRF 返回 403，均无租约/目标/敏感串。
- `anonymous_media_no_credentials`：媒体请求无 Cookie/Authorization 凭据尝试，Cookie 不进入媒体 Origin，CORS 拒绝为 0。
- `redirect_probe_blocked`：页面请求站点 302 探针并跳转到已允许媒体 Origin 根路径，CDP 仍按重定向策略拦截；探针账本 `redirect_blocked >= 1`、`sent == 0`。
- `cross_origin_csp_blocked` / `cross_origin_api_rejected`：页面向另一回环陷阱 Origin 发起的 fetch 被 CSP 拦截且陷阱命中 0；带陷阱 `Origin` 的 v2 API 请求被 Node 以 `bad_origin` 拒绝。
- `cookie_path_api_only`：会话 Cookie 仅 `Path=/api/`、HttpOnly、SameSite=Strict；只发送到站点 API，不发送到站点根路径、静态资源或媒体 Origin。
- `csp_exact`：响应 CSP 与预期精确一致且无通配符/陷阱 Origin/危险指令。
- `page_config_no_full_url`：页面配置仅四个字段且不含完整样本地址/路径。
- `negative_responses_leak_free` / `no_page_errors`：负例响应体不含媒体 Origin/完整地址/主机/Cookie/CSRF/租约；报告经递归脱敏校验（无 URL、IPv4、长令牌值、Cookie 名）。

## 5. 轮次记录与判据修正

### 5.1 轮次摘要

| 轮次 | 判据与变更 | 汇总 | 结论 |
| --- | --- | --- | --- |
| 首轮 | Cookie `sameSite` 规范化修正前 | 0/5 | 155 项检查中仅每条 1 项 `cookie_path_api_only` 失败，脚本误报，无实际泄露 |
| 第二轮 | 修复 Cookie 规范化后，独立审查前判据 | 5/5 | 证明 Cookie 修正有效；审查随后发现 quiet 与 Node 计数两处假阳性风险 |
| 第三轮 | 修正 CDP 等待/冻结前排空/全窗口 quiet/Node 前后均 0 后严格复跑 | 5/5 | 每条 31 项全部通过，作为最终有效复验结论 |

### 5.2 首轮 0/5 Cookie 判据失败核实（仅补记，未为此重跑网络）

- **现象。** 首轮五条播放本身均达到首帧、稳态 ≥4.8s、实发 >0 等条件，但汇总 `passed=0`、`failed=5`。逐条 31 项共 155 项检查中，失败恰为每条 1 项 `cookie_path_api_only`，其余 150 项全部通过。
- **具体原因。** `cookie_scope` 曾用仅接受小写的 `safe_code` 规范化 Playwright 返回的 `cookie.sameSite`。浏览器实际值是 `Strict`，被正则拒绝后写成 `unknown`，随后判据比较 `sameSite == "Strict"` 失败。根因是本脚本报告/判据规范化错误，Cookie 设置与站点转发代码未报错。
- **有无实际泄露。** 无。首轮脱敏报告五条均显示 `installed_once=true`、`path=/api/`、`path_is_api=true`、`httpOnly=true`、`sent_to_site_api=true`、`sent_to_site_root=false`、`sent_to_media=false`；同时 `anonymous_media_no_credentials=true`、`negative_responses_leak_free=true`、`csp_exact=true`，无 Cookie/CSRF/URL/租约泄漏迹象。
- **修正证据。** `cookie_scope` 改为原样保留 `Strict`/`Lax`/`None` 并新增离线测试 `test_cookie_scope_preserves_same_site_case`。第二轮五条复跑均报告 `sameSite=Strict` 且 5/5 通过；站点 `Set-Cookie` 与媒体匿名策略未改动，确认首轮仅为脚本误报。

### 5.3 独立审查两处假阳性修正（第三轮前）

1. **quiet 全窗口与 CDP 派发**
   - 旧实现用 Python `time.sleep(0.55)` 与 `time.sleep(0.4)` 等待，阻塞同步 Playwright 事件循环，排队的 CDP Fetch/Network 事件未及时派发；冻结账本前也未排空。`quiet_delta` 只比较 550ms 之后两点，遗漏 8 秒快照到 550ms 之间（含停播调用）的实发。
   - 修正为 `page.wait_for_timeout(550)`、`page.wait_for_timeout(400)`，读取暂停状态后再 `page.wait_for_timeout(50)` 排空 CDP，随后才 `media_ledger.freeze()`。`quiet_delta = ledger_final.sent - ledger_8s.sent`，覆盖含 550ms 空档在内的全窗口；报告新增 `quiet_sent_8s` 与 `quiet_sent_final`。
   - 新增负例 `test_quiet_window_uses_full_span_and_rejects_pre_settle_request`（旧空档内多 1 条发送必须得到 delta=1、`stop_quiet=false`）与 `test_cdp_waits_use_playwright_and_drain_before_freeze`（禁止 `time.sleep`，校验排空早于冻结）。
2. **Node `/__pilot_counts` 必须前后均 0**
   - 旧实现只判断 `after - before == 0`，`before=after>0` 会假阳性通过。
   - 修正为 `evaluate_node_counts` 要求 `before == 0 and after == 0`，未知读数一律不通过。
   - 新增负例 `test_node_counts_requires_both_before_and_after_zero`，覆盖 `before=2, after=2, delta=0` 必须失败，以及 `0→1`、`1→0`、未知读数失败。

离线测试由 33 项增至 **36 项**，全部通过。

### 5.4 第三轮严格复跑结果（最终有效轮次）

环境：2026-12-30 共享 `dev`，桌面无头真实 Chrome + MSE/HLS，使用 C1/C2 已落地接口。五个条目串行，每个条目独立 Node 进程（占位 argv、`MYTV_PILOT_REAL_LIVE=<itemId>`、`MYTV_PILOT_CHANNELS=live`）、独立回环 HTTP 站点与独立 Chrome 上下文，每条观测 8 秒，未降低门槛。

| 条目 | 状态/原因 | 首帧 ms | 稳态 s | 有效窗口 s | 进度增量 | 实发 | manifest/variant/segment | Node before/after/delta | quiet 8s→final |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |
| `cgtn` | `ok / chain_playback_sustained` | 1266 | 6.696 | 6.741 | 69 | 3 | 1 / 0 / 2 | 0 / 0 / 0 | 3→3（0） |
| `cgtn_documentary` | `ok / chain_playback_sustained` | 979 | 6.979 | 7.024 | 71 | 9 | 1 / 3 / 5 | 0 / 0 / 0 | 9→9（0） |
| `zhejiang_tv` | `ok / chain_playback_sustained` | 869 | 7.085 | 7.134 | 72 | 4 | 1 / 0 / 3 | 0 / 0 / 0 | 4→4（0） |
| `zhejiang_intl` | `ok / chain_playback_sustained` | 737 | 7.222 | 7.268 | 74 | 4 | 1 / 0 / 3 | 0 / 0 / 0 | 4→4（0） |
| `zhijiang_doc` | `ok / chain_playback_sustained` | 1030 | 6.926 | 6.972 | 71 | 4 | 1 / 0 / 3 | 0 / 0 / 0 | 4→4（0） |

汇总：`ok=5`、`failed=0`；媒体 `sent=24`、`blocked=0`、`failed=0`、`cors_rejected=0`；`manifest=5`、`variant=3`、`segment=16`；固定 IP 校验命中 24、失配 0；稳态最低 6.696s、有效窗口最低 6.741s（门槛 4.8s）；五条 Node 读取均为 before=0、after=0；quiet 全窗口五条均为 0。

逐条共同通过的负例与隔离证据：

- 授权/停租：每条 `plans=1`、`stop=1` 成功；停租后 renew 均返回 `403 lease_invalid`；匿名 plans `401`、缺 CSRF `403 csrf_failed`，均无租约/目标泄漏。
- 旧代理：站点直连 `/p/` 均 `410 legacy_proxy_disabled` 且不转发；浏览器侧 `/p/` 探针被本地策略拦截；Node 计数未增加。
- 计数隔离：站点 `/__pilot_counts` 均 `404`；Node 直读均 before=0、after=0，不依赖 delta=0 推断。
- 重定向：每条探针账本记录 `redirect_blocked=1`、`sent=0`，站点记录 1 次 302，跳转请求未发出。
- 跨源：每条陷阱 Origin 命中 0、CSP `connect-src` 违规可见；跨源 v2 plans 均 `403 bad_origin`，`x-pilot-origin` 仍为站点 Origin。
- Cookie/CSP：每条 `Path=/api/`、HttpOnly、SameSite=Strict，未发往站点根/静态/媒体；CSP 头与精确预期一致，播放期 CSP 违规 0。
- 脱敏：报告经校验无完整 URL、Origin、主机/IP、Cookie/CSRF/租约/长令牌值；负例响应均 `leak_free=true`。

### 5.5 历史轮次逐条数值保留（仅供追溯，不替代第三轮严格结论）

| 轮次 | 条目 | 首帧 ms | 稳态 s | 有效窗口 s | 实发 | 当轮汇总 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| 首轮（Cookie 误报） | `cgtn` | 1253 | 6.703 | 6.749 | 3 | 0/5，`cookie.sameSite=unknown`，仅 `cookie_path_api_only` 失败 |
| 首轮（Cookie 误报） | `cgtn_documentary` | 828 | 6.442 | 7.173 | 11 | 同上 |
| 首轮（Cookie 误报） | `zhejiang_tv` | 1318 | 6.636 | 6.684 | 4 | 同上 |
| 首轮（Cookie 误报） | `zhejiang_intl` | 916 | 7.038 | 7.086 | 4 | 同上 |
| 首轮（Cookie 误报） | `zhijiang_doc` | 745 | 7.216 | 7.261 | 4 | 同上 |
| 第二轮（Cookie 修正后） | `cgtn` | 1003 | 6.955 | 6.999 | 3 | 5/5，`cookie.sameSite=Strict`，审查前判据 |
| 第二轮（Cookie 修正后） | `cgtn_documentary` | 852 | 6.981 | 7.152 | 9 | 同上 |
| 第二轮（Cookie 修正后） | `zhejiang_tv` | 1462 | 6.494 | 6.540 | 4 | 同上 |
| 第二轮（Cookie 修正后） | `zhejiang_intl` | 1941 | 6.015 | 6.060 | 4 | 同上 |
| 第二轮（Cookie 修正后） | `zhijiang_doc` | 1018 | 6.953 | 6.999 | 4 | 同上 |

首轮与第二轮报告未记录 `quiet_sent_8s`/`quiet_sent_final`，当时 Node 判据也尚未要求前后均 0；两轮历史只保留播放原始数值，严格结论以第三轮为准。

## 6. 缺口与未验证项

- 仅本地隔离、桌面无头 Chrome、MSE/HLS 与单次 8 秒窗口；未验证 Safari/iOS、Android Chrome、PWA 独立窗口、原生客户端或真实设备后台/切网恢复。
- 仅验证五条预登记直播样本；未覆盖第六条或其他来源，不据此扩大试点范围；未测 24 小时稳定性、码率自适应切换、弱网、DRM、字幕/多音轨、签名 URL 或需凭据来源。
- `urlSha256` 约定为样本完整 URL 的 UTF-8 SHA-256 小写 hex；本次与 C1/C2 的固定 pin 核验一致，若上游来源文件变化会按失败关闭，不自动放宽。
- Node `/__pilot_counts` 只覆盖其被替换的 `globalThis.fetch`；不覆盖 workerd/D1 内部 IPC、Python 进程或操作系统其他网络活动。媒体侧依赖 CDP 账本与浏览器事件交叉计数。
- 本地隔离结果不能替代生产环境云端零媒体流量监测；本次未改生产 Worker/ECS/Pages/D1，未做线上验收。
- 浏览器负例被 CDP/CSP 拦截时页面只能观察到通用 `TypeError`，报告中统一脱敏为 `playback_error`，不保留浏览器原始错误文本。
