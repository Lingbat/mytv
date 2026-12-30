# A1 · Worker 媒体外联现状基线（L0）

| 文档控制 | 内容 |
| --- | --- |
| 编号 | MYTV-0.17.0-A1-BASELINE |
| 性质 | **L0 现状基线**：只记录当前实现的真实数据路径，不表示满足 `strict-direct` |
| 测量日期 | 2026-12-29 |
| 基线提交 | `dev` @ `5785918`（分支 `feat/0.17.0-a1-worker`） |
| 判定标准 | `docs/architecture/README.md` §2：以“谁发起上游请求、响应体经谁送达终端”为准 |
| 响应分类依据 | `docs/architecture/operations.md`「媒体路径与插件隔离」第一条 |
| 关联路线 | `docs/architecture/roadmap.md` §3 工作包 A、§4 L0（显式记录 legacy-proxy 组，只测旧流量，不宣称满足 R2） |

## 0. 阅读须知

- 本矩阵只覆盖 Pages Worker（`src/worker/`）发起的上游请求。HGhub Go 服务（ECS）、LX/音乐解析服务（`services/lx-resolver/`）自身的上游行为属后续工作包，本矩阵只在相关行注明依赖，不在本包测量。
- `upstream` 一律用类型描述（目录/元数据 JSON、图片、HLS 清单、分片、密钥、Range、HEAD、重定向等），不记录任何真实地址、域名、token 或 Cookie。
- 分类只能取：`legacy-proxy`、`cloud-probe`、`metadata-ok`、`boundary-image-epg`、`no-egress`。
- 本文档是迁移的“反例”记录：legacy-proxy/cloud-probe 行所附测试刻意固定**现在的中转/探测行为**，strict-direct 迁移后应把这些测试翻转为“发包前拒绝”。
- 若同一函数库被多个入口使用（如 `safe-fetch.ts`），行按“库入口”单列，触发路由写在触发条件列。

## 1. 请求发起总览

Worker 的全部上游网络调用集中在以下原语（grep `await fetch(`/`connect(` 于 `src/worker/`，逐一核对）：

| 原语 | 文件 | 用途 |
| --- | --- | --- |
| `safeFetchText` / `safeFetchSample` | `src/worker/lib/safe-fetch.ts:518,616` | 受限文本抓取（订阅、插件码、CMS JSON、HLS 清单）与首分片 Range 探测 |
| `assertSafeUrl`（内含 DoH） | `src/worker/lib/safe-fetch.ts:435` | 出站前 DNS over HTTPS 校验（自身是一次上游请求） |
| `requestMedia` / `fetchMedia` | `src/worker/lib/ip-media.ts:185,157` | 播放代理的媒体抓取：普通 `fetch`（手动重定向）或内置 IP 端点的 HTTP/1.0 socket 直连 |
| HPP 媒体 `fetch` | `src/worker/routes/proxy.ts:83` | HPP 受控播放的媒体抓取（拒绝重定向） |
| HPP API 代理 `fetch` | `src/worker/routes/hpp.ts:758` | HPP 插件目录 API 转发 |
| EPG `fetch` | `src/worker/routes/epg.ts:48` | EPG JSON 抓取（带 `cf.cacheTtl` 边缘缓存） |
| VOD 目录 `fetch` | `src/worker/routes/vod.ts:245` | MacCMS JSON 搜索/详情/分类 |
| 图片抓取 | `src/worker/lib/private-image.ts:229`、`src/worker/routes/vod-meta.ts:62`、`src/worker/lib/radio-art.ts:215` | 私密封面 / TMDB 图片 / 电台台标 |
| TMDB 元数据 `fetch` | `src/worker/lib/tmdb.ts:505` | TMDB JSON（lookup/person/privacy no-store） |
| 电台健康探测 `fetch` | `src/worker/lib/radio-health.ts:96` | 电台流可达性探测（读首块） |
| 电台目录 `fetch` | `src/worker/lib/radio-browser.ts:764` | Radio Browser 镜像搜索/facets |
| 音乐解析 `postResolver` | `src/worker/lib/music-store.ts:812` | LX Resolver service binding 或 HTTPS |
| HGhub 网关 `bridge.fetch` | `src/worker/routes/hghub.ts:372`、`hghub-health.ts:180`、`hghub-frame.ts:163`、`hghub-cover.ts:129`、`hghub-admin.ts:382` | HGhub service binding（JSON） |
| HPP/通用 DoH `fetch` | `src/worker/lib/hpp-net.ts:220` | HPP 出站前 DNS 校验 |
| AI Chat `fetch` | `src/worker/lib/ai.ts:1698` | OpenAI 兼容 Chat Completions（官方 DeepSeek 域名固定于 `AI_ENDPOINT`） |

