# MyTV 0.17.1 A4 音乐与电台隔离来源验证

本报告记录本地隔离试点，不涉及生产变更、发布、部署、提交、账号私密配置或 LX/MusicFree 解析调用。仓库公开，媒体地址只在运行时从服务端源码或进程环境读入内存，不写入产品、测试输出或本报告。

## 1. 结论

- 当前生效的电台预登记队列为 4 个匿名 HTTPS 样本，覆盖 1 个 HLS 与 3 个渐进音频。R1 因既有服务端地址含非空 query，在收紧后的匿名入口规则下退出生效队列。
- 按最终验收规则离线重判已有完整 30 秒实测数字后，4 个生效样本中 1 个通过、3 个被策略阻断，通过率为 1/4。R4 记录为首音 5201 ms、`sent=1`、`status=ok`、稳定推进 24.82 s、有效窗口 24.832 s，两项均高于 30 秒总观察时长 60% 对应的 18 s 门槛。
- R2 为 HLS 子资源跨源策略阻断。R3、R5 在两轮完整 30 秒实播中先后表现为解码/媒体不兼容或重定向策略阻断，均不满足通过条件。短时源站路由变化会影响失败分类，不能把单轮结果外推为永久状态。
- 开放许可对照曲已核实为 CC0 音乐录音，单独使用 `source_kind=open-license-control` 标记，未冒充 LX 或 MusicFree。两轮 30 秒直连均以 `network_untested / timeout_no_response` 结束，未取得合格对照播放结果。原因是隔离 Chrome 直连在该网络窗口内没有收到 HTTP 响应。
- 现有 LX/MusicFree 的 `resolve` 与 `audio-info` 出站包含云端媒体读取或无法判型的插件请求。无法证明零探测，因此本验证链路完全不调用这些入口。

## 2. 新建文件与边界

本次只新增以下三个文件。

| 文件 | 作用 |
| --- | --- |
| `scripts/direct-pilot/real_audio.py` | 电台预登记解析、匿名入口校验、共享浏览器适配、脱敏投影、独立判定与报告输出 |
| `scripts/direct-pilot/real_audio_test.py` | 26 项离线单测，覆盖准入、脱敏、判定边界、负例、对照隔离和已有数字离线重判 |
| `scripts/direct-pilot/REAL_AUDIO.md` | 口径、来源依据、出站审查、分轮结果与缺口 |

未修改生产路由、Worker、Resolver、Bridge、插件宿主、清单、迁移或构建配置。未执行提交、推送、部署、云探测或媒体下载。

## 3. 匿名入口与预登记

入口准入要求如下。

- 仅允许 `https`，拒绝带用户名或密码的地址。
- 拒绝非 443 端口。
- 拒绝片段标识。
- 拒绝所有非空 query，包括看似无害的格式参数和签名类参数。`?` 空 query 标记也按严格入口拒绝。
- 拒绝回环、私网、内部域名后缀与 IP 字面量。
- 媒体请求仅由同目录共享 `real_browser.probe(url, kind, seconds=30)` 在隔离真实 Chrome 中发起。脚本自身不导入网络客户端，不设置自定义 Header、Cookie、Referer 或凭据，不放宽证书校验，不跟随到未准入 Origin。

原始流地址保留在既有服务端源码 `src/worker/lib/radio-builtin.ts`。`real_audio.py` 仅在运行时按 `sourceItemId` 读取入口对象并做准入校验，地址保存在进程内存中，不进入新文件、标准输出、报告、异常文本或日志。

| 别名 | sourceItemId | 公开电台 | 类型 | 生效状态 |
| --- | --- | --- | --- | --- |
| R1 | `ab9c3a36-0f56-4238-beb2-c7527793ca10` | 怀集音乐之声 | HLS | 已退出。既有服务端地址含非空 query，新规则下不再探测 |
| R2 | `669e8f46-5a39-4f5e-8f4a-0f1a4f0d7002` | CRI HIT FM 广州 | HLS | 生效 |
| R3 | `f3bc042d-938c-4e63-97c9-9e4ce8ed20b4` | 中广新闻网 | 渐进音频 | 生效 |
| R4 | `669e8f46-5a39-4f5e-8f4a-0f1a4f0d8005` | CAPITAL UK | 渐进音频 | 生效 |
| R5 | `669e8f46-5a39-4f5e-8f4a-0f1a4f0d8007` | Radio ICRT | 渐进音频 | 生效 |

## 4. 共享接口与判定口径

