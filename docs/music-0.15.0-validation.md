# MyTV 0.15.0 洛雪（LX Music）音源沙箱技术验证

日期：2026-12-25（Asia/Shanghai）
范围：本地 `dev` 工作树，版本基线 `0.14.4.3`。本轮只做 0.15.0 技术验证（协议分析、隔离宿主原型、真实取链矩阵），**不开放 `/music` 入口、不改 D1、不改 Worker 路由、不部署**。第三方音源脚本只保存在 `/private/tmp/lx-scripts`，不入库、不进构建产物。

## 1. 背景与结论摘要

用户确定 0.15 音乐模块先使用洛雪音乐（LX Music）JS 音源，曲库全站共享，LX 解析服务放 ECS（与现有 `mytv-hghub-service` bridge 同机、独立进程）。本轮验证结果：

1. **协议可行**：按洛雪官方桌面宿主 `window.lx` 协议实现 QuickJS 沙箱后，10 个候选脚本 **10/10 成功初始化**并干净释放；7/10 脚本至少有一个平台能真实解析出可播放直链（HTTP 206 + 首字节可读）。
2. **搜索必须自建**：10 个脚本中仅 `suyin`、`huanyin` 声明 `search` 动作，且只有 `suyin` 的酷我搜索可用（1 条结果，46 ms）；`suyin` 咪咕、`huanyin` 咪咕搜索均失败。官方桌面宿主本身对在线平台也只标准支持 `musicUrl`。→ 全站共享曲库/元数据层必须由 MyTV 自己维护，洛雪脚本只负责 `musicUrl` 取链。
3. **「低音质更可靠」不成立**：`suyin` 酷我同一首歌 `128k`/`flac` 直链返回 HTTP 410，而 `320k` 返回 `206 audio/ogg`。→ 必须对返回直链做首字节校验，并按平台记录「音质级健康」，支持自动降级/升级回退。
4. **脚本速度差异极大**：同一平台成功耗时可从 97 ms（`suyin` 酷我）到 16.6 s（`fish` QQ），`xinglan` 酷我失败前耗时约 9–10 s。→ 需要单脚本超时、健康排序与并行/快速失败，避免慢脚本拖住播放。
5. **出网域名多且动态**：`xinglan` 运行时访问 16+ 域名，静态正则只能看到 14 个；`fish` 静态仅 3 个域名、运行时实际访问 7 个（大量域名由脚本拼接）。→ 域名白名单必须基于「审核 + 运行时探针记录」生成，不能只靠静态扫描；很多第三方接口当前不可达（`fetch failed` / 403 / 404 / 超时）。
6. **MC/缓存启示**：直链有效期短、质量不稳定、依赖上游聚合接口 → URL 解析结果只能做短 TTL 缓存（建议 10–20 分钟）并带负缓存与健康统计；音频文件本身不落盘。

## 2. 协议与既有实现调研

### 2.1 洛雪官方宿主协议（`lx-music-desktop`）

来自 `src/main/modules/userApi/renderer/preload.js` 与 FAQ：

- 宿主注入 `window.lx = { EVENT_NAMES, request, on, send, utils, version, env, currentScriptInfo }`；
- `EVENT_NAMES = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' }`；`version: '2.0.0'`、`env: 'desktop'`；
- 脚本调用 `send(EVENT_NAMES.inited, { status, openDevTools, sources })` 声明平台（`kw/kg/tx/wy/mg`）、`type: 'music'`、`actions`、`qualitys`；
- 宿主调用 `on(EVENT_NAMES.request, handler)` 注册的处理器：`handler({ source, action, info })`，必须返回 Promise；
- `lx.request(url, options, callback)` 为回调式 `(err, resp, body)`，`resp = { statusCode, statusMessage, headers, bytes, raw, body }`（JSON 响应体会被解析）；`options` 支持 `method/headers/body/form/formData/timeout`；
- `lx.utils`：`crypto.{md5,aesEncrypt,rsaEncrypt,randomBytes}`、`buffer.{from,bufToString}`、`zlib.{inflate,deflate}`；
- 官方对在线平台 **只允许 `musicUrl` 动作**，并校验返回值为 ≤2048 字符的 `http(s)` 地址；`search/lyric/pic` 是部分脚本的扩展动作（官方宿主不调度）。

### 2.2 已有 Web/服务端实现

