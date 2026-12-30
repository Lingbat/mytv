# Provider、设备能力与 PlaybackPlan v2 接口

[架构总览](README.md) · [实施路线](roadmap.md)

本文定义拟议的 v2 控制面契约。字段、路由和测试向量用于评审与后续实现。Web/PWA 是首选播放终端。原生终端或官方播放器只在满足各自条件时接手。现行实现按 `dev 6833d91`（0.16.6）源码核对。已知线上交接记录见 [B 站 0.16.5 / r40](../HANDOFF-2026-12-28.md)。

## 1. 现行代码与迁移边界

| 范围 | 现行实现 | v2 对接边界 |
| --- | --- | --- |
| Provider | `ProviderCapability` 描述运行时、宿主和操作。来源识别会给出支持信息。[media-contract.ts](../../src/worker/lib/media-contract.ts) · [source-inspect.ts](../../src/worker/lib/source-inspect.ts) | 保留能力概念。另行声明插件修订、可用媒体策略和来源权限，逐来源认证。 |
| 直播、MacCMS 点播、电台、音乐 | `POST /api/play` 把目录标识解析为内部 `PlaybackPlan`，签发带租约的 `/p/<token>`。Worker 校验会话、租约和适用的授权，再读取上游。HLS 清单会改写为同源子资源。[playback.ts](../../src/worker/routes/playback.ts) · [proxy.ts](../../src/worker/routes/proxy.ts) | 归入迁移期 `legacy-proxy`。内部同名类型继续服务既有路由。v2 使用独立类型和序列化器。 |
| HPP | `POST /api/hpp/:id/play` 为受控播放器签发同源地址。[hpp.ts](../../src/worker/routes/hpp.ts) | 逐插件验证解析与媒体出站的分离。只有可执行严格约束的适配器才能输出 v2。 |
| HGhub | `resolve` 返回含 HTTPS 地址的 `mode: "direct"`。Go 服务进行媒体主机准入校验，部分托管来源另有 frame 策略。现有契约还有候选主机审核、诊断与观测能力。[CONTRACT.md](../../services/hghub/CONTRACT.md) · [media.go](../../services/hghub/media.go) · [hghub-panel.js](../../public/assets/hghub-panel.js) | 复用域名治理和终端直连经验。每个适配路径单独审查，严格模式的解析链路不调用现有媒体诊断或取样。 |
| 音乐解析 | Worker 调用 Resolver，Resolver 的现有 `resolve` 路径可探测媒体。另有通过媒体读取补充音频信息的接口。[music-store.ts](../../src/worker/lib/music-store.ts) · [server.mjs](../../services/lx-resolver/server.mjs) | 元数据解析和媒体探测须在能力及出站边界上拆分。依赖探测的路径暂留旧模式或返回不支持。 |
| PWA 与遥控 | Service Worker 对私有 API 与代理路径绕过缓存。遥控根据登录态配对，传递受限命令与目录 ID。[sw.js](../../public/sw.js) · [remote.ts](../../src/worker/routes/remote.ts) | v2 扩展敏感路径绕过测试。目标终端经自己的会话请求计划。 |

`strict-direct` 允许控制面读取经批准的目录、权益和解析接口，返回短期播放参数。Worker、Bridge、Resolver、HGhub、后台任务及其插件均不得对媒体入口、清单、分片、密钥、字幕、重定向目标或其他媒体资源执行 `HEAD`、`GET`、`Range`、预热、转码、改写、缓存或中继。DNS/地址策略校验属于出站治理，不能替代设备上的实际验证。目录接口若混合返回媒体数据，须拆分或停用该适配路径。适配器须具有可约束的网络能力，单凭插件自报无法开通严格模式。

`legacy-proxy` 只在迁移期由旧路由提供。由环境配置和来源准入独立放行，并有独立开关、计量、出站策略和下线验收。v2 不接受此策略。超时、格式受限、设备能力不足、关闭开关、版本协商失败以及 Service Worker 仍运行旧前端，都不能自动回到 `/p/`、云端探测或其他代理。官方播放器也须由设备直接打开经审核的官方地址。