后台/定时入口：`src/worker/index.ts` 只导出 `fetch` handler（第 95–115 行），未注册 `scheduled`；三份 wrangler 配置（`wrangler.jsonc`、`wrangler.beta.jsonc`、`wrangler.worker.jsonc`）均无 `triggers.crons`。因此 Worker 侧**当前没有 cron / 定时任务类上游请求**；管理端「检测/验证来源」类入口见 C 组与 M12。

## 2. 逐入口矩阵

### 2.1 legacy-proxy（云端取媒体并转发给终端）

| 编号 | 入口 | 请求方 | 触发条件 | 上游类型 | 响应类型 | 分类 | 失败回退 | 证据 | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| L1 | `GET/HEAD /p/<token>`（播放清单分支） | Worker 路由 | 已登录用户携带有效租约/令牌播放（live/maccms/radio/music/HPP） | 直播/点播/电台/音乐媒体 CDN（.example） | 播放清单（m3u8）；响应在云端重写为子令牌 `/p/media/<id>?t=` 并回给终端 | legacy-proxy | 非 2xx/206 → 502；主机策略不匹配 → 502；`allowed()` 每次 hops 重校验；不自动换线路（换线由客户端重发 /api/play） | `src/worker/routes/proxy.ts:216,405,470-495` | 禁止（迁移点；`roadmap.md` §2 要求单独引入 v2，不改名 /p/） |
| L2 | `GET/HEAD /p/<token>`（分片/密钥/整文件/Range 透传） | Worker 路由 | 同上；客户端对子令牌请求分片、密钥、mp4/音频 Range | 媒体分片/密钥/整文件（.example）；Range 透传（仅非清单资源） | 分片/初始化片段/密钥/字幕/整文件/Range/HEAD；响应体原样转发 | legacy-proxy | 上游错误 → 502；Range 只在非清单资源转发（proxy.ts:371-374） | `src/worker/routes/proxy.ts:371-374,550-576` | 禁止 |
| L3 | `GET /p/` 点播 `.jpg` 伪装 TS 剥离 | Worker 路由 | 点播（含动态 x* 源）上游以 JPEG 头封装 TS 分片 | 媒体分片（.example，`.jpg` 路径） | 分片（MPEG-TS；云端读全量字节并按 `tsOffset` 剥离 JPEG 头） | legacy-proxy | 剥离失败（无 TS 同步字节）→ 502 | `src/worker/routes/proxy.ts:550-554`；`src/worker/routes/vod.ts:479-490` | 禁止（strict 下即使保留解析也必须由终端完成） |
| L4 | `GET/HEAD /p/` HPP 媒体抓取 `fetchHppMedia` | Worker 路由 | HPP 插件播放（token `hpp:<id>`） | HPP 媒体主机（.example，精确主机+HTTPS 443+DoH 校验） | 播放清单/分片/密钥/整文件/Range/HEAD | legacy-proxy | 重定向一律拒绝（502 hpp_redirect_blocked，不跟随）；实际落点 URL 与目标不符时经策略复核否则 403；超时 12s → 504；非 200/206 → 502 | `src/worker/routes/proxy.ts:72-126,387` | 禁止 |
| L5 | `fetchMedia`：内置 IP 端点 HTTP/1.0 socket 直连 | Worker 路由（L1/L2 底层通道） | 目标 origin 命中应用内置的公网 IP 直播端点清单时优先于普通 fetch | 内置公网 IP HTTP 端点（约 80 个，随应用打包；socket 级出站） | 清单/分片/整文件/Range/HEAD/302 重定向（手动跟随，深度 ≤3） | legacy-proxy | 失败重试注释称“负载均衡在多个已审计 CDN 端点间轮换”，但目标 URL 不变、重试同端点 3 次后抛错（见 §4 待确认 P1）；解析失败/超时 10s | `src/worker/lib/ip-media.ts:5-89,157-183`；`src/worker/lib/ip-media.ts:185-209` | 禁止（strict 需整体关闭 socket 通道） |

### 2.2 cloud-probe（云端读取媒体但只用于检测/诊断，不转发）