| 项目 | 许可 | 结论 |
|---|---|---|
| `any-listen` | AGPL-3.0 + 禁止商用 | 自建 Web/桌面音乐服务；扩展运行在 worker/vm 宿主，可参考架构，**代码不能直接复用** |
| `any-listen-extension-lx-api-source-loader` | Apache-2.0 | 服务端隔离执行 LX JS 音源：`isolate_context` + 宿主 `request` 桥，按音质降级链与多脚本回退取链，含导入/导出、`enabledCache`、`enabledSourceLogout`；与 MyTV 方案最接近 |
| `any-listen-extension-online-metadata` | Apache-2.0 | 提供 kg/kw/wy/tx/mg 的搜索、封面、歌词、歌单、榜单、评论——印证「元数据与取链分离」 |
| `linjioujiou/lx-web-music` | MIT | Cloudflare Pages Functions 的洛雪「协议兼容」播放器；但其 `/api/url` **不执行 JS 音源**，转发第三方 `c.wwwweb.top` 并硬编码 API Key，不可作主方案 |
| `MeoProject/lx-music-api-server` | MIT + 补充条款 | Python + Redis，自实现 kw/kg/tx/wy 取链/详情/歌词（无搜索）；可作「原生适配器」参考 |
| `LarchLiu/lx-music-api-server` | MIT | 2023 年旧项目，已停更 |
| `lx-music-desktop/mobile` | — | 官方 JS 沙箱只在客户端；无官方 Web 实现 |

## 3. 本轮实现（0.15.0 原型）

新增（不进入 Pages/Worker 构建）：

- `services/lx-resolver/lx-host.mjs`：基于仓库已有的 QuickJS 依赖（`quickjs-emscripten-core` + `@jitl/quickjs-singlefile-browser-release-sync`）实现洛雪宿主：
  - guest 全局 `lx`、`window/self/global` 别名、`console`、`setTimeout/clearTimeout`、`btoa/atob`、`escape/unescape`、`URL/URLSearchParams` 最小兼容层；
  - 宿主桥 `__lxRequest`（回调式）、`__lxSend`、`__lxLog`、`__lxMd5/__lxRandomBytes/__lxAesEncrypt/__lxRsaEncrypt/__lxZlib`、`__lxSetTimeout/__lxClearTimeout`、`__lxNoteConfigView`；
  - `request` 安全控制：仅 http/https、拒绝私网/回环/链路本地地址、可选 `allowHosts`（精确或 `*.domain`）、请求次数上限（16/次）、单请求超时、响应大小上限（4 MiB，流式截断）、重定向跟随；
  - `musicUrl` 返回校验（字符串、≤2048、`http(s)`）；`search/lyric/pic` 扩展动作原样透传；
  - 资源上限：脚本 ≤2 MiB、QuickJS 内存 64 MiB、栈 1 MiB、初始化 5 s、单次调用 30 s（探针用 20 s）、单请求默认 15 s（探针用 8 s）；
  - 完整清理：未完成 HTTP deferred、guest 定时器、桥函数 handle 均在 `dispose()` 释放（修复了一处对象/数组结果 Promise 的 QuickJS handle 泄漏导致的 `JS_FreeRuntime` 断言）。
- `services/lx-resolver/probe.mjs`：静态审查 + 沙箱初始化 + 可选实时取链矩阵；
- `services/lx-resolver/samples.example.json`：四平台样曲元数据（酷我/网易/QQ/酷狗，曲目「晴天」）；
- `tests/unit/lx-host.test.ts`：7 项离线单测（元数据解析、request 回调桥、search 对象结果、域名白名单/私网/协议拦截、无效 `musicUrl`、加载失败与初始化超时、`lx.utils` 加密/缓冲/zlib、guest 定时器与销毁后拒绝调用）。

## 4. 静态审查（10 个候选脚本）

来源：`pdone/lx-music-source` `main` 分支 `*/latest.js`（2026-12-25 拉取；仓库 `license: null`，脚本仅放 `/private/tmp`，不入库）。

