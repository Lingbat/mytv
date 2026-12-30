# MyTV 0.17.1 A5 受限来源匿名直连准入评审

本评审对应共享工作树 `dev` 的本地隔离直连试点，只覆盖 `scripts/direct-pilot/` 合成试点和 `src/worker/routes/playback-v2.ts` 独立 handler。当前共享基线提交为 `5785918`，下述证据来自当前源码与 `docs/architecture/baseline/`，不代表任何环境已经上线或验收。

## 1. 结论

本次 A5 匿名直连只接受获准的公开、匿名、HTTPS 媒体来源，由隔离的真实 Chrome 终端直接访问，外部证书按浏览器默认规则校验。HPP、HGhub 和私密来源按独立分组评审。

当前结论是 HPP、HGhub、私密来源均没有可直接加入本次匿名直连的路径。理由分为四类。

1. HPP 媒体播放仍由 Worker 经 `/p/<token>` 抓取和转发，并允许把可配置的 `User-Agent`、`Referer`、`Origin`、`Accept-Language` 等请求头带入云端出站和播放令牌。
2. HGhub 的 `resolve` 可返回终端直连 URL，但当前 Go 准入仍接受 header hints 和带查询参数的 URL，未验证匿名 CORS、无凭据、无自定义请求头或证书可用性，插件宿主的外部出站也不可约束。
3. 私密来源依赖登录态、PIN grant、服务端派生的私有绑定值、撤销或锁定语义，并且现有媒体交付经过云端代理或图片代理，不满足公开匿名的本次准入范围。
4. 本地 v2 handler 固定只提供合成 `pilot` provider、`r1` 修订和 `general` 作用域，不会把请求路由到 HPP、HGhub、私密来源或任意上游 URL。

| 分组 | 是否有路径可加入本次匿名直连 | 总体处置 |
| --- | --- | --- |
| HPP | 无 | 仅保留控制面和独立评审，禁止从 `/api/hpp/:id/play` 或 `/p/` 借入直连试点 |
| HGhub | 无 | 可复用主机治理和隔离 frame 思路，现有 resolve/diagnose/observe/approve/frame/cover 路径均不能直接放行 |
| 私密来源 | 无 | 继续使用既有私密授权与代理边界，待独立 v2 私密授权和撤销契约成型后再评审 |

## 2. 本次匿名直连准入基线

以下条件是本次 A5 的硬门槛，任一条件不满足即不加入。

- 来源已获准，入口、清单、子清单、分片、密钥、字幕、重定向目标和附属资源均为公开可匿名访问的 HTTPS 资源。
- 终端直接发起全部媒体请求。Worker、HGhub Go、Bridge、Resolver、后台任务和插件不得对媒体资源执行 `HEAD`、`GET`、`Range`、预热、转码、改写、缓存或中继。
- 不携带上游 Cookie、Authorization、自定义请求头或伪造的 Referer、Origin、User-Agent，不依赖资源变换、DRM 或官方 SDK。
- 来源需满足隔离真实 Chrome 的匿名 CORS、重定向和证书验证。禁止绕过权限、忽略外部证书错误或使用云端探测替代终端实播。
- v2 计划只使用服务端审核后的精确 HTTPS Origin。终端不能通过 URL、Header、Cookie、私密句柄或并发参数扩大授权。
- DNS 和地址策略校验属于控制面出站治理。它可以辅助准入，但不能替代真实 Chrome 中的媒体请求验证。现有媒体诊断、首片 Range 探测、TLS 握手探测不得作为本次直连的放行证据。

当前隔离 handler 的实现边界如下。

- `src/worker/routes/playback-v2.ts` 仅处理 `POST /api/v2/playback/plans`、续租和停止，不挂到生产 Worker 路由，不发起出站请求。
- `src/worker/lib/pilot-catalog.ts` 只暴露 `providerId = pilot`、`providerRevision = r1`、`scope = general` 的固定合成条目，频道为 `live`、`vod`、`music`、`radio`，另有 `audio` 和 `video` 基础条目。
- `resolvePilotEntry` 在未知 provider、过期修订、`private` 作用域、指定 `streamId`、未知条目或关闭频道时直接拒绝。拒绝发生在租约签发和候选地址构造之前。
- 成功计划中的 URL 只由服务端注入且校验过的 HTTPS Origin 加固定合成路径组成。handler 不读取请求里的 URL、凭据、自定义来源或并发配置。