| 编号 | 入口 | 请求方 | 触发条件 | 上游类型 | 响应类型 | 分类 | 失败回退 | 证据 | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C1 | `POST /api/admin/subscriptions/:id/check`（CMS 条目）→ `checkVod` | 管理操作 | 管理员对订阅内 CMS 条目执行「检测」 | MacCMS 搜索/详情 JSON（.example，metadata）＋ HLS 主/子清单 GET（.example）＋首分片 Range `bytes=0-4095` GET（.example） | 目录/元数据 JSON ＋ 播放清单 ＋ 分片（仅格式检测，字节不转发） | cloud-probe | 每步失败即 failAt 返回步骤说明；不换线路、不重试媒体读取；未确认媒体主机时止步于“候选地址”不触媒体 | `src/worker/routes/subscriptions.ts:260-283`；`src/worker/lib/subscriptions.ts:733-756`；`src/worker/lib/vod-check.ts:382-449,250-292,435` | 禁止（operations.md 要求管理端源验证只做目录/候选静态校验，清单与首分片验证由授权浏览器发起） |
| C2 | `safeFetchSample`（库原语） | 管理操作（当前唯一调用方为 C1） | `checkVod` 第 5 步首分片探测 | 媒体分片 Range 0-4095（.example，仅 HTTPS、无端口、5s 超时） | 分片/初始化片段（Range 探测） | cloud-probe | 非 200/206 或无 body → 502 sample_failed；超时 504 | `src/worker/lib/safe-fetch.ts:616-651` | 禁止（strict 下该原语应拒绝媒体读取） |
| C3 | `POST /api/radio/health` → `checkRadioStreamHealth` | 登录用户 | 用户对当前电台线路触发健康检查（30s 内复用缓存） | 电台音频流（.example；GET 读首块即取消） | 音频流首块（仅首包进度检测） | cloud-probe | 失败写入 failed 状态与错误码（http_x/timeout/empty_body 等），不换线；30s 缓存命中则不再发上游请求 | `src/worker/routes/radio.ts:20-63`；`src/worker/lib/radio-health.ts:7-9,75-114,190-283` | 禁止（零字节探测也不合格，见 roadmap §4） |
| C4 | `POST /api/admin/hghub/health`（diagnose 转发） | 管理操作 | 管理端 HGhub 健康检测 | 自有 HGhub 服务（service binding，JSON 诊断结果） | 目录/元数据 JSON（诊断分阶段结果） | metadata-ok（Worker 侧仅转发；**ECS 引擎可能执行媒体探测，属工作包 A2，未在本包测量**） | 服务不可用 → 502 | `src/worker/routes/hghub-health.ts:7-8,161-196` | 保留（Worker 侧）；Engine 侧探测须由 A2 处置 |

### 2.3 metadata-ok（只取目录/元数据；含 DoH 辅助查询）

