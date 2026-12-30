# A3 · 浏览器侧媒体数据路径基线（L0 现状）

| 文档控制 | 内容 |
| --- | --- |
| 性质 | L0 现状基线。**不表示满足 strict-direct**；大量入口仍属 `legacy-proxy`（同源 `/p/` 经云端中继）。 |
| 测量日期 | 2026-12-29 |
| 基线提交 | `dev` @ `5785918`（0.16.6.4 合入 dev），分支 `feat/0.17.0-a3-client` |
| 依据 | [架构总览 §2](../README.md) · [契约 §1/§6](../contracts.md) · [运维「媒体路径与插件隔离」与验收 §2–3](../operations.md) · [路线图 §3/§4 L0](../roadmap.md) |
| 判定口径 | **谁发起上游请求、响应体经谁送达终端**。浏览器请求同源 `/p/<token>` 再由 Worker 转发 = `legacy-proxy`；浏览器直接向来源 HTTPS 发起 = 终端直连（`direct-ok` 候选）。 |

本文只记录现状，不改变任何默认行为；示例一律使用 `.example` 域名与路径形态，不包含真实地址或 token。

## 1. 入口矩阵

> 「目标类型」缩写：`同源 /p/`＝同源 `/p/<token>`（Worker 读上游并改写清单/转发分片，经云端）；`同源 /api/`＝控制面接口；`直连 HTTPS`＝终端直接向来源发起；`官方跳转`＝用户点击打开外部官方页面。

### 1.1 点播预取与播放（prefetch / vod / vod-recovery）

| 编号 | 入口（文件/函数） | 请求方 | 触发条件 | 目标类型 | 响应类型 | 分类 | 失败回退 | 证据 file:line | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| P1 | `prefetch.js` `prefetchNextEpisode()`（内部 `get()`） | prefetch 模块 | 点播预取/换线探测调用 | 同源 `/p/`（仅 `isAllowedProxyUrl` 放行：同源、无凭据、路径 `/p/`） | master/variant/media 清单、init 分片、密钥、媒体分片（含 Range） | legacy-proxy | 任一步失败返回 `{ok:false}` 并中止（HTTP 非 200/206、超时 8s、预算 6MB、非 HLS、响应像 HTML 均失败）；不换线、不回落其它路径 | public/assets/prefetch.js:335-354、771、907-925、959-969 | 需拆分：strict 迁移后须改为直连目标或直接拒绝 |
| P2 | `vod.js` `startPrefetch(episode)` | vod 详情播放器 | 临近结尾 30s + 缓冲达标 + 可见 + 非 saveData（`shouldPrefetchNext`/`canSchedulePrefetch`） | 同源 `/api/play`（复用 lease 换下一集 grant）＋同源 `/p/`（P1） | 播放授权 JSON＋预取媒体 | legacy-proxy | 预取失败静默，正常起播路径不受影响；换集/切线/换源/暂停/离开即 abort 并清缓存 | public/assets/vod.js:5100-5110、5244-5260 | 需拆分：绑定同一直连策略 |
| P3 | `vod.js` hls.js 接入 `createPrefetchLoaders` | hls.js loader | 有可用预取缓存时起播 | 命中走内存缓存；未命中回落 hls.js 默认 XHR loader，仍请求同源 `/p/` | 清单/分片 | legacy-proxy | miss/严格模式风险条目（init/key/加密/Range）一律回落默认 loader | public/assets/vod.js:5184-5190；public/assets/prefetch.js:647-741 | 需拆分 |
| P4 | `vod.js` 主播放 `play()`：`api('/api/play')` → `inst.loadSource(grant.url)` / `video.src=grant.url` | vod 详情播放器 | 用户点集/换集/403 续期重放 | 同源 `/api/play`（grant JSON）＋同源 `/p/`（HLS 由 hls.js 请求，progressive 由 video 元素请求） | 授权 JSON、清单、分片/Range | legacy-proxy | 网络瞬态错误同线重试一次（0.8s 后 `loadSource(grant.url)`）；403 换 lease 重放；其余按 `canRecoverMedia` 走换线探测或失败提示 | public/assets/vod.js:5056-5064、5197-5220、5235-5237 | 需拆分 |
| P5 | `vod.js` 私密播放 `startPlayback()`：`privateRequest('/api/play')` → 校验 `url.startsWith('/p/')` → `loadSource`/`videoEl.src` | 私密空间播放器 | 用户点集（私密 scope） | 同源 `/api/play`（private）＋同源 `/p/` | 授权 JSON、清单、分片 | legacy-proxy | fatal hls 错误走 `handlePlaybackFailure`；grant 非 `/p/` 直接拒绝播放 | public/assets/vod.js:2772-2795、2834、2847 | 需拆分；私密来源按契约暂不迁移 |
| P6 | `vod-recovery.js` `probeBackup()`（自动换源探测） | vod 换线探测器 | 播放失败/卡顿且存在备用来源（最多 2 个候选） | 同源 `/api/v1/sources/<src>/detail`＋同源 `/api/play`（换线 grant）＋同源 `/p/`（target 预取分片，strict 复用模式） | 详情 JSON、授权 JSON、清单/分片（transport 探测） | legacy-proxy | deny(401/403/429) 立即停止；单候选 6.5s 超时；探测失败继续下一候选或失败提示；成功则把 warm 缓存移交新播放器 | public/assets/vod-recovery.js:23-24、40-52；public/assets/vod.js:4894-4898、5017-5035 | 禁止（strict 环境不得以云端分片探测换线）；需改为纯目录候选＋终端直连验证 |
| P7 | `scripts/media-lab/audio-preload.js` `createAudioPreloader()` | 实验脚本（**未接入浏览器产品路径**，仅 media-lab 与单测引用） | 手动调用 `preload()` | 同源 `/p/`（强制同源 + `pathname.startsWith('/p/')`），Range `bytes=0-…` | 音频首段字节 | legacy-proxy（仅实验路径） | 超限/非 206/过期即取消并清空 | scripts/media-lab/audio-preload.js:27-38、44-52 | 禁止（strict 环境不得接入；保持隔离） |