最终共享接口为 `real_browser.probe(url, kind, seconds=30)`。`kind` 使用 `hls` 或 `audio`。共享实现的最大窗口为 30 秒，返回脱敏字典，字段包含 `status`、`reason`、`duration_s`、`elapsed_s`、`first_audio`、`first_audio_ms`、`first_signal_kind`、`playing`、`steady_delta_s`/`progress_delta_s`、`effective_window_s`、`progress_ratio`、`progress_increments`、`discontinuities`、`requests`、`policy`、`media`。共享状态分类为 `ok`、`partial`、`not_playable`、`policy_blocked`、`network_untested`、`environment_unavailable`、`invalid_input`。

A4 的独立判定规则如下，不依赖共享返回的 `sustained_progress` 布尔标志。

| 条件 | 30 秒验证值 | 说明 |
| --- | --- | --- |
| 传输已发送 | `requests.sent > 0` | 零发送不能算播放 |
| 共享状态 | `status == ok` | 策略阻断、网络未测、部分播放均不通过 |
| 稳定推进下限 | `steady_delta_s >= 18.0` | 30 秒总观察时长的 60% |
| 有效窗口下限 | `effective_window_s >= 18.0` | 30 秒总观察时长的 60% |
| 完整观察 | `duration_s == 30` 且 `elapsed_s >= 29.0` | 完整窗口确已运行 |
| 致命错误 | `media.fatal_error == false` | 无致命播放错误 |

共享返回的 `sustained_progress` 仅记录为 `upstream_flag`，报告同时标记 `upstream_flag_trusted=false`。A4 在以下字段中分别呈现不同概念。

- `first_audio_proxy_event`：首音代理事件，来源可以是直接首音、HLS 音频代理或媒体元素 `playing` 事件。
- `transport`：实际已发送请求数与 `sent>0` 判定。
- `proxy_requests`：隔离页本地代理路径命中数，零观察与未观测分开记录。
- `sustained_progress`：按上表独立计算的窗口、稳定推进、有效窗口、致命错误与通过状态。

稳定错误分类写入每个结果的 `outcome_category`。主要类别包括 `ok`、`policy_blocked`、`source_cors_unavailable`、`source_incompatible_or_decode`、`network_unavailable`、`transport_not_sent`、`sustained_progress_criteria_not_met`、`started_without_sustained_progress` 和 `local_environment_or_dependency`。

### 负例覆盖

26 项离线测试明确覆盖以下负例与边界。

1. 最后 1 秒才起播。有效窗口为 1 秒、稳定推进为 1 秒，即使比例达到 1.0 且上游标志为真，也低于 18 秒门槛，判定为 `criteria_not_met`。
2. 所有非空 query。带 `?format=aac` 的普通参数、带 `?token=...` 的签名参数和单独空 `?` 标记均返回 `query_not_allowed`。
3. 策略阻断。即使指标达到通过水平且 `sent=1`，`policy_blocked` 仍优先判定为失败，例如重定向阻断。
4. 零发送。`status=ok` 且进度充足但 `sent=0` 时返回 `transport_not_sent`。
5. 上游标志不可信。上游标志为假但 `status=ok` 且两项进度达到 60% 时通过，上游标志为真但稳定推进为 17.9 秒时拒绝。
6. 地址与私密字段。脱敏测试证明 URL、主机名、Header、Cookie、正文、HAR 与未知字段均不进入报告。

## 5. LX/MusicFree 现有出站审查

审查对象是当前 `dev` 工作树中的现有实现，未修改这些文件。

| 位置 | 现状 | 对本验证的影响 |
| --- | --- | --- |
| `services/lx-resolver/server.mjs` 的 `resolve` 默认参数 | `verify` 默认值为 `true`，并通过 `resolveDo` 进入校验分支 | 直接调用 `resolve` 会触发云端直链校验 |
| 同文件 `probeStream` 与 `withRangeHeader` | 对直链发起 `GET` 并附加 `Range: bytes=0-4095`，同时附带平台 Referer 与 User-Agent | 属于明确云端媒体读取 |
| 同文件 `audio-info` | 先以 `verify: false` 取得地址，再无条件调用 `probeAudioSource` | 无法通过 `audio-info` 避免云端探测 |
| 同文件 `probeAudioSource` 与 HLS 清单读取 | 渐进音频发起 128 KiB Range 样本读取，HLS 分支读取主清单或媒体清单 | 清单读取同样计入云端媒体请求 |
| `services/lx-resolver/lx-host.mjs` 的 `hostFetch` | 插件可经白名单、DNS 检查与重定向校验后发起任意 GET，最多读取 4 MiB | 宿主无法区分目录 JSON 与媒体字节，插件可能在解析阶段自行探测媒体 |
| `services/lx-resolver/musicfree-host.mjs` 的 `hostFetch` 与 `axios` 适配 | 插件可发起任意 GET/HEAD 等方法，响应体上限同为 4 MiB，媒体类型不可判 | 即使 `resolve` 关闭校验，也不能证明插件自身没有媒体请求 |