## 3. HPP 路径准入

| 路径 | 当前行为与证据 | 能否加入本次匿名直连 | 阻断原因与放行条件 |
| --- | --- | --- | --- |
| HPP 客户端沙箱执行插件：`hpp-client.js` 与 `hpp-center.js` 的 `media.resolvePlayback` | 插件代码在浏览器 worker 中执行，允许的方法包含 `probe`、`search.search`、`media.getDetail` 和 `media.resolvePlayback`。插件发出的网络请求经宿主桥接到 `/api/hpp/:id/http`，播放结果再交给 `/api/hpp/:id/play`。 | 否 | 插件可以自行生成 URL、请求头和查询参数，当前没有声明可约束的公开匿名来源能力。沙箱执行成功不能证明底层媒体可匿名直连。只有把解析能力收窄到受控适配器，拒绝自定义头、凭据、变换和通用 HTTP 中继后，才可单独评审。 |
| `POST /api/hpp/:id/play` 到 `/p/<token>` 的 HPP 播放链路 | `hpp.ts` 校验插件 `mediaHost`、HTTPS、无 userinfo、默认端口和公网 DNS 后签发 `/p/<token>`。`proxy.ts` 的 `fetchHppMedia` 在 Worker 云端请求媒体并原样或重写转发。 | 否 | 云端中继直接违反零媒体流量。`HPP_PLAY_ALLOWED_HEADERS` 允许 `user-agent`、`referer`、`origin`、`accept-language` 并写入播放令牌，Worker 会向上游发送这些头或默认桌面 UA。URL 允许查询串，插件可能依赖签名参数、Cookie、登录态或变换。放行需要独立 HPP v2 适配器，先证明来源公开匿名、无自定义头、无凭据、无变换、匿名 CORS 和精确 Origin 覆盖成立，并彻底移除 `/p/` 回退。 |
| `POST /api/hpp/:id/http` 受限插件 API 代理 | `hpp.ts` 在 Worker 向插件 `apiHost` 的 HTTPS 443 发起 GET、HEAD 或 POST，拒绝重定向，限制请求头为 `accept`、`content-type`。`responseType=arrayBuffer` 可把非 JSON 响应以 base64 回交前端。 | 否 | 这是云端通用 API 中继，不属于终端媒体直连。当前响应类型没有强制区分目录元数据与媒体字节，存在把媒体内容经云端转运的边界缺口。放行前需把解析能力收敛为已审核的元数据接口，禁止 `arrayBuffer` 承载媒体或视频分片，并禁止在 v2 计划签发后继续调用该代理。 |
| `GET /api/hpp`、`GET /api/hpp/:id` 与 `/api/admin/hpp*` 的插件列表、代码读取、预览、安装、升级和配置 | 用户端只返回已启用普通插件元数据或代码。管理员预览经 `safeFetchText` 读取脚本文本。插件分级不是 `general` 时当前不能启用。 | 否，控制面保留 | 这些路径不产生终端媒体直连能力。插件代码安装、预览元数据或管理员配置成功不能作为来源匿名直连的准入证据。插件若要进入试点，必须另行提供可约束网络能力、固定版本和显式 Origin 清单，不能沿用通用 `/http` 能力。 |
| `checkHppHostResolution` 与 `hppMediaPolicy` 的 DoH 门禁 | `hpp-net.ts` 通过固定公共 DoH 查 A 和 AAAA，拒绝私网、保留地址和不确定结果。`hpp.ts` 与 `proxy.ts` 在 HPP API 或媒体出站前调用。 | 否，仅可保留为控制面治理 | DNS 校验属于出站策略，不是媒体字节探测，但不能证明匿名 CORS、证书链、重定向或子资源策略。HPP 当前依赖该门禁和云端媒体抓取，不能在本次试点中继续把运行时 DoH 当成来源放行结论。 |

