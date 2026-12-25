# MyTV 0.15.5 深度音频信息与规则推荐开发计划

日期：2026-12-26（Asia/Shanghai）
基线：`dev` `a3012de`（0.15.4 本地提交；A/main 不动）。
目标：为音乐曲目增加服务端可缓存的音频元信息（格式、编码、码率、采样率、位深、声道、文件大小、HLS 信息），并在首页加入基于本人收藏/最近收听和全站共享曲库的规则推荐；不依赖 MusicFree 插件提供统一推荐接口。

## 1. 范围与边界

- 音频信息由 Resolver 在服务端限流量探测，浏览器只拿到脱敏 DTO，不返回直链、请求头、脚本 ID 或 meta。
- 目标格式：渐进式 MP3/FLAC/M4A-MP4/AAC ADTS/WAV/OGG，以及 HLS 主/媒体清单；无法确定的字段返回 `null`，不伪造。
- 探测采用小范围 Range 采样（渐进式最多约 128 KiB；MP4 需要时最多补一次尾部采样），HLS 清单同样限制字节数；必须复用现有公网域名校验、重定向次数、超时和允许域名策略。
- Worker 新增 `music_audio_info` D1 缓存（7 天），按 `track_id + quality` 保存；不缓存上游 URL/headers。
- 推荐只使用当前登录用户自己的 `musicFav`/`musicRecent` 作为信号，并用全站已入库 `music_tracks` 作为候选；共享歌单继续作为运营精选内容，不伪造曲风或榜单接口。
- 不新增第二个播放器或 `<audio>`；所有播放继续走既有 AudioSession/AudioDock。

## 2. 串行子任务

### Task 0.15.5a：Resolver 音频信息探测

允许修改：新增 `services/lx-resolver/audio-probe.mjs`，修改 `services/lx-resolver/server.mjs`、`services/lx-resolver/README.md`、`tests/unit/music-resolver.test.ts`。
禁止修改 Worker、前端、迁移、Bridge、版本/PWA、docs/deploy。

验收：
- 新增 `POST /audio-info`，请求 `{protocol, platform, scriptId?, quality?, musicInfo}`；内部解析音源后执行限流量探测，返回 `{ok:true, protocol, platform, quality, kind, mime, codec, bitrateKbps, sampleRateHz, bitDepth, channels, fileSizeBytes, durationMs, probeSource}`。
- 渐进式支持响应头 + 文件头嗅探：MP3、FLAC、MP4/M4A、AAC ADTS、WAV、OGG；至少准确解析 MP3/FLAC/WAV/OGG 的常见字段，MP4/M4A 在 `moov` 可见时解析采样率/声道，不可见时保留 MIME/编码并允许其他字段为 `null`，码率可用文件大小与时长估算。
- HLS 支持主清单最高码率变体选择、`BANDWIDTH`/`AVERAGE-BANDWIDTH`/`CODECS` 和媒体清单 `EXTINF` 时长；HLS 的 `fileSizeBytes` 固定为 `null`。
- 所有网络探测必须校验协议/允许域名/公网 DNS/重定向次数/超时/字节上限，错误脱敏；不得返回上游 URL/headers。
- 测试覆盖请求校验、鉴权/方法、MP3/FLAC/WAV/OGG/MP4 样例、HLS 主/媒体清单、重定向安全、字节上限与错误映射；保持现有 `/resolve`、`/search`、`/entity`、`/lyric` 测试全部通过。

### Task 0.15.5b：Worker 音频信息缓存与 API

允许修改：新增 `migrations/0017_music_audio_info.sql`，修改 `src/worker/lib/music-store.ts`、`src/worker/routes/music.ts`、`tests/unit/music-routes.test.ts`。
禁止修改 Resolver、前端、Bridge、版本/PWA、docs/deploy。