## 2. Provider 与设备输入

以下是接口形状，`Id` 表示不可猜测或受服务端命名空间约束的短字符串，`EpochMs` 表示 UTC Unix 毫秒的安全整数。

```ts
type ProviderOperation = "inspect" | "browse" | "search" | "detail" | "resolve";
type DeliveryKind = "web-direct" | "native-direct" | "official-player";

interface ProviderDescriptor {
  providerId: Id;
  runtime: string;
  revision: Id;
  operations: readonly ProviderOperation[];
  delivery: readonly DeliveryKind[];
  mediaPolicies: readonly ["strict-direct"] | readonly [];
}

interface MediaRef {
  providerId: Id;
  providerRevision: Id;
  itemId: Id;
  streamId?: Id;
  scope: "general" | "private";
}

interface DeviceCapabilitiesV1 {
  version: 1;
  platform: "web" | "native";
  engine: "html-media" | "mse" | "native-player";
  formats: readonly ("hls" | "progressive")[];
  codecs: readonly string[];
  capabilities: readonly ("anonymous-cors" | "user-gesture-launch")[];
}

interface CreatePlanV2 {
  version: 2;
  mediaPolicy: "strict-direct";
  requestId: Id;
  media: MediaRef;
  device: DeviceCapabilitiesV1;
  preferredKind?: DeliveryKind;
  replaces?: { id: Id; generation: number };
}
```

- `providerId` 是注册实例，`revision` 指向不可变的来源配置、适配器版本及权限修订。目录句柄随作用域和修订生成，也受用户及私密授权约束。客户端只提交句柄，不提交 URL、域名、Header、Cookie、签名或私密授权凭据。服务器校验来源、线路和调用者归属。
- `resolve` 依据目录句柄所指资源、权益和声明的严格能力生成内部候选。候选必要字段为终端种类、协议格式、地址、适用的地址策略和有效期依据。服务端保留拒绝详情供受限审计，公共响应不传插件原始结果或未校验地址。
- 设备能力由终端本地获取。Web 结合 `canPlayType()`、MSE 可用性及当前播放引擎，原生端使用播放器支持矩阵。空 `codecs` 表示未确认，不能支持声明必须使用的编解码器。缺少所需能力时返回明确原因，已声明的支持仅用于候选筛选。设备声明不参与授权、来源准入或域名审批。
- Web 优先。只有匹配当前终端的内置播放方式参与自动选择。`preferredKind` 有值时只求该种方式。官方播放器需要设备声明 `user-gesture-launch`，并由用户明确选取和触发打开。原生终端通过自己的认证会话申领自己的计划。Web 端的“在原生端打开”只交接由目标端兑换的短期、不含地址的句柄，后续单独设计传输协议。

## 3. PlaybackPlan v2

```ts
interface PlanBaseV2 {
  version: 2;
  mediaPolicy: "strict-direct";
  planId: Id;
  requestId: Id;
  providerRevision: Id;
  issuedAt: EpochMs;
}

interface LeaseV2 {
  id: Id;
  generation: number;
  expiresAt: EpochMs;
  renewAfter: EpochMs;
}

interface MediaTargetV2 {
  url: string;
  format: "hls" | "progressive";
  mime?: string;
  codecs?: readonly string[];
  mediaOrigins: readonly string[];
  issuerExpiresAt?: EpochMs;
}

type UnsupportedReason =
  | "strict_direct_unavailable"
  | "format_unsupported"
  | "codec_unsupported"
  | "cors_unavailable"
  | "https_required"
  | "origin_not_allowed"
  | "provider_credentials_required"
  | "transform_required"
  | "official_player_required"
  | "native_client_required"
  | "private_revocation_unavailable";

type PlaybackPlanV2 = PlanBaseV2 & (
  | { kind: "web-direct"; startBefore: EpochMs; lease: LeaseV2;
      target: MediaTargetV2 & { engine: "html-media" | "mse" } }
  | { kind: "native-direct"; startBefore: EpochMs; lease: LeaseV2;
      target: MediaTargetV2 & { engine: "native-player" } }
  | { kind: "official-player"; startBefore: EpochMs;
      launch: { url: string; requiresUserGesture: true } }
  | { kind: "unsupported"; reason: UnsupportedReason;
      actions: readonly ("choose_another_stream" | "request_official_player" |
                          "use_native_client" | "refresh_catalog")[] }
);
```