## 4. HGhub 路径准入

HGhub 复用 HPP 的 `media.resolvePlayback` 插件协议，但运行在独立 Go 服务与 Bridge 中。其目录、解析、诊断、frame、封面和私密传输需要分别判断，不能因为某一条路径可直连就放行整组。

| 路径 | 当前行为与证据 | 能否加入本次匿名直连 | 阻断原因与放行条件 |
| --- | --- | --- | --- |
| `POST /api/hghub/{providers,home,search,categories,list,section,detail,library,reopen,health}` 目录与元数据操作 | Worker 校验会话和 CSRF 后经 Bridge 传输结构化 JSON，不返回媒体地址，`library`、`reopen` 等操作也不接受私密标记。Go 侧部分操作仍经外部插件宿主取目录或元数据。 | 否，控制面保留 | 这些路径不承担媒体直连，不能替代来源准入。外部插件宿主的网络能力仍未受约束，目录结果和 provider 安装状态不能证明其 `resolve` 产物适合严格直连。 |
| `POST /api/hghub/resolve` 控制面解析 | Worker 经 `HGHUB_BRIDGE` 或已配置 HTTPS 网关调用 Go 服务。Go 只做插件解析和 DNS，不发起 HTTP 媒体读取。`selectDirect` 检查 HTTPS、无 userinfo、默认端口、精确主机和公网 DNS，返回 `mode: direct`、URL 和格式。Worker 再校验 HTTPS、端口、hash 和公网 DNS。 | 否，当前不直接准入任何 HGhub 来源 | 这是本次最重要的候选控制面，但现有证据不足。`safeHintHeaders` 允许 stream 带 `referer`、`origin`、`user-agent` 线索后忽略它们并继续返回 URL，未按契约拒绝需要自定义头的候选。`parseSafeMediaURL` 允许查询串，现有测试明确返回带 `token` 查询参数的地址，当前没有凭据分类或 `issuerExpiresAt`。Worker 未验证匿名 CORS，也没有 v2 provider 修订、精确计划 Origin 或终态直连验收。放行条件是插件宿主出站受约束，所有 header hints、Cookie、认证和变换均拒绝，查询凭据要么明确不存在要么按批准的有效期纳入计划，且真实 Chrome 匿名 CORS、子清单、分片、密钥和重定向全部通过。 |
| HGhub H2 主文档直接播放：`hghub-panel.js` 在无 `frameTicket` 时把 `video.src` 或 HLS 地址设为来源 HTTPS URL | 终端发起媒体请求，没有 Worker 转发。主页面 CSP 当前为 `media-src 'self' blob:` 和 `connect-src 'self'`，跨源媒体会被 CSP 阻断，面板通过 `securitypolicyviolation` 提示。 | 否，后续候选 | 该路径具备终端直连方向，但现有主文档 CSP 与跨源目标冲突，静态代码不能证明真实部署可用。面板没有 v2 租约和精确 `mediaOrigins` 计划。只有为已审核公开匿名 HTTPS 来源提供隔离页面和精确 CSP，并用真实 Chrome 验证无自定义头、匿名 CORS、证书和重定向后，才可纳入独立试点。 |
| HGhub H3 隔离 frame：`GET /api/hghub/frame?ticket=...` 加 frame 内媒体请求 | Worker 通过 Bridge 查询 frame 策略并返回只有 `video` 和 HLS 运行时的 HTML。frame CSP 使用 `media-src blob: <hosts>` 与 `connect-src <hosts>`，响应带 `no-referrer`。父面板借用 frame 的 HLS 运行时加载 `resolve` 返回的 URL。 | 否，后续候选 | frame 查询本身不取媒体，CSP 也比主文档更窄，是可复用方向。当前 hosts 来自 provider 的 `mediaHosts`、`segmentHosts` 和用户批准主机，不是 v2 计划级精确 Origin 集合，也未验证匿名 CORS。frame 仍由旧 resolve 的 `frameTicket` 驱动，不是 v2 租约，跨 realm HLS 与 CSP 行为缺少真实 Chrome 证据。放行需改为计划级 Origin，验证子资源和重定向，且不得把私密 scope 或任何 header/凭据依赖带入。 |
| `POST /api/hghub/observe`、`POST /api/admin/hghub/health`（`diagnose`）与 `/api/admin/hghub` 的 `approveCandidate` | `observe` 只登记候选主机，需管理员。`diagnose` 会通过插件宿主走解析链路并做 DNS。`approveCandidate` 对候选主机执行 DNS 和 TLS 443 握手探测。 | 否 | 都超出本次匿名终端直连验证范围。诊断会触达插件和候选媒体主机，`approveCandidate` 的连接级探测属于云端 probe，不能放入严格解析或播放链路。它们可以留在试点外的管理治理中，不能用于证明来源可直接匿名播放。 |
| `/api/admin/hghub` 的 `list`、`preview`、`install`、`permissions`、`enable`、`disable`、`remove`、`rollback`、缓存管理，以及 `POST /api/admin/hghub/distribution` | Worker 要求管理员、CSRF 和 Bridge。分发预览会从管理员提供的公开 HTTPS 地址读取 `.js` 或清单文本，不执行代码。安装和权限动作记录精确主机与插件修订。 | 否，管理面保留 | 管理操作和代码预览不会直接承载终端媒体。安装插件、配置主机或拉取分发文档不能自动授予 A5 匿名直连权限。来源加入仍须单独核对插件版本、宿主网络约束、精确 Origin、真实 Chrome 结果和可关闭开关。 |
| `GET /api/hghub/cover` | Worker 通过 Bridge 取封面票据，再由 `fetchPrivateImage` 在云端读取图片并转发。公开封面可缓存，私密封面不带 edge cache key，并需重新校验 grant。 | 否 | 封面代理属于独立图片边界，且会在 Worker 云端发起到图片主机和 DoH 的请求。它既不是媒体直连，也不能作为媒体主机已获匿名直连批准的旁证。 |
| `services/hghub/bridge/worker.mjs` 的 `https://hghub.internal.example/v1/*` 内部 JSON 转发 | Bridge 只接受固定内部主机、POST、JSON，经 service binding 和 VPC 转到固定本机 HGhub 服务，限制请求和响应大小，拒绝重定向和非 JSON，响应 no-store。 | 否，控制面保留 | 该链路本身不取媒体，只承载控制 JSON。它仍依赖上游插件结果，不能替代 v2 的 provider 修订、资源范围、终端验证和开关。 |
| HGhub Go 插件宿主与 `media.resolvePlayback` | `selectDirect` 只做选择、DNS 和字段过滤。真正调用插件的是外部宿主二进制，仓库内没有实现。A2 基线已列为 E12/A-2 未验证项。 | 否 | 契约要求适配器自身具备可约束网络能力，单凭插件自报不能开通严格模式。当前宿主的动态库、进程和网络行为不可在仓库内约束，可能发起任意上游请求。任何 HGhub 来源在证明宿主无云端媒体读取并限制其网络目的地与响应类型前，不得加入 A5。 |

