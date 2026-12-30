# A2 · ECS 侧媒体出站基线（L0 现状测量）

| 项 | 值 |
| --- | --- |
| 架构编号 | MYTV-SAD-001（`docs/architecture/README.md` §2、`contracts.md` §1 `strict-direct` 段） |
| 性质 | **L0 现状基线。本文只记录当前实现的出站行为，不代表满足 `strict-direct`。** |
| 测量日期 | 2026-12-29 |
| 基线提交 | `dev` → `5785918`（Merge 0.16.6.4 audio volume fix into dev），分支 `feat/0.17.0-a2-ecs` |
| 范围 | ECS 侧 LX/MusicFree Resolver（Node）、LX Bridge Worker、HGhub Go 服务、HGhub Bridge Worker |
| 方法 | 逐入口源码审查 + `httptest`/注入 `fetchImpl` 的本地回环测试固定现状；不访问真实网络 |

分类口径（与 `docs/architecture/operations.md` §媒体路径与插件隔离一致）：

- `legacy-proxy`：云端取媒体并转发/改写后给终端。
- `cloud-probe`：云端读取媒体（含清单位置探测、样本读取）或对媒体主机做连接级探测，仅用于诊断/校验/补全元数据。
- `metadata-ok`：只取目录/元数据 JSON 或脚本元数据。
- `boundary-image`：封面/图片路径；注明封面主机是否与媒体主机隔离。
- `no-egress`：无上游请求（固定内部通道或纯本地处理）。

> 判定依据是**谁发起上游请求、响应体经谁送达终端**。表中 `.example.com`/`.example.test` 均为占位域名，不指向任何真实地址；不记录真实服务 ID、token 或 Cookie。

## 1. 矩阵