| 脚本 | 名称 / 版本 | 大小 | 混淆 | 声明平台（运行时 `inited`） | 声明动作 | 静态域名数 | 可疑 API |
|---|---|---|---|---|---|---|---|
| `changqing.js` | 长青SVIP音源 1.3.0 | 27,645 B | 是 | kg tx wy kw mg | musicUrl | 2 | — |
| `fish.js` | fish_music 1.10.0 | 613,834 B | 是 | kw wy kg tx mg | musicUrl | 3 | — |
| `helloworld.js` | HelloWorld 260925 | 21,421 B | 否 | kw kg tx wy mg | musicUrl（部分含 lyric/pic） | 9 | — |
| `huanyin.js` | 幻音音源 v3 | 7,316 B | 否 | tx kw wy mg | musicUrl / search(mg) | 2 | — |
| `huibq.js` | Huibq_lxmusic源 v1.2.0 | 2,727 B | 否 | kw kg tx wy mg | musicUrl | 1 | — |
| `jiexiang.js` | 杰翔聚合音源 2.4.8 | 83,308 B | 否 | tx wy kw kg mg | musicUrl | 45 | XMLHttpRequest |
| `qingliang.js` | 轻量音源 2.1.0 | 26,416 B | 否 | tx wy kw kg | musicUrl | 15 | — |
| `suyin.js` | 溯音音源 v1 | 17,656 B | 否 | tx wy kw mg | musicUrl / search(kw,mg) | 2 | — |
| `xinghai.js` | 星海音乐源 v3.2.23 | 25,535 B | 否 | wy tx kg kw mg | musicUrl / lyric / pic | 3 | — |
| `xinglan.js` | 星澜聚合音源 v4.0.2 | 74,386 B | 否 | tx wy kw kg mg | musicUrl | 14 | XMLHttpRequest |

说明：`suyin` 还注册了 `showConfigView`（QQ API Key 配置），默认使用脚本内 Key；`jiexiang`/`xinglan` 从脚本头读取 `@tx_cookie`/`@wy_cookie`（均未配置，走无 Cookie 路径）；`changqing`/`fish` 为混淆代码，静态正则无法覆盖动态拼接域名。

## 5. 沙箱初始化（离线）

QuickJS 宿主加载全部 10 个脚本：**10/10 成功发出 `inited`**，各平台/动作/音质声明与源码一致；全部脚本 `dispose()` 无 QuickJS 断言。初始化耗时 3 ms（`suyin`/`huanyin`/`huibq` 等）至 403 ms（混淆的 `fish`）。

## 6. 真实取链矩阵（实时探针）

测试条件：Node v26.8.2（macOS），样曲「晴天」；每个平台按脚本声明音质最多尝试 2 档（优先 `320k` → `128k`）；返回直链用 `Range: bytes=0-4095` + 浏览器 UA + 平台 Referer 探测，12 s 超时；单次 `musicUrl` 调用 20 s、单请求 8 s。结果仅代表 2026-12-25 本次网络快照。

### 6.1 各平台可用脚本（成功 = 直链探测 HTTP 206 且读到 4096 B）

| 平台 | 可用脚本（成功音质 / 耗时） | 失败脚本数 |
|---|---|---|
| **酷我 kw** | `suyin` 320k **97 ms**（audio/ogg）；`qingliang` 320k **228 ms**（audio/mpeg）；`xinghai` 320k 1,065 ms；`fish` 320k 1,171 ms | 6 个脚本失败（含 `changqing` 522、`huibq` 超时、`huanyin` fetch failed、`jiexiang`/`xinglan` 后端无数据） |
| **网易 wy** | `xinglan` 320k **382 ms**；`xinghai` 320k 608 ms；`helloworld` 320k 896 ms；`jiexiang` 320k 1,433 ms；`qingliang` 320k 1,466 ms；`fish` 320k 7,532 ms | 5 个脚本失败（`suyin` 获取失败、`huanyin` fetch failed、`huibq` 超时、`changqing` 522 等） |
| **QQ tx** | `jiexiang` 320k **777 ms**；`xinglan` 320k 971 ms；`qingliang` 128k 2,131 ms（audio/mp4）；`fish` 320k 16,627 ms（audio/mp4） | 6 个脚本失败（`xinghai` 明确提示上游 503；`helloworld` 探测超时；`suyin` 所有音质失败；`huanyin`/`changqing`/`huibq` 失败） |
| **酷狗 kg** | `xinghai` 320k **257 ms**；`helloworld` 320k 651 ms（audio/x-flac）；`fish` 320k 1,025 ms | 6 个脚本失败（`jiexiang`/`xinglan`/`qingliang` 多后端 403/无数据/fetch failed；`changqing` 522；`huibq` 超时） |
| **咪咕 mg** | 未测（无可用样曲元数据） | `suyin`/`huanyin` 搜索「晴天」均失败（未找到） |