| 编号 | 入口 | 请求方 | 触发条件 | 上游类型 | 响应类型 | 分类 | 失败回退 | 证据 | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| M1 | `POST /api/play` | Worker 路由 | 用户开播 | 点播（含隐私）：MacCMS 详情 JSON（.example，经 `vodRow→one→load`）；直播/电台/音乐：仅 D1，无上游 | 目录/元数据 JSON | metadata-ok | 点播详情失败 → 502 unavailable；不探测媒体（只签发 /p/ 令牌） | `src/worker/routes/playback.ts:202,310-360`；`src/worker/routes/vod.ts:274-296` | 保留（签发属控制面） |
| M2 | `POST /api/hpp/:id/play` | Worker 路由 | HPP 用户播放签发 | 无媒体请求；仅 HPP DoH 解析校验（见 M9/D2） | DNS 校验（metadata） | metadata-ok | DNS 不可用 → 502；解析非公网/不匹配 → 403；不签发租约 | `src/worker/routes/hpp.ts:831-928`；`src/worker/lib/hpp-net.ts:258-289` | 保留 |
| M3 | `POST /api/hpp/:id/http`（受限 API 代理） | Worker 路由 | 已启用插件的前端目录请求 | 插件 apiHost（.example，精确主机、HTTPS 443、GET/HEAD/POST、DoH 校验、2 MiB 上限） | 目录/元数据 JSON/text/base64（responseType=arrayBuffer 时任意 apiHost 内容以 base64 转交前端，属插件目录数据） | metadata-ok | 重定向拒绝（502）；非 200 → 502；超预算 429 先于任何出站 | `src/worker/routes/hpp.ts:662-829,758` | 保留（需复核 arrayBuffer 路径的响应类型边界，见 §4 P3） |
| M4 | `POST /api/admin/hpp/preview` | 管理操作 | 管理员安装前预览 | 插件 .js 文本（.example，经 `inspectionUrl` 转 Raw，HTTPS、manual 重定向校验、256 KiB 上限） | 目录/元数据（代码文本） | metadata-ok | 413 超限/502/404 均回错误；不执行代码 | `src/worker/routes/hpp.ts:190-227,211` | 保留 |
| M5 | `POST /api/hghub/:op`（providers/home/search/categories/list/section/detail/resolve/observe/library/reopen/health） | Worker 路由 | 登录用户浏览/搜索/解析候选；admin 附加 observe | 自有 HGhub 服务（service binding `HGHUB_BRIDGE`→内部地址，或已配置 HTTPS 网关；JSON） | 目录/元数据 JSON（resolve 返回候选与限制；admin resolve 附候选 host） | metadata-ok（Worker 侧；**Engine 对候选 host 的探测属 A2**） | 429→busy；400→expired；422→unsupported/host_not_allowed 映射；502 source_failed；504→timeout；不回退换服务 | `src/worker/routes/hghub.ts:17-31,277-431,372` | 保留 |
| M6 | `POST /api/admin/hghub`（list/preview/install/permissions/approveCandidate/cacheStats/cacheClear/cacheConfig） | 管理操作 | 管理端插件管理 | 自有 HGhub 服务（service binding，JSON） | 目录/元数据 JSON（install/preview 含插件码往返） | metadata-ok | 400/409/502 映射；不换服务 | `src/worker/routes/hghub-admin.ts:15,214-330,363-405,382` | 保留 |
| M7 | `POST /api/admin/hghub/distribution` | 管理操作 | 分发清单/插件文件导入 | 分发清单或 .js 代码（.example，HTTPS、safeFetchText、1 MiB 上限） | 目录/元数据（清单 JSON 或代码文本） | metadata-ok | 抓取/解析失败 → 502 invalid/unavailable | `src/worker/routes/hghub-distribution.ts:7,88-113,100` | 保留 |
| M8 | `GET /api/hghub/frame` | Worker 路由 | HGhub 播放壳（iframe CSP 白名单） | 自有 HGhub 服务（service binding，JSON hosts） | 目录/元数据 JSON（返回 CSP shell HTML，不触媒体） | metadata-ok | 服务不可用 → 502 | `src/worker/routes/hghub-frame.ts:9,148-181,163` | 保留 |
| M9 | `checkHppHostResolution` / `hppMediaPolicy`（DoH 校验） | Worker 路由/库 | HPP API/播放出站前、/p/ HPP 每次媒体请求前 | 公共 DoH 解析服务（代码内固定；DNS JSON） | DNS 应答（metadata） | metadata-ok | DoH 超时/非 200/无答案/私网答案 fail-closed 拒绝 | `src/worker/lib/hpp-net.ts:8,220-289`；`src/worker/lib/hpp-store.ts:851-863` | 保留（DNS 校验属控制面；strict 需评估其本身为出站） |
| M10 | `/api/vod`、`/api/vod/sources`、`one()/related()`、`load()` | Worker 路由 | 登录用户点播浏览/搜索/详情/相关（含 /api/play 点播与隐私模式） | MacCMS JSON 搜索/详情接口（.example；内置源固定域名，动态源经 assertSafeUrl HTTPS 校验） | 目录/元数据 JSON | metadata-ok | 非 2xx/解析失败 → 502 unavailable；源级熔断 `retryAt`（连续失败 3 次冷却 60s）；多源并发降级 partial | `src/worker/routes/vod.ts:240-269,375-424` | 保留 |
| M11 | `readCategories` / `fetchXmlCatalogue`（分类 ac=list） | Worker 路由 | /api/vod 带 compact=1 之外的目录加载 | MacCMS JSON 或 XML 分类接口（.example；XML 路径 HTTPS-only、0 重定向） | 目录/元数据 JSON/XML | metadata-ok | 失败返回空分类（422/解析失败）或抛 502；XML 跳转一律拒绝 | `src/worker/lib/vod-categories.ts:97-140`；`src/worker/lib/xml-catalog.ts:1356-1400` | 保留 |
| M12 | `/api/music/*`（search/recommendations/charts/recommend-tags/sheets/hot-search/entity/tracks/lyric）→ `postResolver` | Worker 路由 | 登录用户音乐目录/解析 | LX 解析服务（service binding `LX_RESOLVER` 或已配置 HTTPS 网关；JSON） | 目录/元数据 JSON（曲目地址等敏感字段留在服务端） | metadata-ok（**LX/MusicFree 引擎的 audio-info 样本探测属 A2/LX 审计，见 README §2**） | 解析失败/超限 → 502/503；不换引擎 | `src/worker/routes/music.ts:67-77,680-695`；`src/worker/lib/music-store.ts:772-830,812` | 保留 |
| M13 | `/api/radio/search`、`/api/radio/facets` | Worker 路由 | 登录用户电台目录搜索 | 电台目录镜像（.example，多个镜像按序尝试；JSON） | 目录/元数据 JSON | metadata-ok | 镜像逐个回退；全部失败返回缓存（stale）或 502 | `src/worker/routes/radio.ts:20,67-70`；`src/worker/lib/radio-browser.ts:743-800` | 保留 |
| M14 | `/api/ai/chat`（含 TMDB toolkit） | Worker 路由 | 登录用户 AI 助手 | OpenAI 兼容 Chat Completions（官方 AI 服务域名固定于 `AI_ENDPOINT`）；TMDB 元数据 JSON | 目录/元数据 JSON（聊天补全） | metadata-ok | 5xx/解析失败 → AI 不可用错误；配额先行 | `src/worker/routes/ai.ts:202`；`src/worker/lib/ai.ts:28,1667-1700`；`src/worker/lib/ai.ts:1201`（TMDB 工具经 tmdb.ts） | 保留 |
| M15 | `/api/vod/meta`、`/api/vod/people/*`、隐私详情（`tmdbLookupNoStore`） | Worker 路由 | 登录用户元数据增强 | TMDB 元数据 JSON（代码内固定官方 API 域名；重定向拒绝） | 目录/元数据 JSON | metadata-ok | 凭据缺失/不可用 → 功能降级（不查 TMDB） | `src/worker/routes/vod-meta.ts:165-230,179,224`；`src/worker/routes/vod-people.ts:75,91`；`src/worker/routes/privacy.ts:586`；`src/worker/lib/tmdb.ts:140,505` | 保留 |
| M16 | `/api/sources/*`（inspect/preview/refresh/create）、`/api/admin/subscriptions`（create/refresh）、`/api/admin/radio`（载入/刷新/更换 URL） | 管理操作 | 直播/电台订阅文档导入与刷新 | 订阅文档 m3u/txt（.example；safeFetchText，部分 httpsOnly） | 目录/元数据（订阅文档文本；按 operations.md 定义，订阅内频道地址列表属于配置，非 HLS 播放清单） | metadata-ok | 失败记 refresh_error（错误消息脱敏 URL）；不重试 | `src/worker/routes/sources.ts:37-55,138-140,174-191,185,344-380,359`；`src/worker/lib/subscriptions.ts:295-310,304`；`src/worker/lib/radio-admin-store.ts:513-520,1005-1022,1046-1055` | 保留（strict 下需收紧为授权目录来源） |
| M17 | DoH（`safe-fetch` 内嵌） | Worker 库 | `assertSafeUrl`/`safeFetchText` 对每个新主机名的出站前校验（含每跳重定向） | 公共 DoH 解析服务（代码内固定；DNS JSON） | DNS 应答（metadata） | metadata-ok | DoH 不可用 fail-closed 拒绝（502 source_dns_unavailable）；60s 结果缓存 | `src/worker/lib/safe-fetch.ts:330-360,403-420,435-454` | 保留（评估 strict 是否要求私有 DoH） |

