# MyTV 0.15 音乐模块开发计划

日期：2026-12-26（Asia/Shanghai）
基线：本地 `dev` `c1b2f10`（0.14.4.3 + 0.15.0 技术验证）。
目标：接入统一的音乐模块（全站共享曲库 + 洛雪 LX 音源 + MusicFree 插件 + 全局 AudioSession/AudioDock 播放），保留现有电台体验，0.15 系列先在本地 `dev` 开发，按用户授权再推送/部署 B，A 另行确认。

## 1. 里程碑

| 版本 | 内容 | 验收 |
|---|---|---|
| 0.15.0 | ✅ 技术验证：QuickJS LX 宿主、真实取链矩阵、MusicFree 插件评估 | 已完成（`docs/music-0.15.0-validation.md`） |
| **0.15.1** | **后端主干**：ECS 解析服务（LX + MusicFree 双协议）、Worker 音乐 API、D1 全站曲库（0015）、`/api/play` 支持 music、AudioSession 音乐能力（seek/ended）、共享歌单基础 | 本轮冲刺（见第 3 节） |
| 0.15.2 | `/music` 页面：搜索、曲目列表、播放、收藏/最近、共享歌单；导航「音乐」位于电台与遥控之间 | 浏览器回归 + 单测 |
| 0.15.3 | 连续播放增强：自动下一曲、循环/随机、音质切换、队列持久化、Dock 进度条与音乐控制 | 单测 + 浏览器回归 |
| 0.15.4 | 歌词（LRC/逐字）、封面、沉浸式正在播放页 | 单测 + 浏览器回归 |
| 0.15.5 | 歌单管理后台（全站共享）、个人歌单/收藏/历史跨设备同步、A/B 配置同步扩展 | 管理回归 + 同步隔离 |
| 0.15.6 | 兼容性/性能/长播、B 部署验收、文档与回滚；A 另行确认 | 长播 65–75 分钟 + 全量回归 |

> 集成说明：为形成可验收闭环，0.15.1 本轮实际合并交付了原 0.15.1 后端、0.15.2 `/music` 页面与 0.15.3 的基础连续播放/进度/队列能力；后续版本号从 0.15.2 起用于歌词/封面/沉浸页、歌单管理、跨协议聚合与性能长播等增量。

## 2. 架构与边界

```
浏览器 /music（AudioSession + AudioDock + AudioLibrary）
   │  /api/music/*  /api/play(audioType=music)  /api/sync(music*)
   ▼
Cloudflare Worker（src/worker）
   ├─ D1：music_tracks / music_playlists / music_playlist_items（全站共享）
   ├─ account_items：musicFav/musicRecent/musicQueue/musicPlaylist（账号同步）
   ├─ Cache API：搜索/详情热数据
   └─ 内部调用（service binding 或 HTTPS+Token）
        ▼
ECS 独立进程：mytv-lx-resolver（services/lx-resolver，Node + QuickJS）
   ├─ LX 适配器：globalThis.lx 协议（六源合一、pdone 备用脚本）
   ├─ MusicFree 适配器：CommonJS + axios/Buffer/process 兼容层
   ├─ 脚本登记：sha256、enabled、priority、allowHosts、config
   └─ 解析缓存：URL 短 TTL（10–20 分钟）+ 负缓存（30–60 s）+ 健康统计
```

**已确认决定**：
- 曲库全站共享；收藏/历史/自建歌单按账号走现有 `/api/sync`（新增 kind：`musicFav`、`musicRecent`、`musicQueue`、`musicPlaylist`）。
- 音乐来源先使用洛雪 LX 音源（`hebijunge` 六源合一为主、`pdone` 脚本备用）+ MusicFree 插件（`maotoumao` 官方 Navidrome/WebDAV/歌词网/歌词千寻 + `hebijunge` 58 个插件中挑选）。
- 解析服务放 ECS，与 `mytv-hghub-service` 同机、独立进程/端口/用户；不修改 HGhub 服务本体。
- 第三方脚本不入库、不进 Pages 构建产物；只在 ECS 运行时目录，登记 sha256 与人工审核的域名白名单。
- 所有直链不下发浏览器：Worker 生成 `/p/<token>` 短时令牌（复用现有租约/续租/停止/代理/配额）；不保存音频文件。
- 缓存：搜索/榜单 10–30 分钟（Cache API）、曲目/专辑元数据 D1 长期（7 天刷新）、直链解析 10–20 分钟（解析服务内存，负缓存 30–60 s）、歌词 7 天、封面/台标 7 天、PWA SW 不缓存音频/API。
- 兼容原则：不改既有电台行为与租约语义；`AudioSession` 仍为唯一媒体元素/队列/租约所有者；`AudioDock` 呈现层只订阅状态。