- 10 个脚本中 **7 个**至少有一个平台可播：`fish`（kw/wy/kg/tx）、`xinghai`（wy/kg/kw）、`qingliang`（tx/wy/kw）、`jiexiang`（tx/wy）、`xinglan`（tx/wy）、`helloworld`（kg/wy）、`suyin`（kw）。
- 全程失败：`changqing`（上游 `13413.kstore.vip` 返回 200 但取出的直链探测均为 HTTP 522）、`huibq`（`lxmusicapi.onrender.com` 8 s 超时）、`huanyin`（`api.xcvts.cn` 200 但后续直链 fetch failed）。
- 搜索动作：仅 `suyin` kw 可用（1 条，46 ms）；`suyin` mg、`huanyin` mg 均「未找到」。

### 6.2 关键发现（直接决定 0.15.1 设计）

1. **音质级健康 + 直链校验必需**：`suyin` 酷我 128k 与 flac 均为 HTTP 410（0 B），320k 为 206 `audio/ogg`；`helloworld` 酷狗 320k 返回 `audio/x-flac`。不能按「先低后高」或「先高后低」固定顺序，应记录每个（脚本 × 平台 × 音质）的真实成功率与延迟。
2. **健康排序可显著加速**：同平台最快与最慢相差 10–100 倍（酷我 97 ms vs 1,171 ms；QQ 777 ms vs 16,627 ms）。建议 Worker/解析服务按「最近成功 + 延迟 + 成功率」排序，并设单脚本超时（如 8 s），超时即换下一个脚本/音质。
3. **多脚本回退很有效**：例如 QQ 上 `jiexiang`/`xinglan` 成功而 `xinghai` 上游 503；酷狗上 `xinghai`/`helloworld`/`fish` 成功而 `jiexiang`/`qingliang`/`xinglan` 失败。需要「脚本级 + 音质级」双层回退并记录失败原因。
4. **搜索/元数据必须独立**：洛雪脚本多数只实现 `musicUrl`；搜索、专辑、歌手、封面、歌词需要 MyTV 自己的元数据层（可参考 any-listen `online-metadata` 的能力范围），洛雪脚本仅补足最不稳定的「播放地址解析」。
5. **域名白名单需要运行时审核**：静态扫描与运行时请求域名不一致（`fish` 静态 3 个、实际 7 个；`xinglan` 静态 14 个、实际 16 个）。0.15.1 的管理后台应展示「探针捕获的运行时域名」，由管理员审核后写入该脚本的 `allowHosts`；未审核域名默认拒绝。
6. **脚本可用性波动大**：`changqing` 直链 522、`huibq` 免费托管冷启动超时、`huanyin` 依赖域名失败、`xinghai` QQ 上游 503——需要定时健康检查（不是全站批量探活，只是已启用脚本的轻量周期检测）与后台启停/优先级/回滚。
7. **返回直链不能交给浏览器**：部分直链为 `http://`（如酷我 `kw-er.kuwo.cn`、`car-er.kuwo.cn`），且依赖 Referer/UA；需要 Worker 侧 `/p/<token>` 代理 + 短时令牌 + 租约与现有电台/点播一致，同时补齐 `Host`/`Referer`/`User-Agent` 转发策略（按平台配置）。

## 7. 全站共享曲库与缓存（0.15.1 设计输入）

- **共享曲库（D1）**：`music_sources`（脚本元数据 + sha256 + 审核域名 + 优先级 + 状态）、`music_tracks`（`platform + platform_track_id` 唯一，含脚本所需 `meta`）、`music_track_aliases`（跨平台合并）、`music_playlists`/`music_playlist_items`（全站共享歌单/榜单）；账号维度仅保留 `music_favorites`/`music_history`/`music_user_playlists`（走现有 `/api/sync`）。
- **缓存分层**：
  - 曲目/专辑/歌手元数据：D1 长期保存 + 7 天刷新；
  - 搜索/榜单：Cache API（key 归一化），10–30 分钟；热门可预热；
  - 直链解析结果：解析服务内存/Redis，**10–20 分钟 TTL**（按实测有效期调），负缓存 30–60 s；**不存音频文件、不下发浏览器**；
  - 歌词：7 天；封面：受控代理 + 7 天；
  - PWA SW 只缓存应用壳，音频流与带 token 的 API 不缓存。