| 分支 | 终端动作与约束 |
| --- | --- |
| `web-direct` | 使用指定的 HTML 媒体元素或 MSE 引擎，由当前设备向来源发起匿名 HTTPS 请求。来源需满足所选引擎和应用 Origin 的 CORS 条件，覆盖重定向、HLS 清单、变体、分片、密钥和附属资源。真实请求失败时在本机结束或提示换线。 |
| `native-direct` | 原生设备用自身播放器执行相同目标约束并处理码流兼容性。原生适配器须声明自己能约束资源加载或已验证其播放器策略。 |
| `official-player` | 用户主动打开来自已审核官方应用或站点的 HTTPS Universal Link、App Link 或网页。禁止任意 URI scheme、通用跳转器、嵌套地址、MyTV 会话、媒体签名及私密句柄。后续播放、退出和上游登录由官方播放器管理。 |
| `unsupported` | 使用本地文案映射原因并展示给出的操作。响应只含决策元数据，不分配租约、不含可请求的地址。提示原生或官方只表示可重新申请或前往目标端确认。 |

`mediaOrigins` 是本次计划允许的精确 HTTPS Origin 集合，必须包含入口 Origin。未批准的重定向和后续资源须阻断。使用可以施加允许列表的播放器或隔离文档策略，按引擎验证实际可覆盖的请求范围。无法约束重定向和子资源的引擎与来源组合返回不支持。域名或 CORS 配置发生变化后，终端失败即停播或让用户选择已审核线路，不能自动放宽策略。v2 初版只承载匿名直连的 HTTPS HLS 或 progressive。携带自定义请求 Header、上游 Cookie、客户端伪造 Referer 或需要资源变换的候选一律不签发直连目标。需要 DRM 或官方 SDK 的内容使用已授权的官方入口，缺少该入口时返回不支持。

`issuedAt < startBefore`。内置播放器的 `startBefore` 不晚于初始租约和已知来源凭据的最早到期点。来源未给有效期时省略 `issuerExpiresAt`，仍用受控的启动窗口，终端遇到来源 401/403 可以发起一次有边界的重新解析。官方跳转的 `startBefore` 约束应用内的触发行为。示例使用保留域 `.example` 和合成 ID。

```json
{
  "version": 2,
  "mediaPolicy": "strict-direct",
  "requestId": "req-example-1",
  "media": {
    "providerId": "demo-live",
    "providerRevision": "rev-7",
    "itemId": "event-33",
    "scope": "general"
  },
  "device": {
    "version": 1,
    "platform": "web",
    "engine": "mse",
    "formats": ["hls"],
    "codecs": ["avc1.42e01e", "mp4a.40.2"],
    "capabilities": ["anonymous-cors", "user-gesture-launch"]
  }
}
```

```json
{
  "version": 2,
  "mediaPolicy": "strict-direct",
  "planId": "plan-example-1",
  "requestId": "req-example-1",
  "providerRevision": "rev-7",
  "issuedAt": 1893456000000,
  "kind": "web-direct",
  "startBefore": 1893456060000,
  "lease": {
    "id": "lease-example-1",
    "generation": 1,
    "expiresAt": 1893456120000,
    "renewAfter": 1893456060000
  },
  "target": {
    "engine": "mse",
    "url": "https://media.example/live/index.m3u8",
    "format": "hls",
    "mediaOrigins": ["https://media.example", "https://segments.example"],
    "issuerExpiresAt": 1893456300000
  }
}
```