## 5. 私密来源路径准入

私密来源整体不进入本次公开匿名直连。即使媒体 URL 本身可匿名访问，它也依赖用户授权、PIN 会话和撤销语义，属于后续独立分组。当前合成 pilot 没有私密 provider 或 grant 检查接入，因此 `scope = private` 由 `resolvePilotEntry` 以 `media_not_found` 拒绝，避免暴露资源和借用试点。

| 路径 | 当前行为与证据 | 能否加入本次匿名直连 | 阻断原因与放行条件 |
| --- | --- | --- | --- |
| `POST /api/play` 的 `private: true` 到 `/p/<token>` 私密点播链路 | `playback.ts` 在解析来源前调用 `requirePrivateGrant`，令牌携带服务端派生的 `pg` 绑定。`proxy.ts` 对顶层、子清单、分片、密钥和 HEAD 每次重新检查 grant 和私有源状态。 | 否 | 媒体由 Worker 云端代理，客户端获得的是同源 `/p/` 地址。授权、令牌和租约绑定在会话上，不属于公开匿名 HTTPS。放行需要新的 v2 私密计划，申请、签发、续租、停止和重放前都校验当前 grant 和账号，使用服务端派生的不透明绑定值，锁定或切换 grant 后旧计划立即失效。若上游无法满足私密撤销，应返回 `private_revocation_unavailable`，不能回退旧代理。 |
| `/api/vod?private=1`、`/api/vod/sources?private=1` 与私密详情、搜索、相关推荐 | `vod.ts` 在浏览前调用 `requirePrivateGrant`，只允许 `adult`、`mixed` 等被标记的私密源，普通目录隐藏这些源。返回的私有图片地址被改写为签名代理地址。 | 否，控制面保留 | 这些是受 PIN 保护的目录元数据，不是匿名来源。它们可以在未来私密 v2 中作为控制面输入，但必须保留账号隔离、grant 绑定、锁定失效和 no-store，不能暴露到公共试点目录或普通诊断。 |
| `/api/v1/sources/*` 的目录与 `playback` 跨端兼容入口 | `v1-sources.ts` 只代理普通来源，显式拒绝 `private` 参数，私密、受限、禁用或未知来源统一返回 404。普通 `playback` 在内部委派 `/api/play`。 | 否 | 该兼容层没有匿名直连出口，也不支持私密 scope。普通播放仍会进入旧的 `/p/` 签发链路。未来如接入 v2，必须单独实现 provider 映射，不能从旧兼容路由直接透传。 |
| `GET /api/vod/image/private?token=...` | `vod.ts` 与 `private-image.ts` 先要求活动 grant，再校验 HMAC 图片令牌、绑定值、源状态和 fresh DoH，由 Worker 取图并做类型和大小校验，响应 no-store。 | 否 | 该路径主动向浏览器隐藏上游地址，并由云端取图，属于私密图片边界。把源地址改成终端直连会改变隐私模型，需要独立评审证书、CORS、凭据、缓存和撤销，不能作为本次匿名直连的一部分。 |
| `/api/hghub/:op` 的 `space: private` 目录和解析 | Worker 强制使用 `HGHUB_BRIDGE`，缺失时返回 503，不回退公共 HTTPS。转发前和返回前各校验一次 grant，发送服务端派生的 `x-mytv-private-binding`，不信任客户端同名头。Go 与 Bridge 要求私密标记和绑定同时存在。 | 否 | 私密目录和解析被会话、grant 和绑定隔离。即使返回目标 URL，绑定值和撤销语义仍属于私密分组。当前 v2 handler 也没有私密 grant、绑定和撤销支持。放行前必须建立独立私密 v2 开关与验收，不能共用公开来源规则。 |
| `/api/hghub/frame?space=private`、`/api/hghub/cover?space=private` 与私密管理、健康、分发动作 | 这些路径都要求活动 grant，部分动作同时要求管理员和 Bridge。frame 只返回该用户、grant、provider 修订对应的策略主机。私密封面在 Worker 取图且无共享缓存。 | 否，控制面和图片边界保留 | 它们证明私密控制面有重新校验和撤销路径，但都不是公开匿名媒体直连。私有 frame 需要单独的撤销、锁定和真实 Chrome 证据，私有封面继续保持代理边界。 |
| `/api/privacy/*` 解锁、锁定、设置与 `retire`，以及私密删除 grant 后经 Bridge 发送 `/v1/revoke` 的撤销通知 | 锁定时先删除或替换 D1 grant，再尽力通知 HGhub。即使通知失败，新的 Worker 请求也会因 grant 失效被拒绝。已交给第三方的 URL 仍受发行方有效期控制。 | 否，控制面保留 | 这是未来私密 v2 的必要基础，但当前没有把私密 grant 状态接入 `createPilotHandler`。未来接入时必须重验 grant 和当前来源修订，明确第三方签名剩余窗口，并验证上游是否支持及时撤销。 |