### 2.4 boundary-image-epg（图片/EPG）

| 编号 | 入口 | 请求方 | 触发条件 | 上游类型 | 响应类型 | 分类 | 失败回退 | 证据 | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B1 | `GET /api/epg` | Worker 路由 | 登录用户查节目单（仅默认源频道名；进程内缓存 2–15 分钟） | EPG JSON 服务两个（央视官方 EPG 与第三方聚合 EPG，均为代码内固定；GET；带 `cf.cacheTtl` 边缘缓存 600s） | EPG（JSON；512 KiB 上限） | boundary-image-epg（与直播媒体主机不同主机、不同路径；仅 JSON） | 第一个源失败回退第二个源；两者皆败 → 旧缓存 stale 或 502 | `src/worker/routes/epg.ts:47-64,48` | 保留（需按权限/预算分类放行） |
| B2 | `GET /api/vod/image/private` → `fetchPrivateImage` | Worker 路由 | 隐私点播封面/背景图（HMAC token 绑定授权） | 图片（.example；可与点播媒体同 CDN 域名段，见 vod.ts artwork 域名白名单，属“同主机/同路径”需注明场景） | 图片/封面（magic bytes 校验、4 MiB 上限、no-store） | boundary-image-epg（与媒体同主机可能性：媒体主机即同一 CDN 域名） | 非 200/非图片/超限 → 502；DNS fresh fail-closed | `src/worker/routes/vod.ts:374-389,110-112`；`src/worker/lib/private-image.ts:27,219-260,405` | 保留（按 operations.md 图片路径单独授权） |
| B3 | `GET /api/vod/image`（TMDB 图片代理） | Worker 路由 | 点播详情页 TMDB 海报（部分网络无法直连 TMDB） | TMDB 图片 CDN（代码内固定官方域名与固定尺寸白名单） | 图片/封面（流式转发，public max-age=86400） | boundary-image-epg（图片主机独立于媒体） | 非 2xx/非 image → 502；重定向拒绝 | `src/worker/routes/vod-meta.ts:20-63,62` | 保留 |
| B4 | `GET /api/hghub/cover` | Worker 路由 | HGhub 条目封面（ticket 换 URL） | ①自有 HGhub 服务（service binding，JSON URL）；②图片（.example，`fetchPrivateImage` 校验）；③平台 KV 封面缓存（非上游） | 图片/封面 | boundary-image-epg | 桥接失败 → 502；图片校验失败 → 502；缓存 TTL 可选 | `src/worker/routes/hghub-cover.ts:13,112-166,129,162` | 保留 |
| B5 | `GET /api/radio/art/:stationId` | Worker 路由 | 电台台标（URL 留在服务端） | 电台台标图片（.example；assertSafeUrl 逐跳校验） | 图片/封面 | boundary-image-epg（与电台音频流可能同主机不同路径，属“同主机”需注明场景） | 非 200/超时 → 404/502；重定向逐跳校验 | `src/worker/routes/radio.ts:21,70-95`；`src/worker/lib/radio-art.ts:188-270,207,215` | 保留 |