举例来说，以 `preferredKind: "official-player"` 重新申请且来源允许时，外层保留 `PlanBaseV2`，分支字段为 `{"kind":"official-player","startBefore":1893456060000,"launch":{"url":"https://official.example/watch/event-33","requiresUserGesture":true}}`。若当前 Web 的编解码器不匹配，则分支字段可以是 `{"kind":"unsupported","reason":"codec_unsupported","actions":["choose_another_stream","use_native_client"]}`。

## 4. HTTP、协商与错误

| 路径 | 请求与结果 |
| --- | --- |
| `POST /api/v2/playback/plans` | 接收 `CreatePlanV2`，成功返回 HTTP 200 和一个计划，包括经授权后的 `unsupported` 决策。 |
| `POST /api/v2/playback/leases/renew` | 接收 `{version:2, lease:{id,generation}}`，返回 `{version:2,lease}`，相同代次只延长控制面的有效窗口。 |
| `POST /api/v2/playback/leases/stop` | 接收相同租约引用，返回 `{version:2,ok:true}`，同一租约代次的重复关闭为幂等操作。 |

Web 路由要求会话认证、CSRF 和 JSON，仅接受 `POST`，错误和成功响应均为 `Cache-Control: no-store`。原生端要使用同等的账号、设备与作用域校验，接入前单独确定其认证方式。API 路径限定主版本。客户端校验响应里的 `version`、`mediaPolicy`、`kind` 和分支结构。旧客户端继续使用旧路由，v2 客户端读到未知版本、未知判别值或不合法字段组合时停止播放。可兼容升级仅增加可忽略字段。必填字段、既有语义、判别值扩展及能力版本扩展须先升级解码器并协商支持，或发布新主版本。

| HTTP | 示例错误码 | 行为 |
| --- | --- | --- |
| 400 | `invalid_request`、`unsupported_version` | 修正请求或更新客户端。 |
| 401 | `auth_required` | 重建登录态后重新选择资源。 |
| 403 | `csrf_invalid`、`private_locked`、`provider_disabled`、`lease_invalid` | 清除当前敏感状态。重新申领前满足相应授权条件。跨会话的续租返回通用失效原因。 |
| 404 | `media_not_found` | 用于未知句柄以及须隐藏存在性的资源，清空选择并刷新目录。 |
| 405 | `method_not_allowed` | 更新调用方式。 |
| 409 | `stale_revision`、`lease_conflict`、`request_conflict`、`request_replay_unavailable` | 更新过期目录，或重建明确的当前操作状态。旧操作不能关闭或覆盖更新代次。 |
| 429 | `concurrency_limit`、`rate_limited` | 对等待有意义的限制返回 `Retry-After`。直连不按媒体分片计费。 |
| 502/503/504 | `provider_bad_response`、`provider_unavailable`、`provider_timeout` | 给可重试提示，禁止切换媒体策略。 |

错误体为 `{version:2,error:{code,message,requestId?}}`，`requestId` 仅在已作格式验证且可安全回显时出现。媒体 Origin 的 401、403、404、CORS、解码和网络错误，由终端映射为固定类别。例如 `origin_auth_failed`、`media_unreachable` 和 `decode_failed`。浏览器不能分辨 CORS、DNS 和其他网络失败时，显示通用的直连失败。上游响应正文和完整 URL 不回传。

### 4.1 0.17.2 独立试点实施注记（本地集成，未部署）

本注记记录当前共享 `dev` 工作树的本地试点实现，不改变上文 v2 契约定义、错误语义和正式基线口径。当前仍处 L1 离线阶段，未部署、未采集生产证据，整体 NO-GO。运行与回滚细节见 [直连试点说明](../../scripts/direct-pilot/README.md)，历史 E6 评审与当前差异见 [BETA_READINESS.md](../../scripts/direct-pilot/BETA_READINESS.md)。