| 编号 | 入口（服务/函数/路由） | 请求方 | 触发条件 | 上游类型 | 响应类型 | 分类 | 失败回退 | 证据 file:line | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | Resolver `POST /resolve`（`verify=true` 默认） | Worker 经 LX Bridge | 音乐取链 | 插件直链 `*.example.com`（`allowHosts` 白名单） | 音频文件样本（`GET Range: bytes=0-4095`）+ 手动重定向逐跳校验 | `cloud-probe` | 域名解析非公网→`resolve_failed` 502；白名单外主机→502；重定向超限/缺 Location→502；超时→`timeout` 504；上游非 200/206 或 HTML 类→`resolve_failed` 502，换下一 quality/脚本 | services/lx-resolver/server.mjs:2510、server.mjs:2392-2399、server.mjs:561、server.mjs:588、server.mjs:576 | 需拆分：resolve 元数据签发与直链探测分离；探测在 strict 环境发包前拒绝 |
| E02 | Resolver `POST /resolve`（`verify=false`） | Worker 经 LX Bridge | 显式关闭校验的取链 | 仅插件沙箱上游（见 E04） | 沙箱响应（元数据/直链） | `metadata-ok`（直链本身未探测；沙箱通道见「待确认」A-1） | 脚本失败→mapHostError（504/502 等），负缓存 | server.mjs:2510、2515、2501、2331 | 保留（需按 E04 拆分插件出站边界） |
| E03 | Resolver `POST /audio-info` | Worker 经 LX Bridge | 音频信息探测 | HLS 清单 `*.example.com` 或音频文件 `*.example.com` | HLS 清单（≤256 KiB `GET` 无 Range）或音频样本（`GET Range: bytes=0-131071`，128 KiB） | `cloud-probe` | 先以 `verify:false` 解析取直链；探测域名非公网→502；非 200/206→`resolve_failed`（HTTP 状态）；压缩编码≠identity→502；超时→504 | server.mjs:2570、2613、882、888、820-826、898 | 需拆分：audio-info 为独立探测能力，strict 解析链路不调用；迁移期间独立开关 |
| E04 | Resolver 插件沙箱上游通道（`lx.request` / `axios` → `hostFetch` + `fetchWithValidatedRedirects`） | Resolver 宿主代替脚本发起 | 脚本在 search/musicUrl/getMediaSource/getLyric/实体与榜单等调用内的任意请求 | 插件自定域（受 `allowHosts`、DNS 非公网拒绝、单次调用 ≤16 请求、响应 ≤4 MiB 约束） | 插件自定（文本/JSON/二进制≤4 MiB，无法按类型区分） | `metadata-ok`（当前主要用途；类型不可由 Resolver 判定，见「待确认」A-1） | 白名单/私网拒绝→脚本收到错误；重定向逐跳校验；超时回收整树 | lx-host.mjs:503、518、220-236；musicfree-host.mjs:428、457；server.mjs:2223-2235 | 需拆分：按操作（目录/解析/媒体）约束出站目的地与响应类型，媒体类响应在 strict 下拒绝 |
| E05 | Resolver `POST /search`、`/entity`、`/lyric`、`/top-lists`、`/top-list-detail`、`/recommend-tags`、`/recommend-sheets`、`/hot-search` | Worker 经 LX Bridge | 目录/搜索/歌词/榜单 | 插件沙箱上游（经 E04） | 目录/元数据 JSON | `metadata-ok` | 多脚本候选轮询；失败映射 mapHostError；无能力→`not_supported` | server.mjs:2647、2827、2928、3059、3075、3140、3156、3218；路由表 server.mjs:3322-3330 | 保留（受 E04 约束） |
| E06 | Resolver 咪咕播放字段补全（`lookupMiguPlaybackFields`） | Resolver 内部（resolve 流程） | `mf-migu` 缺 `copyrightId` 时 | 插件沙箱 `search`（经 E04） | 元数据 JSON | `metadata-ok` | 命中/负缓存（successTtl/negativeTtl）；失败→`MiguMetadataError` 跳过该脚本 | server.mjs:2278、2311-2320 | 保留（元数据用途；受 E04 约束） |
| E07 | Resolver `GET /health`、`GET /scripts` | Worker 经 LX Bridge | 健康与注册表查询 | 无上游（本进程状态/注册表） | JSON | `no-egress` | — | server.mjs:3344-3361、2245、3234、3263 | 保留 |
| E08 | Resolver 封面/artwork 字段 | Worker 经 LX Bridge | 搜索/实体响应规范化 | 无上游（`artwork` URL 原样返回） | 图片 URL 字符串 | `boundary-image`（云端不取图；封面主机未与媒体主机隔离，由终端直接访问） | — | server.mjs:934-943（`normalizeArtwork`） | 保留；strict 评审需把封面主机纳入 `mediaOrigins`/资源范围治理 |
| E09 | Resolver 探针 CLI `probe.mjs --live` | 人工运维（非服务请求路径） | 显式带 `--live` 运行 CLI | 插件直链 `*.example.com` + 平台真实搜索 | 音频样本（`GET Range: bytes=0-4095`，全局 `fetch`，12 s 超时）+ 搜索/取链 | `cloud-probe` | try/catch 返回 `{ok:false}` 并继续；不自动重试 | services/lx-resolver/probe.mjs:52-72、123-152 | 禁止在生产 ECS 常态使用；仅限离线/受控环境或改为 `--live` 白名单化评审 |
| E10 | LX Bridge Worker `deploy/lx-bridge/src/index.mjs`（全部 11 条路由） | Pages/Worker 调用方 | 每次内部调用 | 固定 `http://localhost:17895`（VPC 私网通道），无客户端可控 URL | JSON（转 Resolver 响应） | `no-egress` | 3xx/非 JSON/超限/超时→502/504 固定错误码；不跟随重定向 | deploy/lx-bridge/src/index.mjs:12-25、181-185、204-208、216-235 | 保留 |
| E11 | HGhub `/v1/resolve`（`media.resolvePlayback` → `selectDirect`） | Worker 经 HGhub Bridge | 播放解析 | 插件宿主进程自行出网（见 E12）+ `selectDirect` 仅 DNS 查询（`*.example.com`） | 插件返回 `streams`；云端不读媒体字节，返回 `mode:"direct"` URL | `metadata-ok`（Go 侧无媒体请求；插件出站见「待确认」A-2） | DNS 失败→`dns_failed`；结构不安全/非准入主机→`host_not_allowed`/`unsupported` 422；插件失败→502/504 | services/hghub/main.go:347-355、media.go:49、media.go:117、media.go:207-229 | 保留（直链模式符合目标；插件出站需并入 A-2 审计） |
| E12 | HGhub 插件宿主调用（`callHost`/`callRatedHost`、runtime pool） | HGhub Go 进程 | home/search/categories/list/detail/section/resolve/diagnose 每次 | 外部宿主二进制 + 插件代码，网络由插件执行（仓库内不可测，目的与响应类型未知） | 插件自定 | `metadata-ok`（按方法白名单语义；实际出站见「待确认」A-2） | 16 s 上下文超时、单并发槽、宿主协议错误→拒绝；非白名单方法→拒绝 | services/hghub/host.go:21-29、host.go:33-58、main.go:66-69、cache_runtime.go:159-172 | 需拆分：插件出网边界必须具备可审核的目的地/响应类型约束后才能进入 strict |
| E13 | HGhub `/v1/home`、`/v1/search`、`/v1/categories`、`/v1/list`、`/v1/detail`、`/v1/section` | Worker 经 HGhub Bridge | 目录浏览 | 插件宿主（经 E12） | 目录/元数据 JSON | `metadata-ok` | 16 s 超时→504；插件失败→502；参数/句柄校验失败→400 | main.go:304-321、main.go:328-344、catalog.go:12-77 | 保留 |
| E14 | HGhub 目录缓存（`cache_metadata.go`/`cache_store.go`/`cache_runtime.go`） | HGhub 内部 | 请求命中或后台刷新 | 无额外上游（刷新即重放 E12 元数据调用；`resolvePlayback` 永不入持久缓存） | 白名单元数据字段；封面以 URL 字符串对象存储，不取图 | `metadata-ok`（缓存对象为元数据，不含媒体） | 过期/代次失效→重新 invoke；响应超限→不入库 | cache_runtime.go:159-172、cache_runtime.go:182、cache_runtime.go:248-303、cache_metadata.go:17-46、cache_metadata.go:265-274 | 保留 |
| E15 | HGhub `/v1/cover` | Worker 经 HGhub Bridge | 封面票据兑换 | 无上游（本地票据→URL + cacheKey） | JSON（封面 URL 字符串） | `boundary-image`（云端不取图；封面主机未与媒体主机隔离，缓存键按 URL 生成） | 票据过期/无效→404 | main.go:192-199、cache_admin.go:11-33 | 保留；strict 评审需治理封面主机范围 |
| E16 | HGhub `/v1/observe` | Worker（含浏览器观察票据） | 分片主机观察上报 | 无上游（仅记录候选主机） | JSON | `no-egress` | 参数/票据无效→400 | main.go:201-220、main.go:369-377 | 保留 |
| E17 | HGhub `/v1/frame` | Worker | frame 策略查询 | 无上游（本地票据→hosts） | JSON 策略 | `no-egress` | 票据无效→400 | main.go:222-234 | 保留 |
| E18 | HGhub `/v1/diagnose`（管理员） | Worker（`X-MyTV-Admin: 1`） | 管理端诊断 | 插件宿主全链路（home→detail→`media.resolvePlayback`，经 E12）+ `selectDirect` 对候选媒体主机做 DNS 查询（经 `net.DefaultResolver`） | 插件元数据 + DNS 探测；**不读媒体字节、无 HTTP 媒体请求** | `cloud-probe`（诊断用途；Go 侧仅 DNS 级探测，插件出站另计 A-2） | 单诊断槽；busy→`busy`；超时→`timeout`；`host_not_allowed`→记候选 | services/hghub/diagnose.go:224、diagnose.go:180-196、diagnose.go:62-96 | 保留（管理端诊断），但 strict 解析链路不得调用诊断/取样（contracts.md §1）；与 E11 解析路径保持分离 |
| E19 | HGhub `/v1/manage` → `approveCandidate` | 管理端 Worker | 候选主机准入 | 候选主机 `*.example.com`：DNS 解析 + 逐地址 TLS 握手 443（首个成功即停止；`probeApprovalHTTPS`，无 HTTP 请求、不读媒体） | 无响应体（连接级探测） | `cloud-probe`（主机准入握手；按 contracts §1 属出站治理延伸，但确为对媒体候选主机的真实连接） | DNS 失败/非公网/全部地址握手失败→`candidate_host_rejected` 422；8 s 超时 | services/hghub/approval.go:153-192、approval.go:90-96 | 保留（准入校验），strict 评审需确认握手不出于媒体域名以外用途 |
| E20 | HGhub `/v1/manage`（其余动作）、`/v1/library`、`/v1/reopen`、`/v1/revoke` | Worker | 管理/收藏/撤销 | 无上游 | JSON | `no-egress` | 参数/权限校验失败→4xx | management_http.go:22-80、main.go:240-265 | 保留 |
| E21 | HGhub Bridge Worker（`services/hghub/bridge/worker.mjs` 全部操作） | Pages 私有绑定调用 | 每次内部调用 | 固定 `http://localhost:17896/v1/`（VPC 通道），无客户端可控 URL | JSON（≤256 KiB） | `no-egress` | 3xx/非 JSON/超限/超时→固定错误码；不跟随重定向 | services/hghub/bridge/worker.mjs:7-9、150-158、181-210 | 保留 |