### 2.5 no-egress（无上游请求）

| 编号 | 入口 | 请求方 | 触发条件 | 上游类型 | 响应类型 | 分类 | 失败回退 | 证据 | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| N1 | `POST /api/play/renew`、`POST /api/play/stop`、`POST /api/play/started` | Worker 路由 | 租约续期/释放/起播上报 | 无（仅 D1/审计） | 无 | no-egress | — | `src/worker/routes/playback.ts:362-411,413-443` | 保留 |
| N2 | `GET /api/live/sources`、`GET /api/live/catalog` | Worker 路由 | 登录用户直播目录 | 无（仅 D1） | 无 | no-egress | — | `src/worker/routes/live.ts:20-46` | 保留 |
| N3 | `GET /api/radio/catalog` | Worker 路由 | 登录用户电台目录 | 无（仅 D1；内置目录初始化为 DB 写入） | 无 | no-egress | — | `src/worker/routes/radio.ts:70-72` | 保留 |
| N4 | `GET /api/v1/sources/*`（capabilities/home/search/categories/detail/episodes/health/playback） | Worker 路由 | 跨端兼容目录与播放签发 | 无直接上游：`delegateVod`/`internalRequest` 进程内转调 `/api/vod` 与 `/api/play`（其元数据外联已计入 M10/M1），playback 仅签发 | 无 | no-egress（间接复用 M10/M1，未新增入口） | — | `src/worker/routes/v1-sources.ts:457-470,491-499,718-782` | 保留 |
| N5 | `GET /api/admin/health`、`POST /api/health` | Worker/客户端 | 管理端线路统计、客户端健康上报 | 无（仅 D1 记录客户端自报数据） | 无 | no-egress | — | `src/worker/routes/health.ts:10-46` | 保留 |
| N6 | `POST /api/remote` | Worker 路由 | 遥控配对/轮询/指令 | 无（仅 D1） | 无 | no-egress | — | `src/worker/routes/remote.ts:6-62` | 保留 |
| N7 | `/api/admin/source-config/*`（export/preview/import） | 管理操作 | 源配置导出导入 | 无（文本校验；url 输入仅 `validateSourceUrl` 同步校验，不抓取） | 无 | no-egress | — | `src/worker/routes/source-config-sync.ts:14-24,71-95` | 保留 |
| N8 | 其余控制面路由（auth、admin-users、preferences、sync、privacy 的非 TMDB 部分、admin-integrations 凭据管理、subscriptions 的非 check 分支等） | Worker 路由 | — | 无上游请求（grep 核对无 fetch/safeFetch 调用） | 无 | no-egress | — | `src/worker/routes/auth.ts`、`admin-users.ts`、`preferences.ts`、`sync.ts`、`subscriptions.ts:37-255`、`admin-integrations.ts`、`privacy.ts:50-585` | 保留 |

