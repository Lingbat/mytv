# MyTV 0.17.1 普通 MacCMS 真实点播隔离验证

## 结论

本次只做本地隔离验证，未改生产入口、未写远端配置、未提交、未推送、未部署。唯一一次内置源元数据采集结果为：6 个内置源各请求 1 次，得到 HTTP 200 的源 0 个、合法 JSON 元数据 0 份、可筛选条目 0 条；4 个源在传输层失败，2 个源返回 HTTP 403。因此没有产生任何 MacCMS 样本候选，也没有对 MacCMS 媒体地址发起浏览器请求。

本轮加固为纯离线修改与离线重评，未再访问任何外网。下方实际结果均为旧版采集样本，原始脱敏数字保持不变；旧版结果仅按新判定规则在本地重新计算，不冒充重新探测。

官方公开 HLS 测试视频对照单列执行（旧版采集样本）：第一次官方测试流在清单请求发出后因缺少浏览器 CORS 响应而无法验证播放；换用另一个允许匿名跨源的官方公开 HLS 测试资产，并在 A2 最终判定版本上复核后，隔离真实 Chrome 在 8 秒窗口内达到 `status=ok`、`sustained_progress=true`，首帧约 0.85 秒，稳定进度 7.087 秒、有效观测窗 7.164 秒（旧版比例 0.989，最小有效窗口 1.0 秒，97 次推进）；按本轮完整时长 60% 规则离线重评仍为通过，证明旧版采集时本机真实 Chrome + HLS 路径可用。该结果只证明隔离浏览器播放能力，不代表任何 MacCMS 来源可直接播放。

## 新增文件与范围

仅新增以下三个文件，不修改既有文件：

- `scripts/direct-pilot/real_vod.py`：有界元数据读取、初始筛选、独立授权门禁、脱敏探测调用与 CLI。
- `scripts/direct-pilot/real_vod_test.py`：离线单元测试（33 项）。
- `scripts/direct-pilot/REAL_VOD.md`：本说明与脱敏结果。

仓库内不保存本次真实地址、主机名、条目名、原始第三方正文、媒体字节或 HAR。内置源入口与媒体域名规则在运行时从 `src/worker/lib/vod-builtins.ts`、`src/worker/routes/vod.ts` 和 `src/worker/lib/vod-categories.ts` 派生；官方控制地址只通过运行时命令行参数传入，不写入源码、输出或文档。

## 运行方式

```sh
# 离线单测
PYTHONDONTWRITEBYTECODE=1 python3 scripts/direct-pilot/real_vod_test.py

# 默认干跑：零网络请求，只核对 6 个内置源与策略
python3 scripts/direct-pilot/real_vod.py

# 一次性真实元数据采集（每个内置源至多 1 次，无重试；不要重复跑同一验证窗口）
python3 scripts/direct-pilot/real_vod.py --run-live --source-delay 1.2 \
  --official-hls-url "$OFFICIAL_PUBLIC_HLS"

# 仅复核官方公开 HLS 控制地址，不再次访问任何内置源
python3 scripts/direct-pilot/real_vod.py --control-only \
  --official-hls-url "$OFFICIAL_PUBLIC_HLS"
```

`--run-live` 只在显式指定时联网；默认干跑不会发请求，也不会启动浏览器。`--control-only` 用于不重复元数据请求的单列控制探测。

本轮离线加固未执行 `--run-live` 或 `--control-only`，仅执行离线单测与默认干跑。

## 安全与分类规则

### 元数据请求

- 每个内置源最多 1 次匿名 HTTPS `GET`，默认源间间隔 1 秒，无自动重试。
- 禁用代理、拒绝重定向、使用系统默认证书校验，不忽略外部证书。
- 只发送内容协商 `Accept: application/json`，不携带 Cookie、Authorization、Referer、Origin、Range 或伪造浏览器头。
- 只接受 HTTP 200 且 `Content-Type` 为 JSON 类（`application/json`、`text/json` 或 `application/*+json`）的响应。
- 声明长度或流式读取超过 3 MiB 即拒绝；拒绝播放清单正文、非法 UTF-8、非法 JSON 与缺少 `list` 数组的载荷。
- 传输层错误细分为 `dns_error`、`connection_refused`、`connection_reset`、`timeout`、`tls_error`、`tls_verification_failed`、`network_error`；HTTP 错误记为 `http_<状态码>`，重定向拒绝记为 `redirect_rejected`。

### 初始筛选与独立授权门禁