- **解析服务（ECS 独立进程，0.15.1）**：与 `mytv-hghub-service` 同机、独立端口/用户/日志；Worker 经内部认证调用；接口建议 `POST /resolve`（入参 platform/sourceId/meta/quality/allow），`POST /search`（仅当脚本声明搜索时可用），`GET /health`；进程内按脚本启动常驻 QuickJS 实例（或按需 worker），受限内存/超时/白名单；任务队列防止单脚本打满上游。
- **回退策略**：可选音质按健康排序 → 逐脚本尝试（排除失败脚本）→ 每次结果写入健康统计（成功/失败/延迟/HTTP 状态）；全部失败返回可诊断的脱敏错误码，不静默切歌。

## 8. 风险与边界

- **许可**：`pdone/lx-music-source` 仓库无许可证（`license: null`），脚本来源复杂、部分混淆并内嵌第三方 Key；只能作为管理员运行时导入的脚本，不入库、不随页面分发；any-listen 是 AGPL + 禁止商用，仅参考架构不复制代码。
- **版权与封禁**：这些源解析商业音乐平台内容，MeoProject 明确提示 24 小时清除版权数据、禁止商用、账号可能被封；MyTV 全站共享曲库只存元数据与短时解析缓存，不存音频文件。
- **安全**：QuickJS 无 `require`/`process`/`fs` 全局，但宿主仍需独立进程/非特权用户 + 域名白名单 + 请求/响应限额；`musicUrl` 仅允许 `http(s)` 且 Worker 代理需复用现有 SSRF 防护（公网地址、逐跳校验、响应大小上限）。
- **未验证**：咪咕（无样曲）、长播/跨租约 TTL、真实浏览器解码与 `audio/ogg`/`audio/x-flac` 兼容性、脚本定时更新与后台导入流程、ECS 上真实网络（本机 macOS 网络，部分域名 `fetch failed`）。

## 8.1 补充评估：`starry-music-plugins`（MusicFree 插件，2026-12-25）

用户提供的 `https://cdn.jsdelivr.net/gh/yongfanlee-lang/starry-music-plugins@main/plugins.json` 列出 7 个 **MusicFree 插件**（不是 LX 音源）：酷狗、咪咕、汽水音乐、哔哩哔哩、快手、猫耳FM、音悦台。仓库 `license: null`，根据脚本内 `srcUrl`，其来源为 `maotoumao/MusicFreePlugins`（GPL-3.0）、`hongmengv5/musicfree`（汽水）、`hebijunge/musicfree-plugins`（酷狗/咪咕）。

**协议差异**：MusicFree 插件是 CommonJS（`module.exports = { platform, version, search(query, page, type), getMediaSource(musicItem, quality), getLyric?, getCover?, getAlbumInfo?, getArtistWorks?, getTopLists?, ... }`），部分 `require("axios")` / `cheerio` / `crypto-js` / `dayjs` / `he`；返回 `{ isEnd, data: [...] }`，`getMediaSource` 返回 `{ url }`。与我们的 LX 宿主（`globalThis.lx`）不兼容，不能直接加载，但可以在同一 QuickJS 运行时上增加一个 **MusicFree 适配器**（CommonJS + 最小 `axios`/`Buffer`/`process` 兼容层）。

**7 个插件静态审查**：

| 插件 | 大小 | 依赖（require） | 导出能力 | 备注 |
|---|---|---|---|---|
| `kuaishou.js` | 3.8 KB | axios | search, getMediaSource | 可读 |
| `yinyuetai.js` | 2.9 KB | axios | search, getMediaSource | 可读 |
| `maoerfm.js` | 6.6 KB | axios | search, getMediaSource, getAlbumInfo, 推荐歌单 | 可读 |
| `qishui.js` | 34 KB | —（已打包） | search, getMediaSource, getLyric, getCover, 专辑/歌手/榜单/评论/歌单 | 混淆（jsjiami.com.v7） |
| `bilibili.js` | 20 KB | axios, cheerio, crypto-js, dayjs, he | search, getMediaSource, 专辑/歌手/榜单/评论/导入歌单 | 需额外 npm 兼容层 |
| `kugou.js` | 997 KB | —（已打包） | 完整（搜索/取链/歌词/逐字歌词/登录/歌单/榜单/专辑/歌手/评论/MV） | 混淆单行，`process`/`Buffer` |
| `migu.js` | 704 KB | —（已打包） | 完整（同酷狗，另含评论实现） | 混淆单行，`process`/`Buffer` |