### 2.6 无外联的库文件（要求逐个核对）

| 编号 | 文件 | 结论 | 证据 |
| --- | --- | --- | --- |
| K1 | `src/worker/lib/source-inspect.ts` | 纯静态检查与 GitHub 页面→Raw 的 URL 变换，无网络调用（抓取由调用方执行） | `src/worker/lib/source-inspect.ts:181,915`；grep 无 fetch |
| K2 | `src/worker/lib/live-source-analysis.ts` | 纯播放列表分析/合并/指纹，无网络调用 | 文件头 1–60；grep 无 fetch |
| K3 | `src/worker/lib/hpp-meta.ts` | HPP 插件码静态解析（meta/runtime/review），无网络调用 | `src/worker/lib/hpp-meta.ts:837,1425,1442`；grep 无 fetch |
| K4 | `src/worker/lib/media-contract.ts` | 类型与投影，无网络调用 | `src/worker/lib/media-contract.ts:1-76` |
| K5 | `src/worker/lib/playlist.ts` | 播放列表文本解析，无网络调用 | `src/worker/lib/playlist.ts:65,494`；grep 无 fetch |
| K6 | `src/worker/lib/hpp-store.ts` | 插件存储/校验/策略；无直接上游（策略内 DoH 走 hpp-net，见 M9；`runtimeSourceFor` 仅查 D1） | `src/worker/lib/hpp-store.ts:851-863,906-917` |

## 3. 分类汇总与测试映射

### 3.1 行数汇总

| 分类 | 行数 |
| --- | --- |
| legacy-proxy | 5（L1–L5） |
| cloud-probe | 4（C1–C4；C4 Worker 侧计 metadata-ok，Engine 侧归 A2，此处按“含探测依赖”计入 cloud-probe 组） |
| metadata-ok | 17（M1–M17，含 DoH 辅助行 2 条） |
| boundary-image-epg | 5（B1–B5） |
| no-egress | 8 组（N1–N8，覆盖 17 个路由文件）＋ 无外联库 6（K1–K6） |
| 未分类/待确认 | 5（P1–P5，见 §4；P4/P5 为主控决策项） |

### 3.2 测试映射（每个 legacy-proxy / cloud-probe 行至少一条）

| 行 | 测试文件 · 用例 |
| --- | --- |
| L1 | `tests/unit/baseline-a1-legacy-proxy.test.ts` ·「L0 现状基线：/p/ 播放清单由 Worker 发起上游 GET 并云端重写为子令牌（strict-direct 迁移后应改为拒绝）」 |
| L2 | `tests/unit/baseline-a1-legacy-proxy.test.ts` ·「L0 现状基线：/p/ 分片与 HEAD 透传由 Worker 发起上游请求并携带 Range（strict-direct 迁移后应改为拒绝）」 |
| L3 | `tests/unit/baseline-a1-legacy-proxy.test.ts` ·「L0 现状基线：点播 .jpg 伪装 TS 由 Worker 读取全量字节并剥离头部（strict-direct 迁移后应改为拒绝）」 |
| L4 | `tests/unit/baseline-a1-legacy-proxy.test.ts` ·「L0 现状基线：HPP 媒体由 Worker 发起上游 GET 且重定向被拒绝不跟随（strict-direct 迁移后应改为拒绝）」 |
| L5 | `tests/unit/baseline-a1-legacy-proxy.test.ts` ·「L0 现状基线：内置 IP 端点经 socket HTTP/1.0 直连抓取媒体（strict-direct 迁移后应改为拒绝）」 |
| C1 | `tests/unit/baseline-a1-cloud-probe.test.ts` ·「L0 现状基线：订阅检测 checkVod 云端读取 HLS 清单与首分片（strict-direct 迁移后应改为拒绝）」 |
| C2 | `tests/unit/baseline-a1-cloud-probe.test.ts` ·「L0 现状基线：safeFetchSample 以 Range bytes=0-4095 探测媒体分片（strict-direct 迁移后应改为拒绝）」 |
| C3 | `tests/unit/baseline-a1-cloud-probe.test.ts` ·「L0 现状基线：/api/radio/health 云端 GET 音频流读取首块（strict-direct 迁移后应改为拒绝）」 |
| C4 | Worker 侧仅转发（无媒体行为），依赖 A2；未新增用例 |
| B1 | `tests/unit/baseline-a1-boundary-media.test.ts` ·「L0 现状基线：/api/epg 仅抓取 EPG JSON，不读取媒体清单或分片」 |
| B2–B5 | B3 由 `baseline-a1-boundary-media.test.ts` ·「L0 现状基线：TMDB 图片代理仅流式转发图片」固定；B2/B4/B5 与现有 `hghub-cover.test.ts`、`radio-*` 覆盖重叠，未重复造例（待确认 P4） |