## 3. 0.15.1 本轮冲刺（并行子任务）

### 任务 A：ECS 解析服务（`services/lx-resolver/**`）

- 新增 `musicfree-host.mjs`：QuickJS + CommonJS/`module.exports` + 最小 `axios`/`Buffer`/`process` 兼容层，支持 `search` / `getMediaSource` / `getLyric` / `getCover`；复用 `isHostAllowed` 私网/域名白名单、请求超时/响应上限、干净释放。
- 新增 `server.mjs`：Node 原生 `http`（零新依赖），监听 `127.0.0.1:${PORT:-17895}`，`Authorization: Bearer ${LX_TOKEN}`（`/health` 可无鉴权或同 token，见契约）。
- 脚本登记：`LX_STATE_DIR/registry.json` + `scripts/`；启动/重载时校验 sha256、enabled、priority、allowHosts；禁止路径穿越/符号链接。
- 解析策略：按平台匹配脚本（protocol + platform），音质优先用户选择、失败依健康度降级；每个候选调用后做可选 `Range: bytes=0-4095` 校验（默认开）；结果缓存 10 分钟、失败负缓存 30 秒；记录健康统计（成功/失败/延迟/HTTP 状态）。
- 接口契约见第 4 节；单测 `tests/unit/music-resolver.test.ts`（用合成脚本 + 注入 fetch，不联网）；`services/lx-resolver/README.md` 与 `deploy/`（systemd 模板、registry.example.json）更新。
- **禁止**：修改 `src/worker/**`、`public/**`、`migrations/**`；不提交任何第三方脚本；不实际部署/重启 ECS。

### 任务 B：Worker 音乐后端 + D1 0015

- `migrations/0015_music.sql`：`music_tracks`（`id`、`protocol`、`platform`、`platform_id`、`script_id`、`title`、`artist`、`album`、`albums_id`、`artwork`、`duration_ms`、`qualities_json`、`meta_json`、`created_at`、`updated_at`，唯一 `(protocol, platform, platform_id)`）、`music_playlists`、`music_playlist_items`。
- `src/worker/routes/music.ts`：`GET /api/music/search`（调用解析服务搜索、合并/入库 `music_tracks`、返回统一曲目 id `mu_<sha256>`、Cache API 10 分钟）；`GET /api/music/track/:id`；`GET /api/music/playlists`、`GET /api/music/playlists/:id`；管理员 `POST /api/music/playlists`、`PUT /api/music/playlists/:id`（含 items）——沿用 `requireAuth/requireCsrf` 与 `HttpError`。
- `src/worker/lib/music-store.ts`：解析服务客户端（优先 `env.LX_RESOLVER` service binding，否则 `LX_RESOLVER_URL` + `LX_RESOLVER_TOKEN`；均无则 503 `music_resolver_unavailable`）、track upsert、playlist 读写、`resolveMusicPlayback`。
- 扩展 `src/worker/routes/playback.ts`：`POST /api/play` 支持 `audioType: "music"`（`itemId` = trackId，`streamId` = 音质/auto）；调用 `resolveMusicPlayback` 取直链、`claimPlaybackLease`（`versionId` 用 `music:` 前缀）、`createPlaybackToken`（resource `{url, headers, kind}`），返回与电台同构的 `{leaseId, streamId, lineCount, kind, url:"/p/<token>", expiresAt, leaseExpiresAt}`；`/api/play/renew`、`/api/play/stop`、`/p/<token>` 代理/租约复用。必要时更新 `src/worker/routes/proxy.ts` 仅为 `music:` 补 token 校验；不要改动现有 radio/vod/hpp 路径。
- `src/worker/env.ts` 增加 `LX_RESOLVER?: Fetcher`、`LX_RESOLVER_URL?: string`、`LX_RESOLVER_TOKEN?: string`；在 `src/worker/index.ts` 注册 `musicRoutes`。
- 单测：`tests/unit/music-routes.test.ts`、`tests/unit/music-playback.test.ts`（mock 解析服务与 D1；覆盖未配置 503、搜索缓存/入库、歌单权限/CSRF、play 成功/解析失败/租约、旧 radio 用例不动）。
- **禁止**：修改 `services/lx-resolver/**`、`public/**`、`migrations/0015` 之外迁移、已有 radio/vod/hpp 行为；不部署。

