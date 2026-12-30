# MyTV 0.17.1 VOD 传输失败分层诊断

## 结论

本次只在共享 `dev` 工作树做本地隔离诊断，未修改既有文件，未访问远程 MyTV 或云配置，未提交、推送或部署。

唯一一次真实诊断时间为 `2026-12-30T01:07:58Z`。按 `REAL_VOD.md` 的首轮结果，只选中传输失败的 4 个内置目录 `iq`、`md`、`hn`、`ik`，每个目标各发起 1 次匿名 HTTPS 元数据请求，共 4 次，重试 0 次。首轮返回 HTTP 403 的 `bd`、`lz` 未被选中，也没有被重试。

本次结果：

- `tcp`：2 个，均为 `tcp_connection_reset`，本机 OS errno 为 54（macOS `ECONNRESET`）。
- `json`：2 个，均为 `content_type_not_json`，在 JSON 响应门禁处失败。
- `dns`、`tls`、`http`：本次 4 个固定目标中均未出现对应结果码。
- 有效元数据载荷 0 份；目录行数、初筛命中数和授权待核验数均为“未观测”（`null`），不能解释为 0 或“无内容”。
- 媒体请求 0，浏览器探测 0；没有触发候选或媒体路径。

上述结果仅代表本次本机隔离网络样本，不等同于 Cloudflare Worker 出站环境或远程 MyTV 现场结果。

## 新增文件与范围

仅新增以下三个文件，未修改其他文件：

- `scripts/direct-pilot/vod_diagnosis.py`：固定四目标、单次、无重试的元数据分层诊断与脱敏 CLI。
- `scripts/direct-pilot/vod_diagnosis_test.py`：15 项离线单元测试。
- `scripts/direct-pilot/VOD_DIAGNOSIS.md`：范围、规则、脱敏结果、读取对比与缺口。

仓库内未写入真实地址、主机名、请求或响应头、原始第三方正文、目录条目名、媒体字节、凭据或 HAR。真实目标地址仍只在运行时从 `src/worker/lib/vod-builtins.ts` 派生。

## 运行方式

```sh
# 离线单测
PYTHONDONTWRITEBYTECODE=1 python3 scripts/direct-pilot/vod_diagnosis_test.py

# 默认干跑：零网络，仅核对固定目标和策略
PYTHONDONTWRITEBYTECODE=1 python3 scripts/direct-pilot/vod_diagnosis.py

# 唯一一次真实诊断（每个固定目标至多 1 次，无重试；不要重复运行）
python3 -B scripts/direct-pilot/vod_diagnosis.py --run-live --source-delay 1.2
```

CLI 不接受自定义来源键、URL、代理或媒体参数。目标由 `TARGET_SOURCES` 固定为 `iq`、`md`、`hn`、`ik`；首轮 HTTP 403 的 `bd`、`lz` 固定在排除名单中，无法通过命令行改选。默认干跑不会联网，真实运行只在显式传入 `--run-live` 时发生。

## 固定边界与复用

`vod_diagnosis.py` 复用 `real_vod.py` 的目录模型解析、匿名有界元数据读取、空漏斗和目录初筛逻辑：

- 仅允许内置目录的 HTTPS 地址；每次只发一个 `GET`，查询仍为 `ac=detail&pg=1`。
- 通过 `real_vod.fetch_metadata_json` 禁用环境代理、拒绝重定向和最终 URL 变化、使用系统默认 TLS 证书校验，并限制响应为 JSON 类、不超过 3 MiB。
- 请求不设置 User-Agent，不伪造浏览器头、Cookie、Authorization、Referer、Origin 或 Range；只由 `real_vod.py` 设置 `Accept: application/json`。底层运行时可能添加的默认头未抓取、未假设。
- 不导入 `real_browser`，不提供媒体探测函数，不访问媒体、播放清单或分片。
- 只有 HTTP 200、同 URL、JSON 类响应且含 `list` 数组时才进入本地目录统计；工具只计数并调用 `real_vod._evaluate_source` 的本地过滤，且不提供独立授权证据。即使命中初筛候选，也只记录待核验统计，不会自动调用媒体。
- 输出不保存地址、主机名、异常消息、响应头、正文、标题、媒体字节或 HAR；异常证据只保留次数、耗时、分类、阶段、错误码、OS errno 和安全异常类型名。