### 1.2 音频会话（audio-session / app.js 接线）

| 编号 | 入口（文件/函数） | 请求方 | 触发条件 | 目标类型 | 响应类型 | 分类 | 失败回退 | 证据 file:line | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A1 | `app.js` `ensureAudioSession()` 的 `resolveStream` → `audio-session.js` `beginAttempt()` | 音频会话（音乐/电台） | 用户播放音乐/电台、切歌、换音质 | 同源 `/api/play`（audioType+itemId）→ 返回地址未做同源校验即 `audio.src = url` 或 `hls.loadSource(url)`（现行服务端签发同源 `/p/`） | 授权 JSON、音频清单/整流 | legacy-proxy | resolve 失败重试/跳过条目；HLS 失败按分类 `markUnsupported` 或失败处理；备选流 `alternateAttempted` | public/assets/app.js:488-497；public/assets/audio-session.js:1012、1045、1439-1440 | 需拆分 |
| A2 | `app.js` `releaseLease`/`renewLease` | 音频会话 | 停止/到期前续租 | 同源 `/api/play/stop`、`/api/play/renew` | 控制面 JSON | control-ok | 失败静默或终止播放 | public/assets/app.js:499-508 | 保留 |
| A3 | `app.js` `resolveAlternateMusicSource()` → `audio-session.js` 备选来源重放 | 音频会话 | 当前流失败后匹配同名同艺人条目 | 同源 `/api/music/search`（控制面）；随后经 A1 播放 | 搜索 JSON → 媒体 | control-ok（搜索）＋ legacy-proxy（随后播放） | 无匹配返回 null，本次不再找备选 | public/assets/app.js:424-439 | 保留搜索；播放部分按 A1 处置 |

### 1.3 直播播放器（app.js live/HPP 壳）

| 编号 | 入口（文件/函数） | 请求方 | 触发条件 | 目标类型 | 响应类型 | 分类 | 失败回退 | 证据 file:line | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| L1 | `app.js` `requestPlay()` → `applyGrant()` → `startMedia()`：`hls.loadSource(url)` / `video.src=url` | 直播播放器 | 用户选台/切线 | 同源 `/api/play`（grant）＋同源 `/p/`（URL 强制收敛为同源 pathname+search，`applyGrant` 拒绝非同源） | 授权 JSON、直播清单/分片 | legacy-proxy | grant 5s 超时即失败；非同源/无 url 判 grant 无效 | public/assets/app.js:2356-2372、2395-2425、2595、2609 | 需拆分 |
| L2 | `app.js` `failCurrentLine()` 自动换线/换源 | 直播播放器 | 播放/网络失败 | 同源 `/api/play`（下一线 grant）＋同源 `/p/` | 同 L1 | legacy-proxy | 按健康度排序换线→换源→一轮重试→终态提示 | public/assets/app.js:2641-2670 | 需拆分（策略保留，目标改直连） |
| L3 | `app.js` `renewLease()`/`renewCurrentLease()` 到期续租重载 | 直播播放器 | 到期前 ~60s | 同源 `/api/play`（复用 leaseId）＋同源 `/p/`（重载同一地址） | 授权 JSON、媒体 | legacy-proxy | 404/409 释放后重新申领；续期失败按剩余时间有界重试 | public/assets/app.js:2727-2780、2797-2806 | 需拆分 |
| L4 | `app.js` `sendStopKeepalive()`、`releaseLeaseById()` | 直播播放器 | 切台/卸页释放租约 | 同源 `/api/play/stop` | 控制面 JSON | control-ok | 卸页场景静默 | public/assets/app.js:1440-1450、2330-2345 | 保留 |

