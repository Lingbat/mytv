# MyTV 0.17.1 真实来源隔离阶段验收

[路线图 §4–5](roadmap.md#4-从实验到替换旧代理) · [接口契约](contracts.md) · [直连试点说明](../../scripts/direct-pilot/README.md) · [本轮真实链路](../../scripts/direct-pilot/REAL_CHAIN.md) · [点播分层诊断](../../scripts/direct-pilot/VOD_DIAGNOSIS.md) · [直播离线策略](../../scripts/direct-pilot/LIVE_POLICY.md) · [音乐纯元数据](../../scripts/direct-pilot/MUSIC_METADATA.md) · [静态盘点](../../scripts/direct-pilot/SOURCE_INVENTORY.md) · [直播验证](../../scripts/direct-pilot/REAL_LIVE.md) · [点播验证](../../scripts/direct-pilot/REAL_VOD.md) · [音乐与电台验证](../../scripts/direct-pilot/REAL_AUDIO.md) · [受限来源评审](../../scripts/direct-pilot/RESTRICTED_SOURCES.md)

本验收汇总 `dev` 共享工作树 `5785918` 上 A2–A5 与本轮本地 v2 隔离链路（C3）的本地隔离证据，不改变任何基线、生产配置或默认行为。所有验证均未提交、推送、部署，未读取账号私密配置，公开仓库不新增真实媒体地址、凭据、第三方正文、媒体或 HAR。

## 1. 结论与证据边界

**结论。** 处置为暂停扩大，继续 L1 离线补齐，不进入 L2 B 站自愿试点、L3 扩大或 L4 退出旧路径。 首批真实来源证据只证明隔离桌面 Chrome 在固定时间窗内可以直连部分获准的公开匿名 HTTPS HLS/音频来源。点播内置目录未取得可用元数据，音乐解析链路未获准直连，HPP、HGhub 和私密来源均无可直接加入匿名直连的路径。本阶段不构成任何发布、上线或切换授权。

两项实验必须分开记账。

- **独立 Chrome 来源验证（A2–A5）** 使用本地只读安全页、干净 Chrome 上下文、禁止代理和重定向、正常校验证书、匿名请求。直接访问经预登记/准入检查的外部 HTTPS 来源。它不经过 Worker、HGHUB Bridge、LX Resolver 或 v2 `pilot` 控制面。
- **v2 合成实验（`scripts/direct-pilot`）** 只使用固定 `providerId=pilot`、`providerRevision=r1`、`scope=general` 与临时回环自签 HTTPS 合成媒体，验证租约、拒绝路径、播放器与隔离账本。它不证明真实来源兼容，也不能替代生产网络侧“云端媒体请求数与字节均为 0”的监测。

本轮另列**本地 v2 隔离链路（C3）**作为增量证据，与上述两项及旧轮次分开记账。它使用固定 `pilot / r1 / general`、本地回环站点和隔离真实 Chrome，直接访问获准的公开匿名 HTTPS 样本。详见第 4.4 节，第三轮为最终复验结论，但不构成生产验收。

**判定门槛与版本区分。** 本轮加固后的持续播放门槛要求完整观察时长 `T` 内，稳态媒体进度 `steady_delta_s >= 0.6T` 且有效观察窗口 `effective_window_s >= 0.6T`，同时已完成实际发送、出现首帧/首音、无策略阻断且无致命播放错误。直播加固前两轮、点播官方对照和音频第二轮记录均在门槛/严格规则加固前采集，验收只拿原始脱敏数字做离线复核，不冒充最终运行版本重新实播。直播随后在固定 DNS 后用最终加固版单独复验一轮，作为新的最终运行证据单列。网络未响应、策略阻断与未测分别记账，不能互相替代。

## 2. 来源 × 终端首批兼容矩阵

终端列按路线图 §4 的设备族与播放内核拆分。单元格只写已有证据，未覆盖项明确标为未测。受限组在匿名直连准入层即被阻断，不把“不可加入”写成终端失败。

| 来源 / 内容入口 | 桌面 Chrome · MSE/脚本 HLS（隔离 Web 页） | 桌面 Chrome · HTMLMedia 音频（隔离 Web 页） | Safari / iOS · 原生 HLS | Android Chrome / PWA 独立窗 | 原生客户端 / 官方播放器 |
| --- | --- | --- | --- | --- | --- |
| 直播 · 预登记公开 HLS | **最终加固版通过 5/6**。1 个因 HLS 子资源非空 query 被保守策略阻断，记为 `policy_blocked / signed_url_forbidden`（无证据证明一定是签名或永久不可播）。加固前 6/6 仅留作历史 | 未测。实播均为视频 HLS，纯音频仅合成夹具 | 未测 | 未测 | 未测 |
| 普通 MacCMS 点播 | 未测。6 个内置目录 0 个 HTTP 200，实际 MacCMS 媒体探测 0。官方公开 HLS 对照单列 | 未测 | 未测 | 未测 | 未测 |
| 音乐 · LX / MusicFree | **阻断解析链路**。`resolve` / `audio-info` 与插件宿主存在云端媒体读取或不可判型请求 | 阻断解析链路。开放许可 CC0 对照两次均 `network_untested` | 未测 | 未测 | 未测 |
| 电台 · 预登记 HLS / 渐进音频 | **阻断**。R2 HLS 子清单跨源。R1 因非空 query 退出 | **通过 1/3（R4）**。R3、R5 策略阻断 | 未测 | 未测 | 未测 |
| HPP | 阻断。插件可生成 URL/Header/参数，播放仍经 `/p/<token>` 云端抓取 | 阻断。同一媒体出站边界不满足 | 阻断 | 阻断 | 阻断 |
| HGhub | 阻断。`resolve` 允许 header hints/查询参数，插件宿主出站不可约束，H2/H3 CSP 与计划级 Origin 未闭环 | 阻断 | 阻断 | 阻断 | 阻断 |
| 私密来源 | 阻断。依赖 grant/PIN/服务端绑定，当前交付经云端代理且无 v2 撤销契约 | 阻断 | 阻断 | 阻断 | 阻断 |

### 2.1 状态与未测分母

| 对象 | 可核对分母 | 已测与结果 | 未测 / 排除与说明 |
| --- | ---: | --- | --- |
| 直播静态线路 | 578 条（431 个条目） | 固定 6 个预登记样本，最终加固版复验 5 个 `ok`、1 个 `policy_blocked`。加固前两轮 6/6 旧记录保留并按新门槛离线复核 | clean-shape 149 条（143 个条目）、query 待审 11 条、静态硬排除 418 条。149 条不等于已授权或已通过，578 条总体仍大量未测 |
| MacCMS 点播 | 6 个目录入口。媒体线路未知 | 元数据请求 6 次，4 个传输失败、2 个 HTTP 403、0 个 HTTP 200。MacCMS 媒体探测 0 | 0 个条目/候选不代表“无内容”，媒体线路、协议、CORS 与授权分母均未知 |
| 官方公开 HLS 对照（单列） | 1 个通过控制探测（另有 1 次 CORS 失败尝试） | 旧版采集 8 秒记录，首帧 850 ms、有效窗口 7.164 s、稳态进度 7.087 s（97 次推进），均超过 4.8 s。本轮按新门槛离线复核通过 | 只证明旧版采集的隔离浏览器 HLS 路径，不进入 MacCMS 漏斗，也不代表其他来源。本轮未重新联网探测 |
| 电台静态线路 | 21 条（21 个台） | 真实预登记原队列 5 个，**1 通过、3 策略阻断、1 因非空 query 退出**。生效队列不计退出项时为 1/4 | clean-shape 13 条（HLS 6、progressive 7）、query 待审 1 条、静态硬排除 7 条。原 5 样本不能冒充 21 条全量覆盖 |
| 音乐 | 0 个静态曲目。运行时曲目与线路分母未知 | 2 个协议族、10 个 Resolver 路径仅做静态/出站审查。CC0 开放许可对照两次 30 秒均为 `network_untested`，合格播放 0 | LX/MusicFree 未调用。0 个静态曲目不是来源总数为 0 |
| 受限来源（HPP / HGhub / 私密） | 匿名直连可准入样本 0 | 仅本地负例，非试点 provider、私密 scope/grant、凭据/Header/userinfo 被拒，零出站 | 未连接真实 HPP 插件、HGhub provider、HGhub Go 服务、Bridge 或私密来源。没有可计入通过率的真实媒体样本 |
| 跨终端 | 未预先登记统一组合分母 | 仅隔离桌面 Chrome 有真实来源样本 | Safari/iOS、Android Chrome、PWA 独立窗、原生客户端/官方播放器全部未测，不能计算覆盖率 |

**分母口径。** 可枚举静态媒体线路共 599 条（直播 578 + 电台 21），其中 clean-shape 162、query 待审 12、静态硬排除 425。另有 6 个点播目录入口，不能与媒体流混算。音乐无静态分母，点播媒体分母未知。首轮真实样本只覆盖极小且有选择性的子集，不据此报总体“可用覆盖率”。

## 3. 准入与停线理由

### 3.1 准入硬门槛

1. **授权与公开匿名。** 来源、入口、子清单、分片、密钥、字幕与重定向目标均经独立确认可公开匿名 HTTPS 直连。静态清单出现、关键词初筛或开放许可元数据都不替代逐来源授权。
2. **终端直连与零云端媒体动作。** 媒体 `GET/HEAD/Range`、预热、转码、改写、缓存和中继只能在终端。Worker、Bridge、Resolver、HGhub、插件宿主和后台任务不得触达媒体字节。DNS/地址治理可以辅助，但不能替代真实 Chrome 实播。
3. **严格请求与安全策略。** 默认校验证书，禁止代理、重定向、HTTP/混合内容、未准入 Origin/子资源域、userinfo、签名或未批准 query、自定义 Header、Cookie/Authorization 和伪造 Referer/Origin/User-Agent。
4. **v2 控制面约束。** 只接受服务端审核的精确 Origin 与短期 `strict-direct` 计划。客户端不能提交 URL、Header、Cookie、凭据、私密 scope 或扩大并发。失败、终端/格式不支持或开关关闭都必须明确拒绝，禁止回退 `/p/` 或云端探测。
5. **证据口径。** 通过必须同时满足新门槛与 `ok`。`partial`、`policy_blocked`、`not_playable`、`network_untested`、`environment_unavailable`、query 退出单列，缺监测记为未知。

### 3.2 立即停线条件

- 任一严格会话出现自有云端媒体请求或媒体传输字节，包括零字节 `HEAD`/`GET`/`Range` 探测。停止该组并保留脱敏证据。
- 出现未批准重定向、跨源子资源、混合内容、证书错误、HTTP 降级、凭据/自定义头依赖或签名 query 未评审。该组拒绝且不自动代理。
- 出现私密 grant、账号标识、播放令牌、签名地址或设备绑定泄漏，或跨账号/跨设备续租、越权访问。立即停止该组。
- 稳态进度或有效观察窗口任一项低于完整时长的 60%，或首帧/首音后停滞、策略阻断、致命错误。不得计入通过。
- 来源授权不明、分母未知、失败/性能超过预先批准预算，或未完成目标终端与监测盲区评审。不扩大、不切默认。
- 回滚不以自动切回旧中继实现。严格组关闭时停止新计划，并只提供明确不可用或经批准的合法替代。

## 4. 各来源阶段结论

### 4.1 直播与点播

- **直播。** 最终加固版在固定 DNS 后对同一批 6 个预登记频道复验一轮，结果 **5/6 `ok`**（`playback_sustained`）。1 个因入口清单成功后 HLS 子资源携带非空 query，被前置拦截 3 次并记 `policy_blocked / signed_url_forbidden`，无首帧、未继续发子资源请求。该结果仅是保守策略分类，无证据证明子资源 query 一定是签名，也不能据此断言永久不可播。5 个通过窗口的稳态进度 7.167–7.437 s、有效窗口 7.250–7.522 s，均超过 8 秒的 4.8 s 门槛。合计 `sent=29`、`signed_url_forbidden_blocks=3`、`pinned_ip_verified=26`、失配 0，其中 `pinned_ip_verified` 仅统计返回 `remoteIPAddress` 的 CDP 响应，未对无该字段的响应单独计数。加固前两轮 6/6 `ok` 是旧规则采集，原始数字按 60% 门槛离线复核也满足，但其中 1 个在新 query 规则下被阻断，不能作为最终通过数。该结果只覆盖固定 6 个样本，未验证 149 条 clean-shape、11 条 query、弱网、切网、长播或云侧零流量。
- **普通 MacCMS 点播。** 6 个内置目录各请求 1 次，4 个传输失败、2 个 HTTP 403，无 HTTP 200/JSON/list，因此 0 个 MacCMS 媒体候选、0 次 MacCMS 媒体探测。不能把未取得内容解释为无内容。目录解析、独立授权、真实媒体准入和 HLS 播放均未验证。单列官方公开 HLS 对照的通过只证明隔离 Chrome 路径可用。

### 4.2 音乐与电台

- **电台。** 保留原 5 样本分母，结果为 1 通过、3 策略阻断、1 因非空 query 退出。R4 在 30 秒窗口内首音 5201 ms、稳态推进 24.82 s、有效窗口 24.832 s，均超过 18 s 门槛。R2 因 HLS 子级清单跨源被阻断，R3、R5 在不同轮次出现解码不兼容或重定向阻断，说明实时源状态会变化。有效队列的 1/4 仅作补充，不能替代原 5 样本口径。后续第三轮在避免重复实播的指示后中止，未纳入证据集，不计通过、失败或未测。
- **音乐。** 开放许可 CC0 对照的许可元数据已核对，但两轮 30 秒直连均 `network_untested / timeout_no_response`（发出 1、HTTP 响应 0），没有合格音乐播放结果。现有 LX/MusicFree 的 `resolve` 默认校验、`probeStream` Range 读取、`audio-info` 无条件探测及插件宿主通用 GET 均与零云端媒体动作冲突，因此完全未调用，`lx_called`、`musicfree_called`、`audio_info_called` 均为 false，生产/Resolver 请求计数均为 0（本机隔离观察）。

### 4.3 HPP、HGhub 与私密来源

- **HPP 无准入路径。** 客户端沙箱可生成 URL/Header/参数，`/api/hpp/:id/http` 未区分元数据与媒体字节，`/api/hpp/:id/play` 仍经 `/p/<token>` 由 Worker 抓取并可能带入 UA/Referer/Origin/Accept-Language。需独立受限适配器，禁止自定义头、凭据、transform、通用 HTTP 中继和 `/p/` 回退后才可复审。
- **HGhub 无准入路径。** `resolve` 会容忍 header hints 和带 query/令牌的地址，未建立 v2 provider 修订与精确 Origin。主文档 CSP 与跨源媒体冲突，frame 主机集合并非计划级 Origin。observe/diagnose/approveCandidate 属云端探测。插件宿主可任意出站。需先约束宿主网络并拒绝所有 header/凭据/变换候选，再用真实 Chrome 验证。
- **私密来源无准入路径。** 依赖会话、PIN grant、服务端派生绑定和撤销语义，当前媒体与私密封面仍走云端代理。必须新建独立私密 v2 开关、grant 绑定与撤销验收，不能共用公开匿名规则或以旧 `/p/` 接线。

### 4.4 本轮本地 v2 隔离链路验收

- **范围与隔离。** 固定 `pilot / r1 / general`、`live`、`mse / hls`，仅覆盖 5 个预登记样本。每条串行使用独立 Node 控制面、回环站点和隔离桌面真实 Chrome。Chrome 使用全新上下文，禁止代理并阻断 Service Worker，不绕过 CSP，不忽略外部证书，不伪造请求头，不携带凭据，不跟随未准入重定向。仅做本地隔离验证，未改生产配置，也未读取账号私密配置。原 A2–A5、v2 合成和加固前轮次均保留。
- **首轮至第三轮。** 首轮 5 条均有画面，但 Cookie 检查未过，0/5 通过。第二轮复测 5/5 达标，每条观察 8 秒，首帧 852–1941 ms，稳态进度 6.015–6.981 s，均超过 4.8 s 门槛，每条 `plan`/`stop` 各 1，Node `fetch` 尝试 0。第三轮最终复验 5/5，首帧 737–1266 ms，稳态进度 6.696–7.222 s，媒体请求 24 次，完整停播观测窗口无新增，Node `fetch` 前后均为 0，`real_chain_test` 36/36。前两轮记录保留，最终轮以 [REAL_CHAIN.md](../../scripts/direct-pilot/REAL_CHAIN.md) 归档为准。
- **配套证据边界。** [VOD_DIAGNOSIS.md](../../scripts/direct-pilot/VOD_DIAGNOSIS.md) 仅记录 4 个固定点播元数据目标的本机单次诊断，2 个 TCP 重置、2 个非 JSON 响应，0 份有效载荷，媒体与浏览器请求均为 0，不代表 Worker 现场或来源无内容。[LIVE_POLICY.md](../../scripts/direct-pilot/LIVE_POLICY.md) 仅为离线 query、重定向与多 CDN 分类，分类不是授权，不放宽 query、重定向或跨源限制。[MUSIC_METADATA.md](../../scripts/direct-pilot/MUSIC_METADATA.md) 仅验证本地合成纯元数据模块，模块默认关闭，不含真实曲目、网络或浏览器播放，未接入旧 Resolver。
- **路线图与授权状态。** 本轮不增加架构决定，[路线图](roadmap.md) 与 [接口契约](contracts.md) 不变。所有试点与新增模块保持默认关闭，L2 B 站自愿试点仍未授权，不进入 L3 扩大或 L4 退出旧路径。第三轮最终结论及此前两轮本地结果都不代表生产环境云端零媒体流量验收。

### 4.5 0.17.2 本地增补导航与判断

0.17.2 增补保持 L1 本地隔离验证，不进入 L2 B 站自愿试点、L3 扩大或 L4 退出旧路径，不切换默认播放或旧路径，也不改变[路线图](roadmap.md)与[接口契约](contracts.md)。以下仅列导航，不预写结果，各项结论、分母与缺口以对应报告为准。

| 增补报告 | 范围与边界 |
| --- | --- |
| [APP_DEMO.md](../../scripts/direct-pilot/APP_DEMO.md) | 本地真实产品页集成夹具，使用隔离真实 Chrome、临时回环 HTTPS 与合成直播；`admin`/`user` 身份和普通用户 403 属 L1 夹具模拟权限，不等同真实账号、真实权限、授权撤销或生产角色。[app_renewal.py](../../scripts/direct-pilot/app_renewal.py) 由 Playwright 本地拦截续租并注入 403 `lease_invalid`，属于本地故障注入，不代表真实后台续租失败。 |
| [COVERAGE_COMPARE.md](../../scripts/direct-pilot/COVERAGE_COMPARE.md) | 固定 40 行的严格直连/旧路径离线对照；旧路径无真实采样，旧路径可比 0/40，合成对照不代表真实覆盖或现场结论。 |
| [BETA_READINESS.md](../../scripts/direct-pilot/BETA_READINESS.md) | B 站受控试点就绪与放行边界；继续 L1，不进入 L2，不切换默认播放或旧路径。 |
| 其余增补 | [MATRIX.md](../../scripts/direct-pilot/MATRIX.md)、[ENDURANCE.md](../../scripts/direct-pilot/ENDURANCE.md)、[TERMINALS.md](../../scripts/direct-pilot/TERMINALS.md)、[METADATA_COMPAT.md](../../scripts/direct-pilot/METADATA_COMPAT.md)、[EGRESS_GATE.md](../../scripts/direct-pilot/EGRESS_GATE.md)；结果与缺口以各自报告为准。 |

## 5. 路线图 §4–5 台账与下一步

按路线图 §5，本阶段已确认，业务基线为 `dev 5785918` 工作树。策略为严格匿名直连隔离验证。未形成生产环境样本窗口。云端媒体请求数/字节、p50/p95、卡顿、预取弃用字节、每成功会话控制请求量、CPU/内存、授权撤销、旧客户端影响和回滚实测均未取得生产证据，记未知，不以本地零代理计数代替。AT-02/03 只覆盖部分桌面 Chrome 匿名 HLS/音频正负例。AT-06 的其他终端全部未测。AT-01/04/05/07 不在本轮范围。

下一步按顺序执行。

1. 直播项，最终加固版复验为 5/6，保留加固前 6/6 旧轮次与离线重评结果，不覆盖历史。对被 HLS 子资源 query 阻断的来源先核对参数语义、来源方说明与匿名时效，不预判为签名或永久不可播，只在取得合规无 query 资源或完成单独评审后复审，不得直接放宽或绕过严格规则。
2. 点播项，在授权网络与来源许可明确后重新核对 4 个传输失败源和 2 个 403 源。取得合法 JSON 后先跑独立授权门禁，再按精确 URL 放行至多 3 条真实媒体样本，仍不允许云端探测。
3. 电台/音乐项，保持原 5 样本分母，观察 R4 长时稳定性并复核 R2/R3/R5 的跨源与解码/重定向差异。为 CC0 对照更换可匿名直连的批准网络窗口。LX/MusicFree 先将元数据解析与媒体出站拆分，移除 `resolve` 探测、`audio-info` 媒体读取和插件宿主不可判型请求后再申请 L1。
4. 受限组，HPP 做受控 v2 适配器与媒体字节禁出规则。HGhub 收紧 header/query 准入、计划级 Origin 与插件宿主网络。私密源单独建立 grant/撤销/锁定契约。三者未完成前不列入试点开关。
5. 终端矩阵，在桌面 Chrome 证据稳定后，按同一来源版本与时间窗补测 Safari/iOS 原生 HLS、Android Chrome、PWA 独立窗、原生客户端/官方播放器，并补 206/416、多级 HLS、字幕、音轨、拖动、续租、预载取消、切网、断网和后台恢复。
6. 生产零流量验收，若获得明确授权进入 L2，在受控 B 站自愿试点同步采集 Worker、Bridge、Resolver、HGhub、ECS 与客户端网络证据，证明云端媒体请求数和字节均为 0。在此之前只报告本地隔离结果，不宣称上线或生产零中转。

**复评条件。** 下次仅在最终直播结果归档、授权样本与未测终端分母明确、云端零媒体监测方案获批并取得 L2 明确授权后复评。在此之前继续 L1 离线补齐，不扩大或切换默认。责任分工沿用 A1–A5 并行工作包，具体负责人由主控在交付时确认。