### 任务 C：AudioSession 音乐能力 + AudioLibrary + AudioDock 进度

- `public/assets/audio-session.js`：
  - `type === 'music'` 支持 `seekable`：`currentTime`/`duration`/`seek(seconds)`；`ended` → 队列自动下一曲（循环/单曲可选）；Media Session position state（`setPositionState` 能力检测）；切歌/暂停/停止/销毁时清理状态与计时。
  - 开播请求按 item 类型选择：radio 仍 `audioType:'radio'`；music 使用 `audioType:'music'`, `itemId: current.id`, `streamId: quality/auto`，响应结构同 `/api/play` 契约；租约续租/停止/重连逻辑保持。
  - 扩展 state 输出：`duration`、`currentTime`、`repeat`（可选 `'off'|'all'|'one'`）、`shuffle`（可选）；不破坏现有电台测试。
- `public/assets/audio-library.js`：`createAudioLibrary` 支持可选 `kinds`（默认仍 `radioFav/radioRecent/radioQueue`）；音乐页用 `musicFav/musicRecent/musicQueue`；`safeItem` 保留 `type:'music'`、artist/album/duration/streams（不存 URL）。
- `public/assets/audio-dock.js` + `audio-dock.css`：当 `current.capabilities.seekable && duration>0` 时渲染进度条（可拖动 seek，仅音乐）；电台仍不显示虚构进度；停止态胶囊与现有交互不回退；保留 `aria-valuetext`/键盘操作。
- 单测：扩展 `tests/unit/audio-session*.test.ts`、`audio-library.test.ts`、`audio-dock.test.ts`；现有电台用例必须全过。
- **禁止**：修改 Worker/AI/`public/assets/music.js`/`public/index.html`；不改 `/api/play` 服务端实现。

### 任务 D：`/music` 页面骨架与导航

- `public/index.html`：在「电台」与「遥控」之间加入「音乐」导航（`id="nav-music"`, `href="/music"`, `data-link`）；接入 `music.css`。
- `public/assets/app.js`（必要时 `navigation.js`）：`/music` 路由渲染 `music.js` 页面实例，销毁/重建遵循现有 `renderRoute/cleanupView`；复用全局 `audioSession`、`audioLibrary`、`audioDock`；退出登录/切换账号清理。
- 新增 `public/assets/music.js` + `public/assets/music.css`：
  - 顶部搜索框（提交 `/api/music/search?q=...`）、结果列表（封面/标题/歌手/专辑/时长/平台标签、播放/暂停状态）；
  - 点击曲目写入 AudioSession 队列并播放（music item：`type:'music', isLive:false, capabilities:{seekable:true,...}`，streams 含 `auto`/音质）；
  - 收藏/最近（AudioLibrary music kinds）、共享歌单列表/详情（`/api/music/playlists*`）；
  - 空状态、加载、错误（503 解析服务不可用提示）、移动端适配、键盘可达、无敏感存储；
  - 仅使用第 4 节已定义 API，不调用不存在的接口；对未实现的后端能力做优雅降级（如歌单为空显示占位）。
- 新增 `scripts/check-music-browser.py`（可先提供本地 mock 路由回归，参考 `check-radio-browser.py`）与 `tests/unit/music-view.test.ts`；样式沿用 MyTV 深色/青色强调。
- **禁止**：修改 `src/worker/**`、`services/**`、`migrations/**`、`audio-session.js`/`audio-library.js`/`audio-dock.*`（这些由任务 C 负责）；不要修改 `public/sw.js`（主控统一升版本/缓存清单）。

## 4. 接口契约（本轮统一）

### 4.1 ECS 解析服务（内部，`Authorization: Bearer <LX_TOKEN>`）

