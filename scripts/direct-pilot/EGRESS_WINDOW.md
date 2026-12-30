# MyTV 0.17.2 G10 / G13 · 出站窗口流式门槛、观察边界与 HGHub 控制自检

[架构路线图](../../docs/architecture/roadmap.md) · [接口契约](../../docs/architecture/contracts.md) · [离线出站门禁](EGRESS_GATE.md)

## 1. 结论与边界

`egress_window.py` 是 0.17.2 G10 的本地窗口事件校验与门槛工具。它只消费脱敏的 `mytv.egress.v1` JSONL 事件，并提供一个只读的 Linux 本机 `/proc/net/dev` 字节差诊断命令。

- 默认关闭。仅当 `MYTV_EGRESS_WINDOW` 精确匹配 `/^w-[0-9a-f]{12}$/` 时启用，未设置、大小写不符、长度不符、带空白或换行都保持关闭。关闭时不读取输入、不输出事件 JSON。
- 离线、本地、只读。不发起外部请求，不启动浏览器或真实服务，不读取凭据、真实地址、私有配置或真实媒体，不调用 Git，不修改默认业务路径，也不提供任何自动代理回退。
- 通过只表示**输入事件**满足本工具的单窗口校验规则。它不证明观察点已全覆盖，不代表出站闭环完成、零媒体出站已被主体验证，也绝不构成上线或发布批准。当前仍处于 L1 离线准备，整体 NO-GO。
- G10 窗口校验工具仅涉及以下三个文件，不接入业务流量路径：
  - `scripts/direct-pilot/egress_window.py`
  - `scripts/direct-pilot/egress_window_test.py`
  - `scripts/direct-pilot/EGRESS_WINDOW.md`
- G13 仅在以下文件内为 HGHub 增加健康响应控制自检，不改变原业务响应，不提供代理回退：
  - `services/hghub/egress.go`
  - `services/hghub/main.go`
  - `services/hghub/egress_test.go`
  - `scripts/direct-pilot/EGRESS_WINDOW.md`

## 2. 统一单行事件格式

每条事件必须是一个单行 JSON 对象，只允许以下七个字段，固定顺序为：

```json
{"schema":"mytv.egress.v1","window":"w-0123456789ab","layer":"resolver","kind":"control","requests":1,"bytes":128,"blocked":0}
```

| 字段 | 约束 |
| --- | --- |
| `schema` | 精确等于 `mytv.egress.v1` |
| `window` | 精确匹配 `/^w-[0-9a-f]{12}$/`，且必须等于 `MYTV_EGRESS_WINDOW` |
| `layer` | 仅 `worker`、`lx_bridge`、`hghub_bridge`、`resolver`、`hghub` |
| `kind` | 仅 `media`、`control`、`unknown` |
| `requests` | 非负 JSON 整数，不接受布尔值、浮点数、字符串或负数 |
| `bytes` | 非负 JSON 整数或 `null`。响应体未完整读取、被取消、超时、异常或无法计量时，统一写 `null`，不能填部分字节或 0 |
| `blocked` | 非负 JSON 整数，不接受布尔值、浮点数、字符串或负数 |

只输出上述七个字段。任意额外字段、任意标签、嵌套对象、未登记枚举和重复键均拒绝。`url`、`uri`、`host`、`domain`、`path`、`query`、`headers`、`cookies`、`authorization`、`token`、`secret`、`body`、`payload`、`har`、`label`、`tag` 等敏感键名以固定原因码 `sensitive_field_forbidden` 拒绝。所有错误路径只输出固定原因码，不回显原始行、键名、键值、窗口值、路径或 JSON 文本。

## 3. 流式解析、自检与单窗口门槛

`summarize` 以有界分块逐行读取 JSONL，不一次载入整份输入，单行超过 4096 字节即拒绝。每行独立校验，不合格行不作为计数，也不会回显。

通过条件必须同时满足以下各项：