- 目录条目先沿现有模型过滤：必需数字 ID 与名称、排除受限分类、复用 `vod-categories.ts` 的排除规则。
- 名称/分类/简介关键词只用于 `rows_initial_screen` 初筛，不能证明来源授权、版权状态或可再分发权限。
- 任何浏览器媒体请求前必须具备按精确 URL 提供的独立明确授权证据；证据由脚本外部调用方以内存映射传入，CLI 不提供“关键词授权”或任意授权开关。
- 无独立证据的初筛候选记为 `rows_authorization_pending`，不进入 `real_browser.probe`。本次真实运行没有提供这种独立证据，因此即使元数据可用也不会对 MacCMS 媒体发包。

### 媒体地址严格校验

- 仅接受 HTTPS；拒绝 userinfo、IP 字面量、非登记主机及主机后缀伪装。
- 主机必须匹配现有内置目录模型的媒体域名规则；空媒体域内置源保持失败关闭。
- 拒绝任何查询声明符或 fragment（包括空 `?` 和非空 query），即不接受签名或带参地址；路径须为 `.m3u8`。
- 端口仅允许默认 443；保留既有 `iq` 源显式端口例外以对齐现有目录模型。
- 脚本从不解析、抓取、代理或中转媒体 URL；只有具备独立授权证据的至多 3 条候选才会交给同目录 `real_browser.probe(url, "hls", seconds=8)` 由隔离真实 Chrome 直连。

### 官方控制地址校验

- 仅接受 HTTPS、无 userinfo、非 IP 字面量、默认 443 端口的主机地址。
- 拒绝任何查询声明符、非空 query 和 fragment，不再允许 `?quality=...` 一类带参控制地址。

### 浏览器探测状态映射

共享 `real_browser` 以真实 Chrome 直连并返回脱敏字典。当前 A2 版本支持最长 30 秒观测，稳定播放阈值为有效窗口内媒体时间进度 ≥60%，至少两次正常推进且无致命错误。本试点按要求使用 `seconds=8`。

| `real_browser` 状态 | 本脚本 `result_outcome` | 说明 |
| --- | --- | --- |
| `ok` 且 `sustained_progress=true`（如报告了请求数，`sent` 不得为 0） | `passed_sustained` | 仅此可记为持续播放通过 |
| `partial` | `partial` | 只有首帧/playing/ready 等非持续信号，不能算通过 |
| `policy_blocked` | `policy_blocked` | 严格策略命中（重定向、凭据、未批准 Origin、私网等） |
| `not_playable` | `failed` | 已到达来源但不能播放或停滞 |
| `network_untested` / `environment_unavailable` | `untested` | DNS/网络或本机环境在形成来源结论前阻断，未测而非失败 |
| `invalid_input` | `rejected` | 输入被拒 |

`playing`、`ready` 本身不算持续成功；`untested` 单列，不并入失败，也不并入成功。若 `real_browser` 模块缺失，结果记为 `untested`；若探测调用抛出异常且无法确认是否已发包，记为 `unknown`，不冒充失败或通过。

探测结果脱敏采用严格固定字段和枚举白名单：只保留固定顶层字段及 `requests`、`policy`、`media` 的固定子字段；字符串值必须命中状态、原因、类型、DNS/策略等枚举白名单，`hls_fatal` 仅保留固定枚举标记。任意自由文本和未知字段一律丢弃，包括 `cookies`、`targets`、`note`、`freeform`、`headers`、地址、标题和列表；不输出响应正文、Header、HAR 或媒体字节。

`_probe_outcome` 仅在以下条件同时满足时才判为 `passed_sustained`：`status=ok`、`requests.sent>0`、`first_frame=true`、无策略阻断计数、无 fatal 媒体错误、`effective_window_s` 与 `progress_delta_s` 均达到完整 `duration_s` 的 60%、且 `sustained_progress=true`。该阈值比 `real_browser` 内部按有效窗口计算的 60% 更严格；`playing/ready` 或旧式宽松字段不再构成通过依据。

## 历史实际结果（旧版采集，2026-12-29T17:25:46Z；本轮仅离线重评）

### 分类漏斗

| 阶段 | 合计 |
| --- | ---: |
| 内置源元数据请求 | 6 |
| 传输层失败（无 HTTP 响应） | 4 |
| 收到 HTTP 响应但非 200（`http_403`） | 2 |
| HTTP 200 | 0 |
| 合法 JSON | 0 |
| 合法 `list` 载荷 | 0 |
| 已考虑条目（最多前 40 条/源） | 0 |
| 基础字段合法 | 0 |
| 受限分类排除 | 0 |
| 既有目录策略排除 | 0 |
| 初筛命中 | 0 |
| 媒体地址严格校验通过 | 0 |
| 独立授权待核验 | 0 |
| 已授权且可探测 | 0 |
| 选中浏览器探测 | 0 |
| 实际发出的 MacCMS 媒体探测 | 0 |

按源脱敏结果：