## 失败分类

实际分类严格落在 `dns`、`tcp`、`tls`、`http`、`json` 五类；成功载荷单列为 `ok`，本工具自身未预期异常单列为 `runtime`。

| 分类 | 细分结果码示例 | 含义 |
| --- | --- | --- |
| `dns` | `dns_name_not_found`、`dns_temporary_failure`、`dns_resolver_failure` | DNS 解析失败或临时失败 |
| `tcp` | `tcp_connection_refused`、`tcp_connection_reset`、`tcp_timeout`、`tcp_network_unreachable`、`tcp_host_unreachable` | TCP 连接、重置、超时或不可达 |
| `tls` | `tls_certificate_verification_failed`、`tls_handshake_or_protocol_failed` | 证书校验或 TLS 握手/协议失败 |
| `http` | `http_<状态码>`、`redirect_rejected` | HTTP 非 200 状态或被拒绝的重定向 |
| `json` | `content_type_not_json`、`json_invalid`、`json_not_utf8`、`payload_shape_invalid`、`response_too_large`、`media_playlist_rejected` | HTTP 响应进入 JSON 校验阶段后的类型、长度、编码、语法或载荷结构失败 |

每个结果同时保存 `stage`、规范化 `code`、`reported_code`、`attempts`、`elapsed_ms`、`os_errno`、`http_status` 和 `exception_type`，不保存原始异常文本。

## 实际运行结果

运行时间：`2026-12-30T01:07:58Z`。请求策略：固定四目标，顺序执行，源间等待 1.2 秒，每个目标至多 1 次，无重试。

| 源键 | 请求 | 分类 | 结果码 | 阶段 | 耗时（ms） | OS errno | 元数据载荷 | 媒体请求 |
| --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: |
| `iq` | 1 | `json` | `content_type_not_json` | `json` | 1628 | 无 | 未取得 | 0 |
| `md` | 1 | `tcp` | `tcp_connection_reset` | `tcp` | 321 | 54 | 未取得 | 0 |
| `hn` | 1 | `json` | `content_type_not_json` | `json` | 1084 | 无 | 未取得 | 0 |
| `ik` | 1 | `tcp` | `tcp_connection_reset` | `tcp` | 303 | 54 | 未取得 | 0 |

汇总：

- 请求次数：4；每目标 1；重试 0；`bd`、`lz` 请求 0。
- 分类计数：`dns=0`、`tcp=2`、`tls=0`、`http=0`、`json=2`、`ok=0`、`runtime=0`、`unknown=0`。这里的 0 仅表示四个固定目标本次未落入该分类。
- 有效元数据载荷：0 份；`rows_received`、`rows_initial_screen`、`initial_screen_candidates`、`rows_authorization_pending` 均为 `null`。
- 媒体请求：0；浏览器探测：0。

## Worker 与本地请求的只读对比

该对比只读取仓库内 `src/worker/routes/vod.ts`、`src/worker/lib/upstream.ts`、`src/worker/lib/vod-builtins.ts` 与 `scripts/direct-pilot/real_vod.py`，未调用远程 MyTV 或读取云环境配置。