- **入口与隔离。** 普通构建保持 `dist/pages` 与 `src/worker/index.ts`。仅显式执行 `node scripts/build-pages.mjs --beta --direct-pilot` 生成 `dist/pages-pilot`，使用 `src/worker/index-pilot.ts` 包装原 `index.ts`，并且只对固定 5 个试点路径接管，其余请求回落原 Worker。`public/` 与默认构建产物保持原状。
- **开关。** `MYTV_PILOT_MATRIX` 仅精确等于 `"1"` 开启矩阵，`MYTV_PILOT_LIVE` 仅接受固定五条预登记直播条目及其摘要白名单，`MYTV_PILOT_KILL` 仅精确等于 `"1"` 紧急停签，默认全部关闭。
- **管理员读取。** `GET /api/admin/pilot-config` 返回 `{adminMatrix:boolean,live:null|{itemId,mediaOrigin,urlSha256}}`，`live` 仅在未紧急停签且固定条目摘要校验通过时非空。`GET /api/admin/pilot-matrix` 返回 matrix.py 管理员 payload 形状，固定 40 行，生产证据无采样且全部为 `unknown`。两者仅管理员可读，拒绝查询参数，响应 `no-store`。`MYTV_PILOT_MATRIX` 未精确开启且 `MYTV_PILOT_LIVE` 未命中固定条目时配置接口返回 404，矩阵开关未精确开启时矩阵接口返回 404。
- **矩阵实例快照。** `/api/admin/pilot-matrix` 顶层附带 `egress` 字段，取值为 `readDirectEgressSnapshot()` 返回的当前 Worker 模块实例控制面快照。`schema` 为 `mytv.direct-egress.v1`，`scope` 为 `control-handler-only`。`operations.plan/renew/stop` 各含 `requests`、`allowed`、`completed`、`failed`、`killBlocked`、`circuitBlocked`，`guard` 含 `killBlocked`、`circuitBlocked`、`serverFailures`、`exceptions`、`circuitOpened`、`circuitProbes`，`circuit` 含 `state`（`closed/open/half_open`）、`consecutiveFailures`、`threshold`、`cooldownMs`、`openedAt`、`retryAt`。`measurement.networkLayer` 为 `not-observed`，`mediaRequests` 与 `mediaBytes` 为 `null`，表示网络层未观测，不能计作零流量证据。未授权或权限拒绝响应不返回该快照，状态只属于当前 isolate 的模块内存，不写入 D1，也不跨实例汇总。
- **写入接口。** `POST /api/v2/playback/plans`、`POST /api/v2/playback/leases/renew`、`POST /api/v2/playback/leases/stop` 沿用 v2 请求形状，额外要求管理员会话、CSRF、同源和无查询参数，响应 `no-store`。`MYTV_PILOT_LIVE` 关闭或未命中固定条目时，plan 与 renew 返回 404，stop 保留用于清理既有租约。旧 `/api/play`、`/p/` 路径及其原有逻辑保持不变，拒绝、关闭或故障均不得自动回退到代理。
- **紧急停签与熔断。** 三个 POST 调用经 `guardDirectEgress(env, operation, run)` 包裹 `createPilotHandler`。`MYTV_PILOT_KILL === "1"` 时在处理器前拒绝 plan/renew 并返回 503 `strict_direct_unavailable`，stop 仍可执行。plan/renew 连续 5 次 5xx 或异常打开 30 秒熔断，冷却后仅放行一个半开探测，成功关闭、失败立即重新打开，4xx 不计故障，stop 不受熔断阻断。
- **迁移与验收。** `migrations/0019_pilot_leases.sql` 增量新增 `pilot_leases`、`pilot_lease_requests`、索引与触发器，不保存媒体 URL、Origin、Header、凭据或序列化计划。本地 Worker 与 D1 验收见 [WORKER_ACCEPTANCE.md](../../scripts/direct-pilot/WORKER_ACCEPTANCE.md)，正式编译页面的客户端与 UI 验收见 [FORMAL_UI.md](../../scripts/direct-pilot/FORMAL_UI.md)。本地结果不等同 B 站部署或现场零媒体流量验收。