1. 只出现当前 `MYTV_EGRESS_WINDOW` 的窗口。其他窗口或混窗以 `window_mismatch` 拒绝，不能跨窗口合并。
2. 五个必需层 `worker`、`lx_bridge`、`hghub_bridge`、`resolver`、`hghub` 都至少有一条有效事件。缺失层以 `layer_missing` 拒绝，缺失层不会补零。
3. 没有非法字段、未知字段、敏感字段、类型错误、负数、重复键、超长行、空行或编码错误。
4. 没有 `kind = unknown`。出现即 `unknown_kind` 拒绝，未分类不能被当作控制或媒体流量。
5. 所有有效事件的 `bytes` 都是非负整数。出现 `null` 时，该层该分类聚合值保留 `null`，以 `bytes_unknown` 拒绝，绝不转成 0。同一分类中只要有一条 `null`，聚合字节数就是 `null`。
6. 所有 `kind = media` 的事件均为 `requests = 0` 且 `bytes = 0`。只要媒体请求数非零，包括零字节探测，或媒体字节数非零，即以 `cloud_media_egress` 拒绝。
7. **每一层都必须有成功的控制自检证据。** 该层 `kind = control` 的聚合 `requests > 0` 且 `bytes > 0`。全层只有 0 计数、仅 `blocked > 0`、仅有 `media` 零计数或仅有被阻止的尝试，都以 `counter_growth_unverified` 拒绝。控制自检不得由 `media` 或 `unknown` 事件承担，也不得把媒体计数混入控制自检。HGHub 当前只在既有鉴权通过且 `op = health` 正常完整写出时提供该自检，其他 Go 出站边界仍为 `unknown`，见第 9 节。
8. `blocked` 只按原值分层累计，允许大于 0，表示发包前被拒绝的尝试。它可以与成功的控制自检并存，但不能单独证明计数器增长。

通过时标准输出按固定层顺序与 `media`、`control`、`unknown` 顺序，输出**实际观察到**的分层分类聚合单行事件，每个仍是严格的七字段 `mytv.egress.v1`。没有观察到某分类时不额外生成全零记录，避免无证据补零。拒绝时标准输出为空，标准错误只输出排序后的固定原因码，退出码为 `1`。缺证、未分类、未完整计量和违例都不通过。

## 4. 各层观察范围与未采盲区

下面的范围来自当前并行实现的观察点。它用于说明窗口事件的来源边界，不是完整出站清单。任何未列入覆盖范围的出站都不能因为窗口输入通过而被推定为零或已闭环。

| 层 | 当前已接入的观察点 | 未采或不可推定的盲区 |
| --- | --- | --- |
| `worker` | 旧 `/p` 媒体代理中 `proxy.ts` 的 `fetchHppMedia` HTTP 跳、`ip-media.ts` 的 `requestMedia` HTTP 跳与 `fetchMedia` socket 跳。试点 `/api/v2` 控制响应体自检。 | `safe-fetch` 及其文本或样本读取、`hpp-net` DoH、`radio-health` 探活、D1、静态资源 `ASSETS`、其他 Worker 路由与这些调用点之外的 `fetch`。TCP/TLS 握手、重传与请求上传字节也不在响应体计量内。 |
| `lx_bridge` | 单个 `/v1/<已登记操作>` 处理器的上游 `vpc.fetch` 跳。按路由与响应类型分类，发包前拒绝记 `blocked`，完整读取响应体后记字节数。 | VPC 绑定内部网络、TLS 握手与重传、平台侧重试、运行时和日志输出等非业务路径。未完整读取、取消或异常时 `bytes` 为 `null`，窗口会拒绝。 |
| `hghub_bridge` | 单个 `/v1/<已登记操作>` 处理器的上游 `HGHUB_VPC.fetch` 跳。正常 JSON 控制响应对应 `control`，发包前校验拒绝记 `blocked`。 | 底层 VPC 隧道、TLS、重传与平台侧流量。异常、超时、重定向或提前取消导致未完整读取时 `bytes` 为 `null`，窗口会拒绝。 |
| `resolver` | LX 与 MusicFree 宿主 `fetch` 的已校验重定向调用、直接流探测、音频与 HLS 探测。校验、DNS 或重定向策略拒绝记 `blocked`。 | 进程或操作系统的其他网络活动、DNS/TLS 握手与重传、运行时非业务流量，以及未走这些调用点的其他进程活动。未完整读取统一写 `null`，不能视为 0。 |
| `hghub` | 仅在既有鉴权通过且 `op = health` 正常完整写出时，按 `ResponseWriter.Write` 实际写出的响应体字节发出 `control` 自检。DNS 查询、TLS 探测、媒体地址 DNS、插件宿主调用与运行时池验证等不透明边界继续发出 `unknown` 与 `bytes:null`。 | 仍没有可区分 Go 侧 `media` 与其他出站用途的分类计数，也没有除健康响应自检外的完整控制/媒体字节计量。其他 Go 出站路径与进程级网络未覆盖；出现任何 `unknown` 时窗口仍会以 `unknown_kind`、`bytes_unknown` 拒绝，不能声明媒体零出站或窗口合规。 |

ECS 主机的共享网卡统计不属于上述五层事件。它不能被用来补造 `hghub` 或 ECS 的媒体请求数、字节数或控制自检。

## 5. 使用方式与退出码

```sh
# 默认关闭：未设置或非法 MYTV_EGRESS_WINDOW 时不读输入、不输出 JSON，退出码 2
python3 scripts/direct-pilot/egress_window.py summarize --input events.jsonl

# 提供合规窗口后启用，输入可为文件或 -
MYTV_EGRESS_WINDOW=w-0123456789ab \
  python3 scripts/direct-pilot/egress_window.py summarize --input events.jsonl
python3 scripts/direct-pilot/egress_window.py summarize --input - < events.jsonl
```