因此本验证只把媒体地址直接交给隔离真实 Chrome。`real_audio.py` 不导入也不调用 Resolver、Bridge、Worker、`resolve`、`audio-info` 或任何插件宿主。报告固定记录 `lx_called=false`、`musicfree_called=false`、`audio_info_called=false`、`production_endpoints_called=false`、`production_requests=0`、`resolver_requests=0`。

## 6. 完整 30 秒实播轮次与差异

此前完成了两轮完整的 30 秒隔离 Chrome 实播。后续一轮在收到“避免不必要的重复实播”的指示后中止，未纳入证据集。最终结果按第 4 节规则对第二轮完整数字做离线重判，不再额外访问媒体。

| 轮次 | 记录时间 | 生效前样本集 | 通过 | 策略阻断 | 不可播放 | 观察 |
| --- | --- | --- | ---: | ---: | ---: | --- |
| 第一轮 | 2026-12-29T17:30:09Z | 历史 5 样本含 R1 | 1 | 1 | 3 | 类别分布为 `ok=1`、`policy_blocked=1`、`source_cors_unavailable=1`、`source_incompatible_or_decode=2` |
| 第二轮 | 2026-12-29T17:33:38Z | 历史 5 样本含 R1 | 1 | 3 | 1 | 类别分布为 `ok=1`、`policy_blocked=3`、`source_cors_unavailable=1` |

两轮的差异集中在 R3、R5 对应的渐进音频入口。它们在不同时间窗口分别落入媒体解码不兼容与重定向策略阻断，说明外部直播入口会变化。R4 在两轮均通过。R1 在两轮均为 HLS 清单 CORS 不兼容，现已因非空 query 退出生效队列。R2 在第二轮完整明细中为 HLS 子级清单跨源导致的 `policy_blocked / unapproved_origin`。开放许可对照在两轮均为 `network_untested / timeout_no_response`。

### 已有实测数字的离线重判

下表只使用第二轮完整 30 秒记录中的数值，经当前 `real_audio.py` 离线重判，未重跑媒体。第二轮的 `progress_delta_s` 等于共享实现记录的同一次稳定推进计时，A4 在报告中以 `steady_delta_s` 呈现。

| 样本 | sent | status / reason | steady_delta_s | effective_window_s | 上游标志处理 | 重判 | outcome_category |
| --- | ---: | --- | ---: | ---: | --- | --- | --- |
| R2 | 1 | `policy_blocked / unapproved_origin` | 0.0 | 0.0 | 记录为否，不参与信任 | 不通过 | `policy_blocked` |
| R3 | 1 | `policy_blocked / redirect_blocked` | 0.0 | 0.0 | 记录为否，不参与信任 | 不通过 | `policy_blocked` |
| R4 | 1 | `ok / playback_sustained` | 24.82 | 24.832 | 记录为真，但不作为门槛 | 通过 | `ok` |
| R5 | 1 | `policy_blocked / redirect_blocked` | 0.0 | 0.0 | 记录为否，不参与信任 | 不通过 | `policy_blocked` |
| CC0 对照 | 1 | `network_untested / timeout_no_response` | 0.0 | 0.0 | 记录为否，不参与信任 | 不通过 | `network_unavailable` |

R4 的其他实测记录为首音代理事件在 5201 ms 出现，类型为 `audio_progress`，`playing=true`，稳定推进增量 333 次，断点跳变 0 次，`elapsed_s=31.651`，观察时长 30 秒，未出现致命错误。生效队列的离线重判结果为 1/4 通过、3/4 策略阻断。

### 隔离与零代理观察

第二轮有效结果中，共享返回的 `policy.local_proxy_requests` 均为 0，未见页面自身请求本机代理路径。R4 与 CC0 对照的记录均为 `requests.sent=1`。R2 的跨源子清单、R3 与 R5 的重定向在共享层被阻断，没有回退到代理或其他未准入地址。

这些计数只证明隔离页面和共享浏览器的本地观察，不替代生产 Worker、Bridge、Resolver 或 ECS 的端到端流量抓取。

## 7. 开放许可音乐对照曲依据