## 5. 租约、时序与撤销

1. **申请。** 用户选定资源，终端提交当前目录修订和能力。控制面校验会话、CSRF、来源权限、作用域、修订和私密授权，再调用允许的元数据解析能力。候选回传后、签发前重新检查并发额度和当前授权，避免解析期间撤销仍签出计划。
2. **签发。** 只有内置直连分支分配租约。租约绑定账号、认证会话、目标设备、来源修订、作用域和适用私密授权。并发配额与租约创建一致执行。换线成功须原子地按 `replaces` 当前代次比对并递增，旧响应或客户端取消均不能覆盖新一代。换线失败可保留仍获准的旧播放。发生撤销时直接清除。
3. **启动。** 终端只装载与当前本地选择代次匹配且在 `startBefore` 前的计划。停止上一播放器和旧异步请求。若被放弃的请求已经分配独立租约，按响应所附代次回收。媒体网络流量从终端直达审核来源。远端遥控仅投递目录 ID 和动作，目标设备自己申领并播放。
4. **续租。** 到 `renewAfter` 续租，控制面重验会话、设备、修订、当前授权和代次。续租不可延长上游签名有效期或已返回计划的初次启动窗口。来源签名到期前需要重新解析时，用明确的换代操作签发新计划。
5. **结束。** 停止、登出、私密锁定、禁用来源、撤销设备及失效会话使控制面停止续租和发新计划。终端收到撤销或发现失效后停止播放、取消加载、清空内存和显示状态。实时通知仅降低在线终端的停播延迟。无通知时在本地租约到期或恢复前台时收敛。重复停止是幂等的，迟到的停止请求不能回收更高代次。

`requestId` 按会话与设备去重。相同请求与同一当前代次在短期重放窗口内返回同一结果，且签发前与重放时均检查权限。复用同一 ID 提交不同输入返回 `request_conflict`。控制面可用短期内存保留有效结果，仅持久化无媒体地址的幂等标识与绑定状态。已执行操作的短期结果不可用时，旧 ID 返回 `request_replay_unavailable`，不重复占额度。客户端可用当前用户显式操作发起新的请求，需依照已有租约代次处理换线。

租约控制 MyTV 的授权、计数和可信终端行为。已交付的第三方签名 URL、设备已取得的缓冲、第三方播放器和外部副本由其各自的有效期与权限控制。私密来源若要求上游也能立即撤销，须事先验证上游具有相应能力。否则返回 `private_revocation_unavailable`，无需回退旧代理。第三方签名剩余窗口须纳入来源准入和最小化披露。停止接口成功仅确认控制面已处理该请求。

同一租约一次只服务一个内置播放代次。续租、停止、到期和换线可以与终端播放并发，状态依据当前代次执行。

```mermaid
stateDiagram-v2
    direction TB
    state "待解析" as resolving
    state "已签发" as issued
    state "播放中" as playing
    state "已结束" as closed
    [*] --> resolving
    resolving --> issued: 策略及授权通过
    resolving --> closed: 拒绝或独立官方跳转
    issued --> playing: 窗口内装载
    playing --> playing: 当前代次续租
    playing --> issued: 换线成功并递增代次
    issued --> closed: 超时或撤销
    playing --> closed: 停止、到期或撤销
```

## 6. 缓存、数据与观测