## 2. 分类汇总

| 分类 | 行数 | 编号 |
| --- | --- | --- |
| `cloud-probe` | 5 | E01、E03、E09、E18、E19 |
| `legacy-proxy` | 0 | —（ECS 侧未发现云端取媒体并转发/改写给终端的路径） |
| `metadata-ok` | 8 | E02、E04、E05、E06、E11、E12、E13、E14（其中 E04/E12 含插件沙箱待确认项） |
| `boundary-image` | 2 | E08、E15 |
| `no-egress` | 6 | E07、E10、E16、E17、E20、E21 |

> 合计 21 行 + 2 条待确认事项（A-1、A-2）。「未分类/待确认」条目数：2。

关键结论：

1. **ECS 云端直接读取媒体字节的入口只有三个语义组**：Resolver `resolve` 直链校验（E01）、`audio-info` 音频探测（E03）、探针 CLI `--live`（E09）。三者均为 `GET` + Range 采样，均属 strict 目标下的禁止项，需拆分或关闭。
2. **HGhub Go 服务本身没有任何 HTTP 媒体请求**：resolve 与 diagnose 只做 DNS 查询（E11、E18），approveCandidate 只做 TLS 握手（E19）。真正的媒体/元数据出站都在外部插件宿主进程内（E12/A-2）。
3. **两个 Bridge Worker 均无媒体出站**（E10、E21）：固定内部通道、JSON-only、拒绝重定向与超限响应。
4. **缓存只存白名单元数据**（E14），`media.resolvePlayback` 被显式排除在持久缓存外（cache_runtime.go:182）。