### 1.4 HGhub 播放面板（hghub-panel.js）

| 编号 | 入口（文件/函数） | 请求方 | 触发条件 | 目标类型 | 响应类型 | 分类 | 失败回退 | 证据 file:line | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| H1 | `hghub-panel.js` `request(op)`：`apiRequest('/api/hghub/<op>')` | HGhub 面板 | 打开面板/浏览/详情/解析 | 同源 `/api/hghub/providers|categories|home|detail|resolve` | 目录/详情/解析 JSON | control-ok | api 层统一 401/重试语义 | public/assets/hghub-panel.js:182-192、62-67 | 保留（解析链路须按契约拆分探测） |
| H2 | `hghub-panel.js` `play()`：resolve 返回 `mode:"direct"` 且无 `frameTicket` → `video.src = parsed.href`（强制 HTTPS、非相对路径） | HGhub 面板 video 元素 | 用户点集且来源未发 frame ticket | 直连 HTTPS（终端 video 直连来源） | 清单/整流 | direct-ok（候选；主文档 CSP `media-src 'self' blob:` 可能拦截，见 §4 待确认） | `securitypolicyviolation` → CSP 阻断提示；hls fatal → 刷新地址/换线/重试；403 分片 → 提示刷新或切线 | public/assets/hghub-panel.js:675-697、823、756-780、826-856 | 保留并核实 CSP；这是现有终端直连参考路径 |
| H3 | `hghub-panel.js` 有 `frameTicket` → `frame.src='/api/hghub/frame?ticket=…'` → frame 文档内 video 请求经审核主机 | HGhub frame 播放器 | resolve 响应带 ticket（受控播放器路径） | 同源 `/api/hghub/frame`（控制面文档，CSP 仅放行审核主机）＋直连 HTTPS（frame 文档内终端直连） | 播放页 HTML＋清单/分片 | control-ok（取 frame）＋ direct-ok（媒体在终端 frame 内直连） | frame 加载 12s 超时/ticket 失效 → 重试或刷新地址；CSP 违规 → 候选主机提示 | public/assets/hghub-panel.js:688-705、771-780；src/worker/routes/hghub-frame.ts:105-118 | 保留；严格模式解析链路不得调用诊断取样 |
| H4 | `hghub-panel.js` 封面 `src='/api/hghub/cover?ticket=…'` | HGhub 面板 img | 渲染详情封面 | 同源 `/api/hghub/cover`（Worker 取图） | 封面图片 | boundary-image | img error 降级文字占位 | public/assets/hghub-panel.js:330 | 保留（图片边界） |
| H5 | `hghub-panel.js` `request('observe')` 上报被 CSP 阻断的跨源主机 | HGhub 面板 | 主文档/frame 出现 `securitypolicyviolation` 且带 observationTicket | 同源 `/api/hghub/observe`（控制面诊断 → Go 服务候选审核） | 诊断/候选 JSON | control-ok | 失败静默 | public/assets/hghub-panel.js:771-780 | 保留；strict 解析链路不得调用 |
| H6 | `hghub-panel.js` 管理诊断 `apiRequest('/api/admin/hghub')` | HGhub 面板（管理员） | 手动触发诊断 | 同源 `/api/admin/hghub` | 诊断 JSON | control-ok | 超时/失败提示 | public/assets/hghub-panel.js:244 | 保留 |

### 1.5 点播控制面与图片（vod.js 非媒体部分）