验收：
- 新增 `music_audio_info` 表（按 `track_id + quality` 主键、外键级联、字段约束、过期时间），仅新增不改旧表。
- `postResolver` 支持 `/audio-info`，service binding 路径为 `/v1/audio-info` 并携带 `x-mytv-user`。
- 新增 `resolveMusicAudioInfo(env, trackId, quality, userId?)`：校验曲目/音质，7 天内命中 D1 缓存；过期或缺失时调用 Resolver，规范化字段并 upsert 缓存。
- 新增 `GET /api/music/audio-info/:trackId?quality=auto`：需要登录；返回脱敏 DTO（含 `trackId, quality, kind, mime, codec, bitrateKbps, sampleRateHz, bitDepth, channels, fileSizeBytes, durationMs, probeSource, probedAt, expiresAt, cached`）；无效 id/音质、Resolver 503/504/502/404 明确映射。
- 测试覆盖缓存命中/过期刷新、字段边界与脱敏、`auto`/指定音质、track 不存在、鉴权、错误映射和 0017 幂等/约束；既有音乐路由全部回归。

### Task 0.15.5c：Worker 规则推荐 API

允许修改：`src/worker/lib/music-store.ts`、`src/worker/routes/music.ts`、`tests/unit/music-routes.test.ts`。
禁止修改前端、Resolver、迁移、Bridge、版本/PWA、docs/deploy。

验收：
- 新增 `GET /api/music/recommendations?limit=12`（需要登录，limit 1..24）：返回 `{forYou: MusicTrackDTO[], discover: MusicTrackDTO[], personalized: boolean}`。
- 只读取当前用户 `account_items` 中非删除的 `musicFav`/`musicRecent` 记录作为信号，解析失败/无效 ID 安全跳过；不读取或暴露其他用户收藏。
- `forYou` 排除已收藏/最近收听的种子曲目，按同歌手优先、同平台次之、更新时间排序；无个人信号时为空并 `personalized:false`。
- `discover` 从全站共享 `music_tracks` 取最近入库曲目，排除种子和 forYou 重复项，安全返回现有 `MusicTrackDTO`。
- 测试覆盖个人信号排序、种子排除、跨用户隔离、损坏 payload 跳过、limit/鉴权、空个人信号降级和 DTO 不含私有字段；既有路由回归。

### Task 0.15.5d：音乐页音频信息面板与推荐位

允许修改：`public/assets/music.js`、`public/assets/music.css`、`tests/unit/music-view.test.ts`、`scripts/check-music-browser.py`。
禁止修改音频会话/播放器、Worker、Resolver、版本/PWA、app.js、docs/deploy。

验收：
- 曲目行增加“音频信息”入口（`data-music-action` 可测），打开响应式对话框/抽屉；按当前播放音质（若可获得，否则 `auto`）请求 `/api/music/audio-info/:trackId`。
- 展示标题/歌手/专辑/封面、格式/MIME、编码、码率、采样率、位深、声道、文件大小、播放类型、时长、平台/音质；未知字段显示“未知”或明确说明，HLS 不显示虚构文件大小；支持加载/错误重试/关闭/Escape。
- 首页增加“为你推荐”（有个人信号时展示）和“曲库新发现”区块，调用 `/api/music/recommendations`；空推荐不造成空白页，失败可重试且不影响现有首页/共享歌单；推荐曲目可播放/收藏/加收藏夹并保持高亮。
- 保留 0.15.4 多类型搜索、实体详情、歌词、收藏夹、共享歌单、AudioDock、电台行为；无新 `<audio>`/innerHTML/敏感存储，移动端无横向溢出。
- 更新单测与浏览器 mock/断言，覆盖音频信息加载/未知字段/HLS、推荐渲染/播放/空降级、旧快照与移动端。

### Task 0.15.5e：主控集成与验收

- Bridge 增加 `/v1/audio-info` → `/audio-info`，更新 Bridge 模板、部署文档与 `tests/unit/lx-bridge.test.ts`。
- 版本升 `0.15.5`，PWA `PWA_VERSION=0.15.5`、`SHELL_CACHE` 修订 `r27`，更新断言。
- 全量单测、类型检查、`build:pages:beta`、Chromium 回归、语法检查、`git diff --check`。
- 新增 `docs/music-0.15.5-validation.md`，记录本地完成/未推送/未部署、真实插件未验证项。

## 3. 后续

- 0.15.6：真实插件音频信息联调、缓存清理策略、元信息覆盖率和推荐反馈闭环（需线上数据验证后再定）。