| 数据 | 保存与隔离 |
| --- | --- |
| 应用外壳与公共元数据 | 外壳允许 PWA 缓存。公开目录可按 Provider、修订、操作和规范化参数设置独立 TTL 与容量上限，变更修订即失效。 |
| 账号、私密目录与授权 | 权限相关结果须按环境、账号、来源、修订和授权作用域分区。私密授权过期或锁定时淘汰对应命名空间。公开结果不得携带私密来源、标题、缩略图或历史。 |
| 计划、URL 与票据 | API、SW、CDN 跳过缓存。只在授权播放器和必要的短期去重内存中保留。禁止写入 D1 的计划缓存、客户端持久化存储、页面路由、遥控消息、错误跟踪、审计正文和分析工具。外部跳转需抑制 Referer 泄漏。浏览器和原生播放器自身缓存受平台和媒体来源约束。 |
| 媒体内容 | 不进 MyTV 云端、SW 缓存或离线下载。终端正常播放的短期缓冲由播放器管理。 |
| 诊断 | 仅记录结果类别、分支、协议、耗时区间和简化设备类型，按环境设置保留期和权限。来源治理状态、管理操作与播放结果分别计量。私密播放不发送条目、线路、标题、主机名、查询串、地址、授权句柄或可跨会话关联的设备指纹。 |

## 7. 实现验收向量

| 编号 | 输入或故障 | 预期 |
| --- | --- | --- |
| C01 | 已授权来源提供 Web 兼容的 HTTPS HLS，入口、子清单、分片、密钥和字幕均在允许集合 | 返回 `web-direct`，端侧完成播放。采集 Worker、Bridge、Resolver、HGhub 及其插件的出站记录与终端流量，确认所有媒体 GET/HEAD/Range 仅在终端一侧，MyTV 云端媒体请求数与媒体字节数均为零。 |
| C02 | Resolver 配置为在解析途中对媒体执行 HEAD、Range、清单读取或后台预热 | 严格适配器不得获准或立即阻断，返回 `strict_direct_unavailable`，零云端媒体请求。 |
| C03 | HTTPS 入口重定向到 HTTP、未准入主机，或 HLS 子资源跨到未准入主机 | 终端拒绝加载，安全策略不自动新增 Origin，不请求同源代理。 |
| C04 | Web 遇到缺 CORS、MSE 不可用或不支持的必需编解码器，原生设备满足条件 | Web 返回具体不支持原因或在本机报错。原生端经独立会话申请后取得 `native-direct`，没有地址跨端传递。 |
| C05 | 来源要求 Referer、Cookie、地址改写或播放器不满足隐私撤销规则 | 取得相应 `unsupported`，无目标和租约。升级 Web 或重试不改变政策。 |
| C06 | 官方地址经过注册审核且用户明确提出使用 | 返回 `official-player`，用户触发 HTTPS 跳转。越权或任意跳转地址被拒绝，地址中无 MyTV 私密数据。 |
| C07 | 解析尚未返回时注销、锁定私密空间或停用来源 | 签发前重验并拒绝。已开始的应用播放停止，旧授权续租和重放被拒绝。使用合成短签名验证其第三方到期行为不依赖 MyTV 租约。 |
| C08 | 租约并发申请、同 ID 重放、旧代次迟到更新或停止、同 ID 换请求体 | 原子执行配额约束。相同请求不重复计数。旧代次不影响新代次，不同请求体返回 `request_conflict`。 |
| C09 | v1 客户端、旧 SW、v2 收到未知分支或断网 | v1 只受独立旧模式开关控制。v2 显示明确结果，禁止自动代理。敏感响应和签名不落缓存。 |
| C10 | 使用不可见私密句柄、伪造设备能力、篡改 URL 输入及交叉账号/设备续租 | 未授权句柄不泄漏存在性，伪造能力不会提高权限。拒绝客户端指定地址，跨主体不能读取或续租。 |
| C11 | 终端后台暂停超过租约、离线过期，或重放已撤销的计划 | 恢复时校验当前授权和代次，清除旧计划。重新申领前不恢复媒体请求。 |

契约层用固定时钟、合成 Provider 和测试媒体覆盖判别联合、授权竞态、路由、缓存以及拒绝路径。另需在 Chromium、Safari/iOS 与选定的真实原生设备上检查播放器和网络出站，再按来源验收。现有 [播放基线](../playback-baseline.md) 和 [0.16.5 交接记录](../HANDOFF-2026-12-28.md) 可作为回归输入。