## 3. 未分类 / 待确认

- **A-1 · Resolver 插件沙箱请求类型不可判定（E04）**。`lx-host.mjs:503` 与 `musicfree-host.mjs:428` 的 `hostFetch` 对脚本的任意请求做白名单、DNS 与重定向校验，并允许读取最多 4 MiB 响应体（lx-host.mjs:544-556 附近 `readResponseBytes`；具体上限 `maxResponseBytes`）。Resolver 无法区分脚本请求的是目录 JSON 还是媒体字节；若插件在 `musicUrl` 内自行 `GET` 直链（部分音源脚本为获取 Cookie/会话这样做），云端就会经沙箱读到媒体。**待确认：各已注册插件实际出站清单；strict 迁移需按操作类型限制响应类型或在宿主层拒绝媒体响应。未做任何真实网络验证。**
- **A-2 · HGhub 插件宿主出站不可测（E12）**。`host.go` 通过外部二进制运行插件（`exec.CommandContext`，host.go:56-58），网络行为完全由插件二进制与插件代码决定，仓库内没有该宿主的实现。本基线只能确认 Go 侧不发起媒体请求（E11/E18）。**待确认：宿主二进制的网络能力与每插件实际出站；涉及真实部署标识，不入库。**

其他记录（非阻塞）：