| 编号 | 入口（文件/函数） | 请求方 | 触发条件 | 目标类型 | 响应类型 | 分类 | 失败回退 | 证据 file:line | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| V1 | `vod.js` 目录/详情：`api('/api/vod?…')`、`/api/vod/sources?private=1`、`/api/vod?id=`、`/api/vod/meta?id=`、`/api/vod?relatedTo=`、`/api/v1/sources` | vod 页面 | 浏览/搜索/详情/推荐 | 同源 `/api/` | 目录/详情 JSON | control-ok | 请求失败显示错误或空态；缓存层按会话命中 | public/assets/vod.js:2451、2541、2602、3928、4316、4761、4777、3103 | 保留 |
| V2 | `vod.js` TMDB 海报/背景：`tmdbArtworkUrl()` → `'/api/vod/image?size=…&file=…'` 交给 `<img>` | vod 页面 img | 渲染海报/演职员/背景 | 同源 `/api/vod/image`（Worker 按白名单路径取图） | 图片 | boundary-image | img 失败显示占位；DTO 仅保留白名单路径 | public/assets/vod.js:40-46、4402-4410；src/worker/routes/vod.ts:389 | 保留（图片边界） |
| V3 | `vod.js` 私密封面 `'/api/vod/image/private?token=…'` | vod 私密 img | 私密空间渲染海报 | 同源 `/api/vod/image/private`（服务端签名代理） | 图片 | boundary-image | 非 `/api/vod/image/private?token=` 形态一律不加载 | public/assets/vod.js:2293-2325 | 保留（图片边界；签名 URL 按契约禁缓存） |
| V4 | `vod.js` 公开封面 `img.src=v.pic`（海报 CDN 白名单 HTTPS 直连） | vod 页面 img | 列表/详情渲染 | 直连 HTTPS（封面图片 CDN） | 图片 | boundary-image | img error 占位 | public/assets/vod.js:55-56、3706、4635 | 保留（图片边界，CSP `img-src https:` 允许） |
| V5 | `vod.js` 预告片官方跳转 `href=v.trailer`（`https://official.example/watch?v=…` 校验） | 用户点击 `<a target=_blank>` | 用户主动点「观看预告」 | 官方跳转 | 官方页面 | direct-ok（official-player 候选） | — | public/assets/vod.js:4633 | 保留 |

### 1.6 遥控（remote.js）与其他必需文件

| 编号 | 入口（文件/函数） | 请求方 | 触发条件 | 目标类型 | 响应类型 | 分类 | 失败回退 | 证据 file:line | strict-direct 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R1 | `remote.js` `request()`：`api('/api/remote', {action…})` | 遥控面板（host/phone） | 配对/轮询/发送/断开 | 同源 `/api/remote` | 控制 JSON（配对/事件/目录 ID） | control-ok | 401/403 断开连接提示；poll 1.6–2.5s 轮询 | public/assets/remote.js:4-5、24-30、73-74 | 保留 |
| R2 | `remote.js` `find()`：`api('/api/live/catalog')` / `api('/api/vod?q=…')` | 遥控面板（phone） | 手机端搜片/找频道 | 同源 `/api/` | 目录 JSON | control-ok | 失败显示状态文本 | public/assets/remote.js:118-135 | 保留 |
| B1 | `playback-baseline.js` `observePlayback()` | vod/live 播放器（vod.js:4770） | 播放事件驱动 | 无网络请求（仅内存数值聚合） | — | （无网络） | — | public/assets/playback-baseline.js:1-3、304-310 | 保留 |
| PL1 | `player.js`（字幕/媒体会话增强） | 播放器增强层 | 播放中 | 无网络请求；字幕 `track.src` 使用本地文本生成的 blob: URL，不发外部请求 | — | （无网络） | — | public/assets/player.js:1-3、349-350 | 保留 |
| SW1 | `sw.js` fetch 拦截器 | Service Worker | 页面请求 | 见 §2 规则清单 | — | 见 §2 | — | public/sw.js:228-253 | 见 §2 |

## 2. Service Worker 缓存规则清单（public/sw.js）

| 规则 | 判定 | 缓存/绕过 | 是否符合契约 §6 | 证据 file:line |
| --- | --- | --- | --- | --- |
| `/api`、`/api/*` | isPrivatePath | 绕过缓存逻辑（不拦截、不缓存） | 符合（账号/授权/计划禁缓存） | public/sw.js:102-108、241 |
| `/p`、`/p/*`、`/p/media/*` | isPrivatePath | 绕过缓存逻辑 | 符合（媒体与签名地址禁缓存） | public/sw.js:102-108、241 |
| 跨源请求 | origin 检查 | 绕过 | 符合 | public/sw.js:240 |
| 非 GET 请求 | method 检查 | 绕过 | 符合 | public/sw.js:229-230 |
| 带 `Authorization` 头 | header 检查 | 绕过 | 符合 | public/sw.js:242 |
| 带 `Range` 头的同源请求 | header 检查 | 绕过（媒体 Range 不会被 SW 缓存） | 符合 | public/sw.js:251 |
| `/assets/*`、`/icons/*` 及 SHELL_ASSETS 白名单 | isShellAsset | stale-while-revalidate 运行时缓存 | 符合（应用外壳）；注意：`/assets/` 前缀匹配宽于白名单，任何落入该前缀的同源 200 文件都会进缓存，目前无媒体路径位于该前缀 | public/sw.js:96-100、197-226、252 |
| 可缓存响应条件 | 非 200、opaque/cors、Set-Cookie、`private`/`no-store` 均不缓存 | — | 符合 | public/sw.js:110-121 |
| 页面导航 | 网络优先；5xx/离线回退预缓存 `/index.html` | 导航不缓存响应本体 | 符合（外壳兜底） | public/sw.js:175-195、245-248 |
| 安装预缓存 | SHELL_ASSETS（`cache:'reload'`） | 应用壳 | 符合 | public/sw.js:128-138 |