- `GET /health` → `200 { ok:true, service:"mytv-lx-resolver", version, uptimeMs, scripts:number }`（/health 不要求 token，但只监听回环）。
- `GET /scripts` → `{ ok:true, scripts:[{ id, name, protocol:"lx"|"musicfree", platform, version, enabled, priority, allowHosts, sha256 }] }`。
- `POST /resolve` body：`{ protocol:"lx"|"musicfree", platform:string, scriptId?:string, quality?:string, musicInfo:object, verify?:boolean }`
  - 成功 `200 { ok:true, protocol, platform, scriptId, quality, url, kind:"hls"|"progressive", headers:{ [k:string]:string }, ms }`
  - 失败 `4xx/5xx { ok:false, code:string, message:string }`（`invalid_request`/`no_source`/`resolve_failed`/`timeout`/`upstream_unreachable`）。
- `POST /search` body：`{ protocol:"musicfree"|"lx", platform?:string, scriptId?:string, keyword:string, page?:number, type?:"music"|"album"|"artist" }`
  - 成功 `200 { ok:true, items:[{ protocol, platform, scriptId, platformId, title, artist, album, artwork, durationMs, meta }], hasMore:boolean }`
- `POST /lyric` body：`{ protocol, scriptId, platform, musicInfo }` → `{ ok:true, lyric?:string, tlyric?:string }`（无能力时 `{ ok:false, code:"not_supported" }` 200 或 404，可后置）。

### 4.2 Worker 音乐 API（同源，需登录；写操作需 CSRF）

- `GET /api/music/search?q=&page=1&limit=20&platform=` → `200 { items:[{ id:"mu_<sha256[:32]>", protocol, platform, trackId, title, artist, album, artwork, durationMs, qualities:string[] }], hasMore:boolean, total?:number }`；结果写入 `music_tracks` 并缓存 10 分钟。
- `GET /api/music/track/:id` → `200 { track:{...} }` / 404。
- `GET /api/music/playlists` → `200 { playlists:[{ id, title, description, cover, trackCount, updatedAt }] }`。
- `GET /api/music/playlists/:id` → `200 { playlist:{ id,title,description,cover,updatedAt, tracks:[...] } }`。
- `POST /api/play`（扩展）body：`{ audioType:"music", itemId:"mu_...", streamId:"auto"|"128k"|"320k"|..., leaseId?:string }` → 同电台 `200 { leaseId, streamId, lineCount, kind:"hls"|"progressive", url:"/p/<token>", expiresAt, leaseExpiresAt }`。
- `POST /api/play/renew` / `POST /api/play/stop` / `GET /p/<token>`：复用现有实现。

### 4.3 AudioItem（music）

```js
{
  id: "mu_...",
  type: "music",
  title, artist, album, artwork: "", duration: 269,
  sourceId: "music:qishui", sourceItemId: "7711446756395255843",
  isLive: false,
  capabilities: { seekable: true, hasLyrics: false, hasQualityOptions: true, hasAlternativeStreams: false },
  streams: [{ id: "auto", codec: "", bitrateKbps: null, protocol: "progressive", hls: false }],
}
```

## 5. 验收与集成

- 主控在每个子任务完成后核对实际 `git diff`、文件范围、单测结果；禁止子任务自报代替验收。
- 集成后统一执行：`npm run typecheck`、`npm test -- --maxWorkers=3`、`npm run build:pages:beta`、`git diff --check`；必要时补浏览器回归（需审批/用户配合）。
- 版本号与 `public/sw.js`（PWA_VERSION/SHELL_CACHE、新增 `music.js/music.css` 预缓存）由主控在集成时统一升级。
- 推送/部署由用户执行（SSH Host：`github-dayedaqing`）；主控提供精确命令。

## 6. 部署前置（后续 0.15.1 上线 B 时）

- ECS 新进程 `mytv-lx-resolver`：监听 `127.0.0.1:17895`（B）/`17894`（A），`LX_TOKEN` 独立高熵密钥，状态目录 `LX_STATE_DIR`（registry.json + scripts/，仅运行用户可写）。
- Cloudflare 侧：独立 Bridge Worker `mytv-lx-bridge-beta`（VPC/Tunnel 到 ECS 回环 + `LX_TOKEN`），Pages 绑定 `LX_RESOLVER`；或临时 HTTPS `LX_RESOLVER_URL` + `LX_RESOLVER_TOKEN`（仅服务端环境变量，不入库）。
- 部署前备份 B D1 并应用 `0015_music.sql`；先验证 resolver `/health`、Worker search、`/api/play` music 代理播放，再开页面。