## 4. 未分类 / 待确认

| 编号 | 发现 | 原因与建议 |
| --- | --- | --- |
| P1 | `requestMedia` 的“负载均衡轮换”重试疑似无效：`ip-media.ts:192-194` 在 `unsupported endpoint` 失败后 `continue`，但目标 URL 与 origin 不变，重试命中同一端点 3 次后仍抛错；与注释“负载均衡会在多个已审计 CDN 端点间轮换”的意图不符 | 未修改生产代码。建议主控确认：该重试是历史残留还是需要由上游 302 才换端点（当前代码只在 redirect 分支改 target） |
| P2 | `/p/` 对非 HPP 媒体手动跟随重定向最多 5 跳（`ip-media.ts:186-207`），每跳重校验 `allowed`/`validateSourceUrl`，但 HTTPS 强制仅对点播 x* 动态源生效（`proxy.ts:404`）；内置 live 源允许 http。这与 operations.md「非 HTTPS 重定向」的 strict 要求之间的差距是已知迁移点，不是新 bug | 记录为迁移输入，不阻塞 |
| P3 | `/api/hpp/:id/http` 的 `responseType=arrayBuffer` 允许把 apiHost 任意 ≤2 MiB 内容以 base64 交给前端（`hpp.ts:793-798`）。apiHost 与 mediaHost 分离，理论上插件目录 API 不应出现媒体，但响应类型未按 operations.md 分类强制校验 | 建议后续为 HPP API 代理增加内容类型边界或纳入契约工作包 B |
| P4 | 任务要求的“boundary-image-epg 至少一条测试”由 B1（EPG）与 B3（TMDB 图片）满足；B2/B4/B5（私密封面、HGhub 封面、电台台标）未新增独立反例，行为由现有 `hghub-cover.test.ts`、`private-image` 相关测试与 radio 测试覆盖 | 如需逐行反例，可由主控决定是否补齐 |
| P5 | `vod-check.ts` 的搜索/详情/清单/分片四步都在云端执行（含 `safeFetchSample`），与 operations.md 零云媒体验收第 3 条「管理端源验证只做目录和候选静态校验」直接冲突，是 strict 迁移必须删除/拆分的行为 | 已在 C1/C2 行标注“禁止”，测试固定现状供翻转 |

## 5. 与架构文档的不一致（摘要）

1. `README.md` §2 已把 `/p/`、代理与计划列为迁移点，本基线量化确认：`/p/` 是当前唯一的云端媒体转发通道（L1–L5），其中 HPP（L4）已有“拒绝重定向”收紧，其余 live/vod/radio/music 仍为手动重定向跟随 + 全量转发。
2. `operations.md` 定义的媒体类（清单、分片、密钥、Range、HEAD、重定向）在当前 Worker 中除 HPP 外均可到达云端；`safeFetchSample`（C2）是明确的云端 Range 媒体读取。
3. Worker 自身无 cron（`index.ts` 无 `scheduled`；wrangler 无 triggers），operations.md 中「定时任务和监控阻止访问」目前在 Worker 层 vacuously 成立；真正的后台媒体探测风险在 HGhub/ECS 与 LX resolver（A2 范围）。