**QuickJS 实测（最小 CommonJS + axios/Buffer/process 兼容层，2026-12-25 本机网络）**：

- **猫耳FM：端到端通过** — 搜索「晴天」30 条 → `getMediaSource` 返回 HLS（`www.missevan.com/x/sound/hls.m3u8?...`）→ 探测 HTTP 200 `application/vnd.apple.mpegurl` 15,960 B。
- **汽水音乐（开心汽水）：端到端通过** — 搜索「晴天」20 条 → `getMediaSource('standard')` 返回直链 → 探测 HTTP 206 `audio/mp3` 4,096 B。
- **快手**：插件加载成功（`search`、`getMediaSource`），但匿名 GraphQL 搜索「晴天」返回 `data: []`（`isEnd:true`），疑似需要 Cookie/风控或接口变更。
- **音悦台**：插件加载成功，搜索请求 `search-api.yinyuetai.com` 在本机 `fetch failed`（网络/接口不可达）。
- **B站**：因缺少 `dayjs`（及 `cheerio`/`crypto-js`/`he`）在加载阶段失败；补依赖兼容层后可再评。
- **酷狗 / 咪咕**：QuickJS 中成功加载（996 KB / 704 KB）并导出完整方法列表；但简易测试夹具在 30 s 内未完成搜索（大体积混淆脚本的异步/定时器流程需要正式适配器的 job pump 与更长超时），本轮未得出可用性结论。

**结论**：这批 MusicFree 插件**很有价值**——它们把「搜索 + 取链 + 歌词/封面/专辑/歌手/榜单」合在一个插件里，恰好补上 LX 音源缺少元数据/搜索的短板，并带来汽水、猫耳FM、B站、快手、音悦台等新平台。建议 0.15.1 ECS 解析服务做**双协议适配器**：

1. **LX 适配器**（已有 `lx-host.mjs`）：作为酷我/网易/QQ/酷狗的取链与多脚本回退；
2. **MusicFree 适配器**（新增）：CommonJS + `axios`/`Buffer`/`process` 兼容层，标准 `search` / `getMediaSource` / `getLyric` / `getCover`；优先接入本轮已验证的猫耳FM、汽水，再评估酷狗/咪咕与补齐 B站依赖；
3. 两个协议的搜索结果统一写入全站共享 `music_tracks`（主键 `protocol + platform + id`），URL 解析结果另外按 `script/plugin × quality` 记录健康度与短 TTL 缓存；
4. 插件与 LX 脚本同样**不入库、不进构建产物**，由管理员运行时导入并记录 sha256；注意 MusicFree 上游为 GPL-3.0、该订阅仓库无 license，仅作运行时资源引用。

## 8.2 补充评估：`starry-music-plugins` 仓库本身与其上游（2026-12-25）

**starry 仓库本身没有额外插件**：仅 `main` 分支，`plugins/` 与 `v2/` 各 7 个同名插件；对比确认 `v2/*.js` 与 `plugins/*.js` 字节完全一致，仅文件头多 19 字节的 `/*module.exports*/` 注释。`plugins.json`（指向 `plugins/`）、`starry-plugins.json`、`subscription.json`、`subscription-v2.json`（均指向 `v2/`）列出的都是同样 7 个插件。

**上游仓库才是补充来源**（由各插件内 `srcUrl` 追溯）：

1. **`hebijunge/musicfree-plugins`**（master）——最大补充库：
   - **58 个 MusicFree 插件**：常用平台 7（QQ 音乐 1.9.59、酷我 1.9.49、酷狗 1.9.63、咪咕 1.9.42、网易云 1.9.72、汽水 1.9.64、B站 1.1.16）；有声书/电台 11（番茄畅听、番茄畅听·有声书、懒人听书、博看听书、猫耳FM、蜻蜓FM、喜马拉雅、荔枝FM、网易云电台、CCTV听音、相声评书）；其他音乐 11（5sing、千千音乐、一听音乐、街声、快音、Apple Music、华为音乐、Jamendo、聚合、JOOX音乐、好听轻音乐）；DJ/电音约 29 个；自建音乐库（Subsonic）1 个；海外 YouTube Music 1 个。订阅文件：`sub/githubio/{main,dj,radio,music,overseas,selfhosted,all}.json`。
   - **洛雪 LX 六源合一脚本**：`plugins/lx.plugin.js`（v1.7.3，`lx-list.json` 引用），单文件声明 `tx/wy/kg/kw/mg/qs`，其中 `qs`（汽水）额外带 `search`、`lyric` 动作。
   - 另有 55×2 个 CeruMusic 插件（`.ceru.js`）与 58 个 Baka V2 Provider——协议不同，暂不纳入。