| 源键 | 请求次数 | HTTP 200 | JSON/载荷 | 行数 | 初筛候选 | 授权待核验 | 授权通过 | 探测 | 结果码 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `iq` | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | `network_error` |
| `md` | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | `network_error` |
| `bd` | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | `http_403` |
| `hn` | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | `network_error` |
| `ik` | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | `network_error` |
| `lz` | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | `http_403` |

说明：本次运行未保留传输层细分码，4 个源统一记为 `network_error`；未对这些源重试。代码已为后续运行补充 DNS、连接拒绝/重置、超时与 TLS 细分。

离线重评：元数据漏斗原始数字不变；本轮新增的禁止查询参数与严格脱敏/判定规则不改变这次 0 候选、0 MacCMS 探测的结论。

### 官方公开 HLS 控制探测（单列，不进入 MacCMS 漏斗）

| 控制尝试 | 旧版状态 | 结果码 | 请求/响应 | 首帧 | 持续进度（旧版原始数字） | 本轮离线重评 | 说明 |
| --- | --- | --- | --- | ---: | ---: | --- | --- |
| 1 | `not_playable` | `failed`（`reason=cors_unavailable`） | 发出 1，2xx 0，CORS 拒绝 1 | 无 | 无 | `failed` | 官方测试流清单在浏览器 CORS 阶段被拒，不满足首帧与持续进度，仍不能用于播放通过判定 |
| 2 | `ok` | `passed_sustained`（`reason=playback_sustained`） | 发出 58，2xx 56，失败 2，CORS 拒绝 0，重定向 0 | 850 ms | 7.087 s / 有效窗口 7.164 s（旧版比例 98.9%），最小有效窗口 1.0 s，97 次推进 | `passed_sustained`（离线按原数字重评） | 完整观测量 8 s，60% 阈值为 4.8 s；有效窗口 7.164 s（占 8 s 的 89.55%）与稳态进度 7.087 s（占 8 s 的 88.59%）均达标，`sent=58>0`、首帧为真、无策略阻断、无 fatal、`sustained_progress=true`；`ready_state=4`；旧版采集时间 2026-12-29T17:28:51Z |

控制 2 的 58 次请求中 56 次 2xx、2 次失败且 0 次 CORS 拒绝，按旧版脱敏计数保留；没有据此推断失败或未计入响应的请求类型。该控制是旧版采集，观测窗口为 8 秒；本轮没有重新运行该控制探测，只保留原始数字按新规则离线重评。旧版 98.9% 是 `progress_delta_s / effective_window_s` 比例，新规则要求有效窗口和稳态进度分别达到完整时长的 60%，两者不可混同。

## 单元测试与静态检查

- `real_vod_test.py`：33 项全部通过。覆盖六个内置源解析、媒体域名特殊规则、空媒体域失败关闭、拒绝重定向/非 JSON/超限/清单正文、禁止代理与证书校验、严格 HTTPS/无 query 无 fragment/未登记域校验、目录集数解析、独立授权门禁、至多 3 条探测上限、状态映射、`playing/ready` 不算持续成功、探测结果固定字段与枚举白名单脱敏、丢弃 `cookies/targets/note/freeform` 和任意文本、完整时长 60% 阈值正反例（含 `sent=0`、无首帧、策略阻断、fatal、有效窗口或稳态进度不足、`sustained_progress=false`、旧式宽松字段）、控制 URL 禁止任何 query、控制探测不触发元数据请求。
- 默认干跑输出 6 个内置源、`network_requests=0`、`probe_calls=0`，不含真实地址。

## 缺口与未验证项

- 6 个内置源本次均未取得 200 JSON，因而没有验证真实 MacCMS 条目解析、真实媒体地址准入漏斗或真实 MacCMS HLS 播放；4 个传输失败源未重试，不能把失败当作数值 0 或“无内容”。
- 本轮为纯离线加固，未重新访问外网；控制和元数据结果均来自旧版采集的原始脱敏记录，仅按新规则重评。新阈值在后续真实探测中是否影响其他 HLS 样本，尚未在线验证。
- 未取得任何 MacCMS 内容的独立授权证据，本次未对任何 MacCMS 媒体地址发起请求；关键词初筛不构成授权或合法性结论。
- 官方控制只验证隔离真实 Chrome 对公开 CORS HLS 的 8 秒持续播放，不覆盖 MacCMS 来源的 CORS、鉴权、地域、编码、DRM、子资源跨域、字幕、音轨、拖动、续签、弱网或断网。
- 未验证 Safari/iOS、Android Chrome、PWA 独立窗口、原生播放器或后台恢复。
- 未做云端出站监测；本地脚本和隔离浏览器验证不能替代生产网络侧“云端媒体请求数为 0”的现场验收。
- 未执行提交、推送、合并、部署或生产配置变更。
