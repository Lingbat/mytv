# MyTV 0.15.5 深度音频信息与规则推荐验收记录

日期：2026-12-26（Asia/Shanghai）
基线：`dev` `a3012de`（0.15.4 本地提交；A/main 未动）。
状态：本地完成，待提交；未推送、未部署、未执行远端 D1 迁移。

## 1. 本轮交付

### 0.15.5a Resolver 限流量音频信息探测

- 新增 `services/lx-resolver/audio-probe.mjs`
  - 解析 MP3（ID3v2 + MPEG frame）、FLAC STREAMINFO、WAV fmt、OGG Vorbis/Opus、AAC ADTS、MP4/M4A faststart（ftyp/moov/stsd/esds）以及 HLS 主/媒体清单。
  - 字段严格限定为有界整数或 `null`；文件大小与时长可得时估算码率，使用 `probeSource` 的 `+estimated` 标记。
  - HLS 选最高 `AVERAGE-BANDWIDTH`/`BANDWIDTH` 变体，解析 CODECS 与有 ENDLIST 的 EXTINF 时长；不伪造 HLS 文件大小或直播时长。
- `services/lx-resolver/server.mjs`
  - 新增 `service.audioInfo()` 与 `POST /audio-info`，保留现有 `/resolve`、`/search`、`/entity`、`/lyric` 契约。
  - 渐进式探测最多读取 128 KiB，HLS 清单最多 256 KiB；逐跳校验允许域名与公网 DNS，限制重定向上限、超时并拒绝非 identity 压缩响应。
  - 响应不返回上游 URL、请求头、scriptId 或 musicInfo。
- 更新 `services/lx-resolver/README.md` 与 `tests/unit/music-resolver.test.ts`。

### 0.15.5b Worker 音频信息缓存与 API

- 新增 `migrations/0017_music_audio_info.sql`
  - 新增 `music_audio_info` 表，复合主键 `(track_id, quality)`，外键级联删除，带数值/长度/NUL 约束和过期时间索引。
  - 不保存上游 URL、headers、scriptId 或原始 musicInfo。
- `src/worker/lib/music-store.ts`
  - 新增 `MUSIC_AUDIO_INFO_CACHE_TTL_MS`（7 天）、`MusicAudioInfoDTO`、`resolveMusicAudioInfo()`。
  - `postResolver` 支持 `/audio-info`（binding `/v1/audio-info`）；audio_info 上下文错误映射为 404/502/503/504。
  - 缓存命中返回 `cached:true`；过期或缺失时调用 Resolver，清洗字段、强制 HLS `fileSizeBytes:null` 并 upsert。
- `src/worker/routes/music.ts`
  - 新增需登录的 `GET /api/music/audio-info/:trackId?quality=auto`，支持 auto/指定音质，严格校验曲目 ID 与 quality。
- 更新 `tests/unit/music-routes.test.ts`，测试库迁移加入 `0017`。

### 0.15.5c Worker 规则推荐 API

- `src/worker/lib/music-store.ts`
  - 新增 `MusicRecommendationsDTO` 与 `getMusicRecommendations()`。
  - 仅使用当前用户 `account_items` 的 `musicFav`/`musicRecent` 非删除记录作为信号（最多 200 条扫描、60 个种子、损坏配置跳过），不读取其他用户私有数据。
  - 从全站最近 300 条 `music_tracks` 评分：同歌手 +5、同平台 +1；`forYou` 排除种子并稳定排序，`discover` 排除种子/`forYou` 去重。
  - 只输出既有 `MusicTrackDTO`，不包含 meta/scriptId/URL。
- `src/worker/routes/music.ts`
  - 新增需登录的 `GET /api/music/recommendations?limit=12`，limit 1..24，no-store。
- 更新 `tests/unit/music-routes.test.ts`，测试库加入 `0002_sync.sql`。

### 0.15.5d 音乐页音频信息面板与推荐位

- `public/assets/music.js` / `public/assets/music.css`
  - 曲目行新增音频信息入口，打开响应式对话框/移动端抽屉，展示封面、标题、歌手、专辑、平台、当前音质、格式、MIME、编码、码率、采样率、位深、声道、文件大小、播放类型、时长、探测来源。
  - 优先读取当前 AudioSession 选中音质，回退 `auto`；HLS 显示“HLS 不提供文件大小”，估算码率标记“（估算）”，未知字段显示占位。
  - 支持加载/错误重试/关闭/Escape/焦点恢复/请求中止；不新增 `<audio>`、innerHTML 或敏感存储。
  - 首页新增“为你推荐”和“曲库新发现”，仅显示非空区块；推荐失败显示可重试提示且不影响既有首页内容。
- 更新 `tests/unit/music-view.test.ts` 与 `scripts/check-music-browser.py`。

### 0.15.5e 主控集成

- `deploy/lx-bridge/src/index.mjs` 路径正则支持连字符并新增 `/v1/audio-info` → `/audio-info`，沿用 POST、用户校验、鉴权注入、请求/响应上限和超时策略；同步更新 Bridge/部署文档与测试。
- 版本升至 `0.15.5`；PWA `PWA_VERSION=0.15.5`、`SHELL_CACHE` 修订 `r27`；更新 PWA/HPP 断言。
- 不新增静态模块，不修改 `SHELL_ASSETS` 清单。

## 2. 验证结果

| 检查 | 结果 |
|---|---|
| 0.15.5a/b 组合测试（Resolver、Worker、播放） | 3 文件 / 68 项通过 |
| 0.15.5c 组合测试（推荐与既有 Worker） | 3 文件 / 74 项通过 |
| 0.15.5d 组合测试（前端、歌词、收藏夹、电台） | 4 文件 / 81 项通过 |
| 集成测试（Bridge、PWA、HPP） | 3 文件 / 26 项通过 |
| `npm run typecheck` | 通过 |
| `npm test -- --maxWorkers=3` | 142 个测试文件 / 2006 项测试通过 |
| `npm run build:pages:beta` | 通过 |
| `python3 scripts/check-music-browser.py` | 19 组 PASS（推荐、音频信息 MP3/FLAC/HLS、歌词、收藏夹、搜索、详情、播放、快照、移动端） |
| `node --check`（Bridge、Resolver、audio-probe、music.js、sw.js） | 通过 |
| `git diff --check` | 通过 |

## 3. 未验证项与保留决策

- 未对真实线上音频源执行联网探测；不同平台返回的 Content-Type、Range 支持、MP4 `moov` 位置和 HLS 清单差异需在 B 站联调确认。
- 非 faststart MP4 若 128 KiB 首样本不含 `moov`，只返回可确定的 MIME/编码，采样率/声道等保持 `null`，不额外拉取文件尾部。
- 非规范 206 响应若缺少 `Content-Range`，不把局部 `Content-Length` 当作完整文件大小；HLS 不承诺总文件大小。
- 未执行 B/A 的远端 D1 迁移，也未部署 Bridge Worker、ECS 解析服务或 Pages；上线需应用本轮新增的 `0016`、`0017` 迁移，并同步更新 ECS 与 Bridge。
- 推荐基于当前用户收藏/最近收听与全站最近 300 条曲库记录；更老曲目暂不进入推荐候选，后续可结合线上数据扩展。