结论：**未发现媒体或带签名地址被 SW 缓存的分支**；媒体请求（`/p/`、跨源、Range）全部绕过。基线测试 `baseline-a3-sw.test.ts` 固定以上行为。

## 3. index.html / CSP

- CSP（`public/_headers:6`）：`default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`。
- 影响：`connect-src 'self'` 使任何浏览器脚本级 fetch/XHR 只能同源（与 legacy-proxy 现状一致，直连 fetch 会被 CSP 阻断）；`media-src 'self' blob:` 只允许同源与 blob 媒体——主文档中 `video.src` 直连来源（H2）会被阻断，HLS 的 hls.js XHR 同样受 `connect-src 'self'` 约束；hghub frame 文档用每 ticket 的 CSP 单独放行审核主机（H3）。`img-src https:` 允许封面 CDN 直连（V4）。
- `public/index.html:36` 以同源 `defer` 加载 `assets/vendor/hls.min.js`；无内联脚本。

## 4. 分类汇总

| 分类 | 行号 |
| --- | --- |
| legacy-proxy | P1–P7、A1（播放部分）、A3（播放部分）、L1–L3 |
| direct-ok（终端直连候选） | H2、H3（媒体部分）、V4、V5 |
| control-ok | H1、H5、H6、V1、R1、R2、A2、L4、H3（取 frame 文档部分）、A3（搜索部分） |
| boundary-image | H4、V2、V3、V4 |
| sw-cache-risk | 0（未发现不符契约 §6 的缓存分支） |
| 无网络请求 | B1、PL1 |
| 未分类/待确认 | 3 条，见 §5 |

## 5. 未分类 / 待确认（不猜测，列原因）

1. **H2 直连路径与主文档 CSP 的矛盾**：`hghub-panel.js:823` 在无 `frameTicket` 时把 `video.src` 设为来源 HTTPS 地址，但主文档 `media-src 'self' blob:`（`public/_headers:6`）不允许跨源媒体，代码同时实现了 `securitypolicyviolation` 处理（`hghub-panel.js:756-780`）。无法仅凭静态代码确认该路径在真实部署中是否可用（Workers/框架是否覆盖 `_headers`、来源是否总发 frameTicket 未核实）。已按「direct-ok 候选＋待确认」记录，未修改生产代码。
2. **`audio-session.js` 对 grant URL 无同源校验**：`beginAttempt()` 直接 `audio.src = resolved.url`（`public/assets/audio-session.js:1439-1440`），不像 `app.js applyGrant`（2395-2425）和 `vod.js:2793-2795` 那样收敛为同源路径。当前服务端签发 `/p/`，浏览器侧无防线；strict 迁移后此处是天然的策略落点。属基线观察，未归入 sw-cache-risk 或其它分类。
3. **`audio-preload.js`（P7）位于 `scripts/media-lab/` 而非 `public/assets/`**：任务背景列出了 `audio-preload.js`，本仓库同名文件是 media-lab 实验脚本，未接入浏览器产品路径（`public/` 下无引用）。归入 legacy-proxy（仅实验路径）并标注隔离；是否保留/迁移由主控决策。

## 6. 范围外备注

- `hpp-client.js` 经 `/api/hpp/<installationId>/http` 由 Worker 向插件宿主转发任意 JSON HTTP（`public/assets/hpp-client.js:793`），属插件通用中继；不在本矩阵文件清单内，建议后续工作包单独定级。
- `music.js` 的 `/api/music/audio-info/<trackId>`（`public/assets/music.js:2102`）等服务端取音源信息的诊断入口属 Worker/Resolver 侧探测问题（A1/A2 工作包范围），浏览器侧只是控制面 JSON。