| 退出码 | 含义 |
| --- | --- |
| `0` | 输入事件通过本工具窗口校验，stdout 为严格七字段聚合 JSONL。不是闭环或发布批准 |
| `1` | 拒绝，stdout 为空，stderr 为固定原因码 |
| `2` | 窗口未启用、输入不可读或命令行参数固定错误，无 JSON 输出 |

固定原因码包括 `egress_window_disabled`、`input_unavailable`、`invalid_arguments`、`line_too_long`、`invalid_encoding`、`empty_line`、`invalid_json`、`duplicate_field`、`invalid_number`、`event_not_object`、`field_missing`、`unexpected_field`、`sensitive_field_forbidden`、`schema_unsupported`、`window_invalid`、`window_mismatch`、`layer_invalid`、`kind_invalid`、`count_invalid`、`bytes_invalid`、`negative_count`、`evidence_missing`、`layer_missing`、`unknown_kind`、`bytes_unknown`、`cloud_media_egress`、`counter_growth_unverified`。

## 6. ECS 主机层只读采样

主机层仅支持在 Linux 上由命令本地读取固定路径 `/proc/net/dev` 两次，按接口计算接收与发送字节差后汇总：

```sh
MYTV_EGRESS_WINDOW=w-0123456789ab \
  python3 scripts/direct-pilot/egress_window.py sample-host --interval 1
```

- 不 SSH、不读取远端文件、不访问网络，也不接受任意文件路径。
- 成功时输出独立的固定字段诊断行 `{"schema":"mytv.egress-host-sample.v1","window":...,"rx_bytes":N,"tx_bytes":N,"elapsed_ms":N}`，不输出接口名。它是主机共享网卡诊断，不是 `mytv.egress.v1` 事件，不能写入五层事件聚合。
- 聚合包含全部接口，包括 loopback 和共享网卡。这些字节包含操作系统其他进程、控制面、TCP/TLS 重传和本地回环。它们不能推定媒体流量，不能证明某层零媒体，也不能用于补造 ECS 层的媒体请求、字节或控制自检。
- 接口集合在两次采样间变化、任一接口计数回退、非 Linux 或 `/proc/net/dev` 不可读时均拒绝并退出，不把未知或重置差压成 0。非 Linux 返回固定 `host_sample_unavailable`，退出码 `2`。
- 只有真实采集到独立的分层媒体计数器后，主机字节差才可作为旁证，且仍不能替代 ECS 媒体层证据。

## 7. 与 `egress_gate` 的兼容边界

本工具输出的是窗口原始或聚合计数，不直接充当 `egress_gate.py` 的完整 `mytv.egress-gate.v1` 证据包。仅做以下忠实映射：

| 本工具层 | `egress_gate` 云侧位置 | 说明 |
| --- | --- | --- |
| `worker` | `worker` | 原样计数，不补字段 |
| `lx_bridge` | `bridge` | 仅在两层均完整时与 `hghub_bridge` 合计为 Bridge 聚合 |
| `hghub_bridge` | `bridge` | 同上，不丢弃任一层 |
| `resolver` | `resolver` | 原样计数 |
| `hghub` | `hghub` | 原样计数；仅已鉴权且完整写出的 `op = health` 响应产生正向 `control` 自检，其他 Go 出站边界仍为 `unknown`，不能据自检证明零媒体 |
| `/proc/net/dev` 主机样本 | 不能填 `ecs` | 共享网卡无法归因媒体，缺独立证据时保持未知 |

`egress_gate` 仍要求的 `measurement`、`blocked.expected/unexpected`、`coverage`、`playback`、`client`、`legacy_control`、`rollback_drill` 等字段，本工具不会推断、默认填值或伪造。控制自检在窗口里只表现为各层正向 `control` 计数，也不会自动填成 `egress_gate` 的证据包。窗口通过仅表示输入事件通过本工具规则，不表示 `egress_gate` 整体通过，不表示观察点已闭环，也不允许据此发布。

## 8. 离线验证与本轮缺口

```sh
PYTHONDONTWRITEBYTECODE=1 python3 scripts/direct-pilot/egress_window_test.py
```

测试全程离线，不连接真实服务、账号、媒体或生产窗口。Python 单元测试覆盖窗口启停精确正则、严格七字段、单窗口与缺层、未知分类、`bytes:null`、聚合中混合 `null` 保持 `null`、非零媒体请求或字节、非法或负数或布尔或浮点计数、重复键、敏感字段与值不回显、超长或空行或非法编码或非法 JSON、有界流式读取、命令行退出码、`/proc/net/dev` 合成解析、计数回退或接口变化拒绝、默认关闭和非 Linux 不可用。静态检查确认 `egress_window.py` 不导入网络或子进程库。