## 6. 必须保持的隔离约束

1. 本次 A5 只验证本地合成来源和固定 `pilot` 目录。真实 HPP 插件、HGhub provider、私密源和真实上游结果都不能通过修改配置混入该目录。
2. 任何失败、设备不支持、格式不匹配或开关关闭都只能返回 v2 `unsupported` 或明确错误。禁止自动回退 `/p/`、HPP `/http`、HGhub `diagnose`、Resolver 媒体探测或其他云端代理。
3. v2 计划只允许服务端构造的固定路径和审核 Origin。客户端提交 URL、Header、Cookie、凭据、私密范围、私有 grant 或自定义并发数时必须在签发前拒绝。
4. 公开仓库只保留 `.example` 脱敏占位、合成 ID 和本地夹具。不得新增真实来源地址、凭据、第三方正文、媒体文件或 HAR。
5. 真实 Chrome 验证只用于获准的公开匿名 HTTPS 来源，保持外部证书正常校验。本地自签回环夹具的结果只证明合成链路，不代表外部 HTTPS、CORS、Safari、iOS、Android 或线上零流量验收。

## 7. 本地负例测试证据

新增 `tests/unit/strict-source-admission.test.ts`，直接调用未挂载的 `createPilotHandler`，不 mock 租约模块。负例使用受控 D1 替身，只允许会话查询，一旦访问 `pilot_leases`、`pilot_lease_requests`、执行写操作或批量操作即报错；成功路径使用内存 SQLite 加载 `migrations/0001_init.sql` 与 `scripts/direct-pilot/leases.sql`，不访问任何外部服务。测试同时监视 `globalThis.fetch`、`HGHUB_BRIDGE.fetch`、`LX_RESOLVER.fetch` 和 `ASSETS.fetch`。