| 项目 | Worker 元数据路径 | 本地诊断路径 | 影响 |
| --- | --- | --- | --- |
| 地址与查询 | 使用内置 HTTPS 基础地址，追加 `ac=detail&pg=1` | 同样从内置清单派生并追加 `ac=detail&pg=1` | 控制面 URL 形状一致 |
| 方法与重定向 | `GET`；`redirect: "manual"`，不跟随重定向 | `GET`；专用拒绝处理器，且校验最终 URL 与原 URL 相同 | 两者都不跟随跳转，但本地校验更显式 |
| 请求头 | `load()` 未显式传入请求头；运行时默认头不在源码中固定 | `real_vod.py` 只显式设置 `Accept: application/json`，不设置或伪造 UA | 线缆头未抓取，不能假定两者完全相同 |
| 响应约束 | 读取上限 3 MiB，解析 JSON 并要求 `list` 为数组；不单独检查 JSON MIME | 同样 3 MiB 与 `list` 数组要求，额外要求 JSON 类 Content-Type | 本地非 JSON MIME 会归入 `json` 阶段失败，Worker 可能直接尝试解析 |
| 超时 | `search` 4200 ms，`detail` 6500 ms，使用 AbortController | 默认 8000 ms，可配置但限制在 1–30 秒 | 相同的慢响应可能在两侧得到不同结果 |
| 代理与 TLS 栈 | 由 Cloudflare Worker 运行时和平台策略管理 | 本地 `ProxyHandler({})` 禁用环境代理，使用本机 Python/系统信任链校验证书 | 出口网络、DNS、TLS 栈和超时差异均可能导致结果不同 |
| 观测 | 记录源键、请求类型、耗时与异常类名，对外返回统一 502 | 记录上述脱敏分类证据，不落原始错误消息或响应正文 | 本地分类更细，但仍不能代表 Worker 现场 |
| 远端控制面 | 只读源码分析 | 不访问远程 MyTV 或云配置 | 不把本地结果外推为线上事实 |

因此，本地 `tcp_connection_reset` 或 `content_type_not_json` 只能说明本次本机隔离请求的失败位置，不能据此认定 Cloudflare Worker 也会得到相同结果，也不能据此推断来源没有内容或修改生产策略。

## 候选与媒体门禁

如果某个目标取得合法 JSON 载荷，脚本只复用现有目录过滤统计行数、初筛命中数、媒体地址形状通过数和独立授权待核验数。由于未提供独立授权证据，初筛候选不会进入 `selected_for_probe`，且本模块没有导入真实浏览器或媒体探测函数。实际本次 4 个目标均未取得元数据载荷，媒体请求和浏览器探测均为 0。

## 测试与静态检查

- `scripts/direct-pilot/vod_diagnosis_test.py`：15 项全部通过。覆盖固定四目标、首轮 403 排除、每目标一次且无重试、默认干跑零网络、CLI 禁止自定义来源或 URL、代理/跳转/TLS/响应上限策略、DNS/TCP/TLS/HTTP/JSON 细分、异常文本脱敏、有效载荷仅统计候选且不调用媒体、失败不写为数值 0。
- `scripts/direct-pilot/real_vod_test.py`：既有 33 项全部通过，确认复用接口未受影响。
- 默认干跑：`network_requests=0`，输出不含真实地址。
- 真实诊断：共 4 次元数据请求，重试 0，媒体 0，浏览器 0。
- 三个新增文件通过 `git diff --no-index --check /dev/null <file>` 空白检查。

## 缺口与未验证项

- 4 个目标均未取得元数据载荷，因此没有验证真实目录解析、候选统计或任何点播播放；查询失败不能解释为目录为空或数值 0。
- 首轮 HTTP 403 的 `bd`、`lz` 按约束未重试；其状态仍是首轮观察，不代表已恢复或永久失效。
- 本次只采样一次且本机网络栈与 Cloudflare Worker 不同，不能区分瞬时抖动、地区网络或来源侧长期策略，也不能把本地结果等同 Worker。
- `real_vod.MetadataRejected` 在 JSON 阶段只携带阶段和错误码，本次序列化证据中的 `http_status` 为该阶段的 `null`；该阶段在 `real_vod` 内部发生于 HTTP 状态检查之后，但未额外保存原始状态码或 Content-Type。
- 未访问媒体、未启动真实 Chrome、未做 CORS、编码、HLS 播放、拖动或断网验证；本次也没有命中目录候选。
- 未访问远程 MyTV、未读取云配置、未做云端出站监测，未提交、推送、合并或部署。