2. **`maotoumao/MusicFreePlugins`**（GPL-3.0，官方 MusicFree 插件库）——12 个插件：Audiomack、歌词网、歌词千寻、**Navidrome**、suno、udio、猫耳FM、快手、音悦台、Youtube、bilibili、**WebDAV**。其中 Navidrome / WebDAV 正好对应「自有曲库/NAS」路线，歌词网/歌词千寻可补歌词。
3. **`hongmengv5/musicfree`**（汽水插件的 `srcUrl`）：当前 GitHub 返回 404（已删除或改名），汽水插件以 starry/hebijunge 内的打包版本为准。

**“六源合一”LX 脚本在 `lx-host.mjs` 中实测**（2026-12-25，QuickJS 沙箱）：

- 初始化：`tx/wy/kg/kw/mg/qs` 六源全部成功；`qs` 动作 `musicUrl + search + lyric`，其余五源 `musicUrl`。
- 真实取链（320k 优先，失败降 128k；Range 0-4095，12 s 探测）：
  - `tx` 320k → **206 audio/mpeg** 4,096 B（1.4 s）
  - `wy` 320k → **206 audio/mpeg** 4,096 B（5.9 s）
  - `kg` 320k → **206 audio/x-flac** 4,096 B（0.8 s）
  - `kw` 320k → 失败（脚本自带 guard 报 `unknown magic`）；降 `128k` → **206 audio/mpeg** 4,096 B（1.1 s）
  - `qs`（汽水）128k → **206 audio/mp4** 4,096 B（1.5 s）；`search qs` 关键词「晴天」→ 3 条（1.0 s）
  - `mg`（咪咕）未测（无样曲元数据）
- 结论：该脚本可作为 LX 适配器的**首选六源脚本**（一个脚本覆盖 5 个可用平台 + 汽水），但同样需要音质级健康与回退（kw 320k 失败、128k 成功）。

**补充建议**：

- LX 侧：以 `hebijunge` 六源合一为主，保留 `pdone` 的 `suyin`/`xinghai`/`qingliang` 等作为各平台备用脚本；
- MusicFree 侧：优先评估/接入 `maotoumao` 官方的 **Navidrome、WebDAV、歌词网、歌词千寻**（自建曲库与歌词），再选 `hebijunge` 的 **QQ/网易云/酷我/酷狗/咪咕/汽水/B站**（版本比 starry 新）与 **猫耳FM/喜马拉雅/蜻蜓FM/荔枝FM**（听书/电台类）；DJ/电音、海外平台按需后续补充；
- 所有第三方脚本继续只在后台运行时导入（sha256 固定、白名单、可回滚），不写入仓库/构建产物；`maotoumao` 为 GPL-3.0、starry 无 license，许可需在引入前逐个确认。

## 9. 验收结果

| 项目 | 结果 |
|---|---|
| 类型检查 | `npm run typecheck` 通过 |
| 全量应用单测 | `npm test -- --maxWorkers=3`：135 个文件、1,837 项全部通过（新增 `tests/unit/lx-host.test.ts` 7 项） |
| 本地 beta 构建 | `npm run build:pages:beta` 通过（`services/` 不进入产物） |
| 差异检查 | `git diff --check` 通过 |
| 离线沙箱初始化 | 10/10 候选脚本通过 |
| 实时取链矩阵 | 10 脚本 × 4 平台样曲（kw/wy/tx/kg）完成，7/10 脚本至少一个平台 206 成功；明细见第 6 节 |

## 10. 状态

| 状态 | 结果 |
|---|---|
| 本地完成 | 0.15.0 协议验证 + QuickJS LX 宿主原型 + 探针 + 单测 + 验证报告 |
| 已提交 | 本地 `dev` 提交（本轮） |
| 已推送 | 否（`origin/dev` 仍待用户 `git push origin dev`） |
| B 已部署 | 否 |
| A 已部署 | 否 |
| 下一步 | 0.15.1：ECS LX 解析服务（独立进程）+ 脚本管理 + 全站曲库表（0015）+ 元数据/搜索提供方 |