负例回归特别覆盖以下情形：

- 五层只有 0 计数，不是有效自检。
- 五层只有 `blocked`，不是有效自检。
- 任一层缺少正向 `control` 请求或正字节数，整窗拒绝。
- 使用 `media` 计数或 `blocked` 计数替代控制自检，整窗拒绝。
- 一条事件 `bytes:null` 与完整事件混合，聚合仍为 `null` 并拒绝，不转成 0。
- 未分类 `unknown` 被拒绝，不被计为控制或媒体证据。

测试还用本地实际 Node 与 Go 生产者代码生成离线合成事件，再交给本消费者校验。Node 抽测覆盖 `lx_bridge`、`hghub_bridge`、`resolver` 与可用本地 esbuild 时的 `worker` 辅助模块。正常控制输出可被消费，被阻止的媒体尝试与媒体计数分开，未完整读取产生的 `bytes:null` 被拒绝，`unknown` 被拒绝。Go 抽测通过临时 `go test -overlay` 直接调用 `emitUnknownEgress`，确认其 `unknown` 与 `bytes:null` 输出被窗口拒绝，且不计为有效自检。G13 另在 `services/hghub/egress_test.go` 中用 `httptest` 调用真实 `service.ServeHTTP`，正例确认鉴权通过的 `POST /v1/health` 保持原状态、响应头与响应体并按实际写出字节发出 `control`；反例覆盖未鉴权、错误方法/路径/查询、非法或非空请求体、scoped/private 拒绝、非 health 成功操作、默认/非法窗口以及写入错误、部分写入和写满但报错，均不发出成功控制事件。抽测与单测均离线：抽测设置 `GOPROXY=off`、`GOSUMDB=off` 和 `GOTOOLCHAIN=local`，不启动服务、不访问网络、不改仓库文件。

未验证项包括真实 B 站或 ECS 出站、Linux 主机真实 `/proc/net/dev` 采样、真实账号授权、真实媒体播放、浏览器或设备直连、`egress_gate` 全量现场证据、回滚演练与授权发布评审。`safe-fetch`、`hpp-net` DoH、`radio-health`、D1、静态资源、其他 Worker 路由仍是未采盲区；Go 层除已鉴权且完整写出的 `op = health` 响应体字节外，DNS、TLS 探测、插件 host、媒体流及其他 Go 出站边界仍只记为 `unknown` 与 `bytes:null`，没有媒体分类或完整字节计量。任何合成测试或 Node/Go 离线抽测通过，都不能替代真实受控采集与授权发布评审，也不能把窗口合规表述为闭环完成或准许发布。

## 9. G13 HGHub 控制自检与限制

G13 只解决 HGHub 层“五层验收缺少正向 `control` 证据”的局部问题，不改变默认关闭和整体 NO-GO 结论。

- **触发位置。** 仅在既有鉴权已通过、`POST /v1/health` 的路径、查询、JSON 请求体与 scoped 拒绝等检查全部通过后，正常写出原有健康响应时触发。未鉴权、错误方法/路径/查询、非法或非空请求体、`space=private` 被拒、其他操作以及任何错误响应都不触发。
- **字节口径。** `requests = 1`、`blocked = 0`；`bytes` 取 `http.ResponseWriter.Write` 一次完整写出返回的响应体字节数（包含原 JSON 末尾换行），不包含请求行、请求头、响应头、TLS 或网络层开销。响应内容、状态码、`Content-Type` 与 `Cache-Control` 保持原样。
- **失败处理。** 构造响应失败、写入返回错误、仅部分写入或返回值不足完整响应体时，不发送 `control` 自检，不把失败计为成功；不改变该失败路径原有返回行为，也不额外伪造成功事件。
- **窗口开关。** 与 `egress_window.py` 保持一致：仅 `MYTV_EGRESS_WINDOW` 精确匹配 `/^w-[0-9a-f]{12}$/` 时输出；未设置、大小写不符、长度不符、带空白或换行均关闭。
- **保留未知。** 其他 Go 出站边界继续发 `kind = unknown`、`bytes = null`，不会因健康自检而变为已知或零媒体。若同一窗口出现任何 `unknown`，窗口校验仍会拒绝。
- **证明范围。** 该自检只证明 HGHub 控制面在健康响应写出路径上产生了可计量的正向控制字节，不能证明 HGHub 的媒体出站为零，不能补齐其他层、真实网络观测、`egress_gate` 全量证据或发布评审。当前仍为 L1 本地准备、未部署、未进行真实媒体验收，整体 NO-GO。