覆盖的负例包括以下内容。

- 私密 scope、media 中的私有 grant 字段和顶层私有字段。响应均为 no-store 的 v2 错误，不包含 `target`、`lease`、`url` 或注入的媒体 Origin，只发生一次会话认证查询。
- `hpp`、`hghub`、`hghub-private`、`maccms-private`、`pilot-private` 等非试点 provider ID。均以 `media_not_found` 拒绝，不发生额外数据库查询和出站调用。
- 请求体顶层的 `authorization` 或 `credentials` 字段、`media` 中的 `headers` 或 `cookie`、`device` 中的 `credentials` 或 `authorization`、带 userinfo 的媒体 URL。均在签发前以对应 v2 校验错误拒绝，响应不泄露合成凭据文本，也没有任何租约写入或网络出站。
- `leases/renew` 与 `leases/stop` 同样拒绝顶层或 `lease` 内的私密字段、凭据、URL、Header、Cookie 及不支持的版本。均在租约读取前以 400 的 v2 错误拒绝，响应 no-store 且不泄露合成凭据，不发生租约表访问或网络出站。
- `leases/renew` 成功响应只含 `{version, lease}`，其中 `lease` 只含 `id`、`generation`、`expiresAt`、`renewAfter`；`leases/stop` 成功响应只含 `{version, ok}`，重复停止保持幂等。两者均为 no-store，且不包含媒体 Origin、目标地址或额外字段。

已验证命令与结果记录在交付说明中。该测试只证明本地 handler 的拒绝、最小响应和零出站边界，不替代 HPP、HGhub、私密路径的真实来源浏览器验收。

## 8. 尚未验证与后续条件

- 未连接或验证任何真实 HPP 插件、HGhub provider、HGhub Go 服务、Bridge、外部插件宿主或私密来源。
- 未运行真实 Chrome 对公开 HTTPS 来源的匿名 CORS、证书链、多级 HLS、子清单、分片、密钥、字幕、Range、重定向和断网行为验证。
- 未证明 HGhub 插件宿主的实际网络能力。需要在宿主层限制允许的方法、目的地、响应类型并禁止媒体 `HEAD`、`GET`、`Range` 或中继，之后才可申请单个 provider 试点。
- 未实现 HPP 到 v2 的适配器、HGhub 到 v2 的适配器或私密 v2 grant 与撤销。对应产品代码在本次范围外保持不动。