开放许可对照与电台分组完全分开，报告标记 `source_kind=open-license-control`、`separate_from_radio_funnel=true`、`lx_or_musicfree=false`、`resolver_used=false`。

2026-12-29 通过公开媒体元数据接口核对了以下文件信息，未下载媒体到仓库。

| 项 | 核对结果 |
| --- | --- |
| 文件标题 | `Celli B 02.wav` |
| 来源 | Wikimedia Commons 文件元数据 |
| 创作者与内容 | Mozart 作品，Musopen 项目录音 |
| 时长与格式 | 约 82.814 秒，`audio/wav` |
| 许可 | `CC0`，使用条款为 Creative Commons Zero Public Domain Dedication |
| 仓库处理 | 只记录上述公开元数据，不保存或输出媒体地址 |

运行时地址仅通过 `MYTV_REAL_AUDIO_CONTROL_URL` 注入，许可通过 `MYTV_REAL_AUDIO_CONTROL_LICENSE=CC0-1.0` 注入，类型通过 `MYTV_REAL_AUDIO_CONTROL_KIND=audio` 注入。`real_audio.py` 只接受明确的开放许可标识，拒绝未知或保留所有权利的许可声明，并且只对匿名无 query HTTPS 入口调用共享探针。

两轮 30 秒实播结果均为 `network_untested / timeout_no_response`，`requests.sent=1`、HTTP 响应数为 0。由于没有取得首音或稳定推进，本次没有合格的开放许可对照播放结果。原因是当前网络下隔离 Chrome 对该媒体入口的直连未收到响应。未使用许可不清的音轨替代，也未将 LX/MusicFree 解析结果冒充开放许可对照。

## 8. 验证命令与测试结果

离线单测命令如下，结果 26 项全部通过。

```sh
python3 -B scripts/direct-pilot/real_audio_test.py
```

测试覆盖以下内容。

- 生效预登记数量在 3 至 5 之间，包含 HLS 与音频，实际服务端源码可离线读取且不暴露地址。
- 任意非空 query、签名键、空 query 标记、凭据、非 443 端口、非 HTTPS 与本地私网地址均被拒绝。
- 报告仅保留白名单字段，URL、主机名、Header、Cookie、正文、HAR 与未知字段不出现。
- 首音代理事件与持续进度分开判定，最后 1 秒起播与 17.9 秒推进等边界被拒绝。
- 上游 `sustained_progress` 标志不可信，`sent=0`、策略阻断、重定向阻断与跨源阻断不能通过。
- 对第二轮已有实测数字的离线重判结果与第 6 节一致。
- 编排过程注入假探针并拦截本机 socket 调用，证明 `real_audio.py` 自身不发起直连网络请求，也不导入 Resolver 客户端或调用任何解析路径。

并行共享依赖的离线单测同时通过，`real_browser_test.py` 为 8 项通过。共享实现最终支持 30 秒上限与 60% 稳定推进口径。最终一轮未再次实播，完全按用户指示以已有数字离线重判。

正式入口固定为 30 秒，不写结果文件，仅向标准输出打印脱敏 JSON。

```sh
python3 -B scripts/direct-pilot/real_audio.py --live
```

如需运行开放许可对照，由操作者在进程环境中提供第 7 节所列三个变量。命令输出与代码均不打印变量中的原始媒体地址。

## 9. 缺口与限制

1. 生效队列只有 R4 达到严格直连通过条件，覆盖率为 1/4。没有通过的 HLS 样本，R2 的子资源跨源阻断需要来源方提供同源或预先准入的清单与分片域。
2. R3、R5 在不同轮次出现解码不兼容与重定向阻断差异，说明直播源行为不稳定。当前结果只代表记录窗口，不应作为永久失败标签。
3. CC0 音乐对照的许可已核实，但当前网络下直连超时且没有 HTTP 响应，因此没有合格的开放许可对照播放结果。需要网络可达时另行验证，不能把许可合格等同于播放合格。
4. 最终共享版本新增的最小有效窗口字段与稳定测试已在本报告中用于规则核对。根据用户“无需额外重跑”的指示，最终证据采用既有完整 30 秒记录离线重判，没有用最终字段重新实播。
5. 本验证只覆盖本地隔离桌面 Chrome。未验证 Safari、iOS、Android、PWA 独立窗口、移动切网、长播、后台恢复或原生 HLS。
6. 本地页面统计到 `local_proxy_requests=0`，但没有采集 MyTV 生产云端流量，因此不宣称完成生产侧端到端零媒体请求验收。
