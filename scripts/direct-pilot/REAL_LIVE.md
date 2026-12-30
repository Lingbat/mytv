# MyTV 0.17.1 real B1 · 隔离真实 Chrome 直播验证（加固版）

## 1. 结论

- 共享接口保持：`real_browser.probe(url, kind, seconds=8) -> dict`，`kind` 支持 `hls` / `audio` / `video`，`seconds` 接受 `1..30`（含 30，A4 可直接依赖）。
- 使用隔离真实 Chrome、干净上下文、本地只读安全页与仓库内本地 `hls.js`，直连匿名公开 HTTPS 来源；不代理、不跟随跳转、不忽略证书、不携带凭据、不访问账号私密配置。
- **最终加固版**严格执行公开匿名约束：入口和 CDP/HLS 子请求拒绝任何非空 query（含空值、前缀、编码 `%3F`/多级 `%253F`）；预解析只做一次，任一地址非公网或未知即失败关闭，并通过 `--host-resolver-rules` 将已核公网 IP 固定给 Chrome（保留原 host 与证书校验，不二次解析）；验收要求 `requests.sent > 0`、首帧/首音后 `effective_window_s` 与 `steady_delta_s` 均 `>= 整个观测的 60%` 且无 fatal。
- 对同一批预登记 6 个官方公开直播，用最终加固版执行**唯一一轮来源复验**（并发 1、每频道 8 秒）：**5/6 `ok`（`playback_sustained`）**，1 个 `policy_blocked / signed_url_forbidden`（三沙卫视：入口清单成功发出 1 条请求后，HLS 子资源携带非空 query，被严格规则在发出前拦截）。无 `partial`、`not_playable`、`network_untested`、`environment_unavailable` 或 `invalid_input`。
- 该轮与前两轮加固前结果（6/6 `ok`）的差异已单列在 [6.4](#64-最终加固版复验唯一一轮来源复验并发-1每频道-8-秒)，历史表保留在 [6.3](#63-加固前基线历史保留6-个预登记频道实测并发-1每频道-8-秒)。
- 本范围只做本地隔离验证，未提交、未推送、未部署，未改生产入口、账号、D1、Worker、Resolver 或私密配置；未保存或上传地址、媒体、HAR、Cookie 或第三方正文。公共仓库不新增真实地址，预登记仅存频道名，运行时读取现有来源文件。

## 2. 文件与范围

| 文件 | 作用 |
| --- | --- |
| `scripts/direct-pilot/real_browser.py` | 共享探测函数与统一脱敏结果；真实 Chrome 隔离页、CSP、CDP 请求/响应拦截、严格无 query、一次性公网 DNS 解析与 `host-resolver-rules` 固定、首帧/首音与整段窗口持续进度判定 |
| `scripts/direct-pilot/real_live.py` | 6 个预登记频道的低并发运行器；CLI 不接受 URL 或任意来源路径（本次未修改） |
| `scripts/direct-pilot/real_browser_test.py` | 无网络、无 Chrome 的离线判定测试；支持根目录 `python3 -m unittest` 独立导入 |
| `scripts/direct-pilot/REAL_LIVE.md` | 接口、边界、分轮实测结果与缺口；旧轮次保留不覆盖 |

## 3. 共享接口（A3/A4）

```python
import sys
sys.path.insert(0, "scripts/direct-pilot")
import real_browser

result = real_browser.probe(url, "hls", seconds=8)
```

统一结果始终包含：

- `status`：`ok` / `partial` / `not_playable` / `policy_blocked` / `network_untested` / `environment_unavailable` / `invalid_input`
- `reason`：固定脱敏类别，例如 `playback_sustained`、`no_sustained_progress`、`no_sent_requests`、`insufficient_observation_window`、`signed_url_forbidden`、`pinned_ip_mismatch`、`cors_unavailable`、`redirect_blocked`、`dns_virtual_ip`、`dns_unavailable`
- `duration_s` 与进度：`first_frame`、`first_frame_ms`、`first_audio`、`first_audio_ms`、`first_signal_kind`、`playing`、`sustained_progress`、`progress_delta_s`、`effective_window_s`、`min_effective_window_s`、`progress_ratio`、`progress_increments`、`discontinuities`
- 请求计数：`requests.total/sent/blocked/by_type/preflight/responses/statuses/failed/cors_rejected`
- 安全与来源类型：`page_origin_type=loopback_ephemeral_http`（浏览器未启动时为 `none`）、`policy.dns`、`policy.dns_pinned`、`policy.redirects_blocked`、`policy.private_network_blocked`、`policy.local_proxy_requests`、`policy.signed_url_forbidden_blocks`、`policy.pinned_ip_verified`、`policy.pinned_ip_mismatch`、`policy.csp_violations`
- 不包含 URL、主机名、IP 地址、响应正文、Header 值、HAR 或媒体字节。

### 3.1 判定规则（最终加固版）

- **入口与子请求严格无 query**：`https` 入口 URL 不得含任何 query（`?`、空值、任意键名、前缀形式、编码 `%3F`、多级 `%253F` 均拒绝，返回 `policy_blocked / signed_url_forbidden`）；CDP 请求阶段和本地 `GuardedLoader` 对每个 HLS 变体、分片、密钥、字幕及重定向目标重复检查，非空 query 在发出前拦截。不再依赖敏感键名黑名单。
- **仅公网已知 IP 与不二次解析**：首次探测对目标 host 只做一次 `getaddrinfo`，任一解析结果为 `198.18.0.0/15` 虚拟地址、私网/回环/链路本地/保留/非全球单播地址或无法解析时失败关闭；全部为公网时才得到 `pinned_ip`。Chrome 以 `--host-resolver-rules=EXCLUDE 127.0.0.1, MAP <host> <pinned_ip>, MAP * ~NOTFOUND` 和 `--dns-prefetch-disable` 启动；原 URL host、SNI 与证书校验保持不变（`ignore_https_errors=False`，不启用 `--ignore-certificate-errors`）。CDP `Network.responseReceived.remoteIPAddress` 可用时与 `pinned_ip` 比对，不一致记为 `pinned_ip_mismatch`。
- **有效实发请求**：`ok` 必须满足 `requests.sent > 0`；即使页面信号看似完整，`sent=0` 也只返回 `partial / no_sent_requests`。
- **整段观测 60% 门槛**：视频与 HLS 视频必须出现真实首帧 `requestVideoFrameCallback`；HLS 纯音频无画面时允许首音代理 `hls_audio_proxy`，渐进音频使用 `audio_progress`。首帧/首音后 `effective_window_s` 与稳态 `steady_delta_s` 均必须 `>= 0.60 * 整个观测秒数`（`min_effective_window_s` 即 `0.60 * seconds`：8 秒为 4.8，30 秒为 18.0），且至少 2 次正常增量、无 fatal 播放错误。**30 秒探测只在最后 1 秒播放（有效窗口 1.0s）不再通过，会返回 `partial / insufficient_observation_window`。**
- `steady_delta_s=0` 时绝不回退读取其他进度字段；大幅 `currentTime` 跳变作为 seek/跳时计入 `discontinuities`，不灌入稳态进度。
- fatal 判定覆盖 `fatal_error=true`、`hls_fatal` 非空、`media_error_code` 非空及 `hls_supported=false`；任一存在即不能通过。
- 区分真实不可播与网络未测：HTTP/CORS/TLS/解码/严格策略失败归 `not_playable` 或 `policy_blocked`；DNS 不可用、虚拟 IP、连接无响应归 `network_untested`；缺少 Chrome/Playwright/本地 `hls.js`/回环绑定归 `environment_unavailable`。

## 4. 隔离与安全边界

- 启动真实 Google Chrome（`channel=chrome` 或显式 `REAL_BROWSER_CHROME` 路径），每次探测独立干净上下文：`ignore_https_errors=False`、`service_workers="block"`、`bypass_csp=False`、无存储状态、无 Cookie、无权限。
- 关闭系统代理（`--no-proxy-server`）、DNS 预取（`--dns-prefetch-disable`）与后台联网/扩展；只允许匿名公开 HTTPS。
- `--host-resolver-rules` 固定目标已核公网 IP，并用 `MAP * ~NOTFOUND` 关闭其他主机名解析；仅 `EXCLUDE 127.0.0.1` 放行本地只读夹具 IP 字面量。Chrome 不进行二次 DNS 解析，也不会因固定 IP 改写 Host/SNI 或跳过证书校验。
- 本地页仅监听 `127.0.0.1` 临时端口，只提供 `/`、`/probe.js`、`/hls.min.js` 三个只读静态资源；任何本地代理路径请求（含带 query 的夹具路径）直接阻断并计数。
- CSP 仅允许目标精确 Origin：`default-src 'none'; script-src 'self'; connect-src <target-origin>; media-src <target-origin> blob:`；`blob:` 仅用于 MSE 本地媒体对象。
- CDP 在请求与响应阶段同时拦截：精确 Origin 相等、任何非空 query/编码问号、禁止重定向（含同源）、禁止 URL 用户信息与 `Cookie`/`Authorization`/`Proxy-Authorization`、禁止非 GET/OPTIONS、禁止私网与回环目标、禁止非目标主机；HLS 子请求先经 `GuardedLoader` 同规则前置拒绝。
- `fetch(..., credentials: "omit", mode: "cors", redirect: "manual", referrerPolicy: "no-referrer")` 与 `<video>/<audio crossorigin="anonymous">`，不伪造业务请求头（仅媒体分片使用标准 `Range` 请求头，由浏览器/hls.js 生成）。
- DNS/公网失败关闭分类：`198.18.0.0/15` 虚拟 IP 记为 `network_untested / dns_virtual_ip`；私网、非全球单播与保留地址记为 `policy_blocked`（`dns_private_ip_blocked` / `dns_non_global_ip`）；解析失败、空结果、超时或无法识别的地址记为 `network_untested`（`dns_unavailable` / `dns_timeout` / `dns_unknown_address`），均不会启动 Chrome 或发送媒体请求。不会为了通过测试关闭证书、私网或 Origin 检查。

## 5. 预登记与运行

- 预登记频道（运行时从 `src/data/default-source.m3u` 按精确频道名解析，取第一条 HTTPS 且无查询参数线路；文件内不保存真实地址）：
  CGTN、CGTN Documentary、浙江卫视、浙江国际、之江纪录、三沙卫视。
- 并发固定为 1，单频道默认观察 8 秒；CLI 只接受 `--seconds` 与 `--list`，不接受任意 URL；本任务未新增任何真实地址。

```sh
# 离线判定测试（无网络、无 Chrome）；支持从仓库根目录独立导入
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest scripts/direct-pilot/real_browser_test.py -v
PYTHONDONTWRITEBYTECODE=1 python3 scripts/direct-pilot/real_browser_test.py

# 只看预登记名称（不输出地址）
python3 scripts/direct-pilot/real_live.py --list

# 低并发真实 Chrome 实测，输出脱敏 JSON
PYTHONDONTWRITEBYTECODE=1 python3 scripts/direct-pilot/real_live.py --seconds 8
```

在受限沙箱中，本地回环绑定与外部匿名直连需要按工具规则申请本地执行权限；脚本本身只绑定 `127.0.0.1`、由真实 Chrome 直连目标，不代理、不访问云端探测服务。

## 6. 验证结果

### 6.1 离线判定测试（最终加固版）

`PYTHONDONTWRITEBYTECODE=1 python3 -m unittest scripts/direct-pilot/real_browser_test.py -v` 与脚本直跑：**16/16 通过**（无网络、无 Chrome），覆盖：

- HTTPS/用户信息/私网/本地名称/尾点 host 拒绝；
- 任意非空 query 拒绝（敏感键、普通键、空值、编码键、编码 `=`、单/多级 `%3F`），且入口拒绝发生在 DNS/Chrome 之前；
- `198.18.0.0/15` 虚拟 IP、私网、非全球单播、未知/非法地址、空结果与 DNS 异常失败关闭；混合公网+私网解析整体拒绝；多个公网地址确定性固定 IPv4；
- `--host-resolver-rules` 固定已核公网 IP、`EXCLUDE 127.0.0.1` 放行本地夹具、`MAP * ~NOTFOUND` 关闭其余 hostname；启动参数无 `--ignore-certificate-errors`，上下文 `ignore_https_errors=False`；
- `seconds=30` 接受、`30.01` 拒绝；30 秒只在最后 1 秒播放（有效窗口 1.0s）返回 `partial / insufficient_observation_window`；30 秒有效窗口/稳态进度均需 `>=18.0s`；
- 8 秒边界 `4.8s` 通过、`4.79s` 失败；`steady_delta_s=0` 不回退；`sent=0` 返回 `partial / no_sent_requests`；
- 首帧/首音缺失、fatal、HLS fatal、seek 跳时、HLS/渐进音频首音代理、CORS/TLS/HTTP/重定向/query/pin 失配/网络未测分类；
- CDP 请求分类器覆盖目标媒体 query、本地夹具 query、本地代理路径、重定向、凭据头/用户信息、未批准 Origin、方法限制。

并行模块回归（只读运行，不改其文件）：`real_audio_test.py` **26/26**、`real_vod_test.py` **33/33**。

### 6.2 加固前本地隔离夹具（历史保留）

> 以下为加固前记录的本地合成夹具结果，未用最终加固版重跑；仅保留为历史基线。

临时回环夹具 + 真实 Chrome（无外部来源）：

- HLS 视频：`ok / playback_sustained`，`first_signal_kind=video_frame`，进度比约 97.6%；
- HLS 纯音频：`ok / playback_sustained`，`first_signal_kind=hls_audio_proxy`，`hls_audio_only=true`，进度比 100%；
- 渐进音频：`ok / playback_sustained`，`first_signal_kind=audio_progress`，进度比约 99.8%；
- 缺匿名 CORS：`not_playable / cors_unavailable`，`cors_rejected=1`；
- 同源/跨源 302：`policy_blocked / redirect_blocked`，`redirects_blocked=1`，目标请求零跟随。

加固实施时的本地环境自检（无外网）：`MAP * ~NOTFOUND` 会同时将本地夹具 `http://127.0.0.1:<port>/` 解析为不存在，导致浏览器在页面加载前失败；加入 `EXCLUDE 127.0.0.1` 后本地夹具与映射目标均返回 200。相应候选预检出现 6/6 `environment_unavailable / probe_incomplete`、`sent=0`（未发出任何媒体请求，不构成来源结论），修正后执行 6.4 的最终来源复验。

### 6.3 加固前基线（历史保留）：6 个预登记频道实测（并发 1，每频道 8 秒）

> 以下两轮（均在最终加固前）均为 6/6 `ok`；下表为后一轮完整脱敏摘要，**保留不覆盖**。按最终加固规则，三沙卫视的子资源 query 会被拒绝，见 6.4 分轮差异。

全部频道满足 `playing=true`、`sustained_progress=true`、`hls_has_video=true`、`fatal_error=false`，`page_origin_type=loopback_ephemeral_http`，`policy.dns=public`。

| 频道 | 状态/原因 | 首帧 ms | 稳态进度/有效窗口 (比例) | 请求 sent/total | blocked / cors / failed / redirect | fatal |
| --- | --- | ---: | ---: | ---: | --- | --- |
| CGTN | `ok / playback_sustained` | 777 | 7.158 / 7.234 (98.9%) | 3 / 3 | 0 / 0 / 0 / 0 | false |
| CGTN Documentary | `ok / playback_sustained` | 782 | 7.151 / 7.231 (98.9%) | 12 / 12 | 0 / 0 / 0 / 0 | false |
| 浙江卫视 | `ok / playback_sustained` | 667 | 7.263 / 7.351 (98.8%) | 5 / 5 | 0 / 0 / 0 / 0 | false |
| 浙江国际 | `ok / playback_sustained` | 533 | 7.402 / 7.481 (98.9%) | 5 / 5 | 0 / 0 / 0 / 0 | false |
| 之江纪录 | `ok / playback_sustained` | 546 | 7.376 / 7.466 (98.8%) | 5 / 5 | 0 / 0 / 0 / 0 | false |
| 三沙卫视 | `ok / playback_sustained` | 663 | 7.263 / 7.350 (98.8%) | 7 / 7 | 0 / 0 / 0 / 0 | false |

汇总：`ok=6`，`partial=0`，`not_playable=0`，`policy_blocked=0`，`network_untested=0`，`environment_unavailable=0`；`blocked=0`、`cors_rejected=0`、`failed=0`、`redirects_blocked=0`。

### 6.4 最终加固版复验（唯一一轮来源复验，并发 1，每频道 8 秒）

在 `EXCLUDE 127.0.0.1` 修正后，用最终加固版对同一批 6 个预登记频道执行一轮本地隔离真实 Chrome 复验；未新增真实地址。

| 频道 | 状态/原因 | 首帧 ms | 稳态进度/有效窗口 (比例) | 请求 sent/total | blocked / signed_url_forbidden_blocks / cors / failed / redirect | dns_pinned / pinned_ip_verified / mismatch | fatal |
| --- | --- | ---: | ---: | ---: | --- | --- | --- |
| CGTN | `ok / playback_sustained` | 633 | 7.310 / 7.383 (99.0%) | 3 / 3 | 0 / 0 / 0 / 0 / 0 | true / 3 / 0 | false |
| CGTN Documentary | `ok / playback_sustained` | 765 | 7.167 / 7.250 (98.9%) | 10 / 10 | 0 / 0 / 0 / 0 / 0 | true / 10 / 0 | false |
| 浙江卫视 | `ok / playback_sustained` | 507 | 7.420 / 7.506 (98.9%) | 5 / 5 | 0 / 0 / 0 / 0 / 0 | true / 4 / 0 | false |
| 浙江国际 | `ok / playback_sustained` | 521 | 7.403 / 7.492 (98.8%) | 5 / 5 | 0 / 0 / 0 / 0 / 0 | true / 4 / 0 | false |
| 之江纪录 | `ok / playback_sustained` | 490 | 7.437 / 7.522 (98.9%) | 5 / 5 | 0 / 0 / 0 / 0 / 0 | true / 4 / 0 | false |
| 三沙卫视 | `policy_blocked / signed_url_forbidden` | — | 0.000 / 0.000 (0.0%) | 1 / 1 | 0 / 3 / 0 / 0 / 0 | true / 1 / 0 | true |

汇总：`ok=5`，`policy_blocked=1`（`signed_url_forbidden`），`partial=0`，`not_playable=0`，`network_untested=0`，`environment_unavailable=0`，`invalid_input=0`；合计 `sent=29`、`total=29`、`blocked=0`、`cors_rejected=0`、`failed=0`、`redirects_blocked=0`、`signed_url_forbidden_blocks=3`、`pinned_ip_verified=26`、`pinned_ip_mismatch=0`；6 个频道均 `dns=public`、`dns_pinned=true`、`page_origin_type=loopback_ephemeral_http`。5 个 `ok` 频道的首帧/首音有效窗口均 `>=4.8s`、稳态进度均 `>=4.8s`（整段 8 秒的 60%）、`min_effective_window_s=4.8`、`fatal_error=false`。

分轮差异（保留历史，不覆盖）：

- 加固前两轮：6/6 `ok`；最终加固版一轮：5/6 `ok` + 1 `policy_blocked / signed_url_forbidden`。
- 变化频道为三沙卫视：入口清单本身无 query 并成功实发 1 条（`sent=1/total=1`，远端 IP 固定校验 1 次通过）；随后 HLS 子资源携带非空 query，`GuardedLoader` 前置拒绝 3 次（`signed_url_forbidden_blocks=3`），未再发出子资源请求，无首帧并产生 HLS fatal，因此按严格策略归为 `policy_blocked`。加固前未检查 CDP/loader 子请求 query，故当时可播放；这是严格公开匿名收紧后的预期结果，不是网络不可播，也不应放宽或绕过。
- 其余 5 个频道仍可播，请求计数与首帧耗时因直播清单/网络实时波动与旧轮略有差异（例如 CGTN Documentary 由 12 条变为 10 条）；均通过最终规则且远端固定 IP 校验 0 失配。

## 7. 缺口与未验证项

- 本轮仅 `5/6 ok`；三沙卫视因 HLS 子资源 query 被严格策略拒绝，当前没有可用且合规的 queryless 预登记线路；按约束不能新增真实地址或放宽 query 规则。
- 仅验证当前时间窗内预登记 HLS 视频直播，不代表 24 小时稳定性、切网、弱网、码率切换或全部码率变体。
- `pinned_ip_verified` 仅统计 CDP 返回 `remoteIPAddress` 的响应；本轮命中 26 次、失配 0 次，但未对无该字段的响应单独计数。固定规则本身仍由 Chrome `--host-resolver-rules` 生效。
- HLS 纯音频首音代理仅用本地合成夹具验证；本次真实直播均为视频流，未测试真实无签名纯音频公开直播。
- 本地页 Origin 是临时回环 HTTP Origin，匿名 CORS 需要来源返回 `*` 或回显该 Origin；不能伪造正式站点 Origin，因此不覆盖“仅白名单正式站点”的来源差异。
- 未验证 Safari/iOS、Android Chrome、PWA 独立窗口、DRM、私密来源、签名 URL、SSO/Cookie 来源、第三方播放器 SDK 或原生终端。
- 未在生产环境监测云端媒体请求；本地隔离结果不能当作生产零中转现场验收。
- 公共仓库不新增真实地址；预登记仅存频道名，运行时读取现有来源文件。