- diagnose.go:224 直接使用 `net.DefaultResolver.LookupIPAddr`，而 resolve 路径使用可注入的 `s.lookupIP`（main.go:66、main.go:355）。这导致诊断路径的 DNS 探测在测试中只能通过替换全局 `net.DefaultResolver` 固定（本任务 `media_baseline_test.go` 采用该方式）。疑似与 resolve 路径不一致，未修改生产代码，仅记录。
- probe.mjs `--live` 使用全局 `fetch` 且允许平台真实搜索（probe.mjs:123-152），超出了纯静态审查的定位；属运维工具，本基线未运行、未验证。

## 4. 基线测试（反例）映射

| 矩阵行 | 测试 | 说明 |
| --- | --- | --- |
| E01 | `tests/unit/baseline-a2-resolver.test.ts` → `L0 baseline A2 resolver > resolve default verify issues media probe GET with Range (cloud-probe)` | 注入 `fetchImpl` 记录出站，断言 `GET` + `Range: bytes=0-4095` |
| E03 | 同上 `audio-info progressive issues 128KiB sample GET with Range (cloud-probe)` 与 `audio-info hls issues manifest GETs without media-byte relay (cloud-probe)` | 分别覆盖渐进式与 HLS 分支 |
| E02/E05/E06 | 同上 `resolve verify=false does not probe media`、`search and lyric issue metadata-only sandbox requests without Range (metadata-ok)` | 断言无媒体探测请求 |
| E11 | `services/hghub/media_baseline_test.go` → `TestBaselineL0ResolveSelectDirectPerformsDNSLookupOnlyAndReturnsDirect` | 注入 lookup 记录，断言仅 DNS、返回 `mode:"direct"` |
| E18 | 同上 `TestBaselineL0DiagnoseUsesDefaultResolverDNSProbeForStreamSelection` | 诊断链路经全局 resolver 发起 DNS 拨号且无媒体 HTTP |
| E19 | 同上 `TestBaselineL0ApprovalCandidateVerifiesHostViaDNSAndTLSProbe` | 注入 probe 记录，断言 DNS + 逐地址准入探测（首个成功即停止，全部失败拒绝） |
| E14 | 同上 `TestBaselineL0CatalogCacheStoresMetadataOnlyAndPlaybackResolutionBypassesCache` | 断言 `resolvePlayback` 不入缓存、目录元数据入缓存 |
| E10 | `services/hghub/bridge/worker.baseline.test.mjs`（两条用例固定 JSON-only 转发与媒体响应拒绝） | `node --test` |
| E21 | 同上 | 同上 |
| E09、E12 | 无测试 | CLI 与外部插件宿主，见待确认/未验证 |

所有测试仅使用注入 `fetchImpl`/`httptest`/本地回环与 `.example` 占位域名，不访问真实网络。

## 5. 验证方式

```sh
npx vitest run tests/unit/baseline-a2-resolver.test.ts
(cd services/hghub && go test -run 'TestBaselineL0' ./...)
(cd services/hghub && go vet ./...)
node --test services/hghub/bridge/worker.baseline.test.mjs
```

测量为静态审查 + 上述本地测试；未验证项见 §3 与 §4。
