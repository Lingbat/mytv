# MyTV 0.15.4 音乐多类型搜索与详情开发计划

日期：2026-12-26（Asia/Shanghai）
基线：`dev` `e530b7e`（0.15.3 本地完成；A/main 不动）。
目标：在现有歌曲搜索/播放/歌词/收藏夹之上，增加歌手、专辑、歌单搜索与详情，以及搜索筛选/排序；不依赖插件提供统一推荐/榜单接口。

## 1. 范围

- 搜索类型：`music`（歌曲）、`artist`（歌手）、`album`（专辑）、`playlist`（歌单，解析层映射为 MusicFree 的 `sheet`）。
- 实体详情：歌手作品、专辑曲目、歌单曲目；详情中的曲目写入 `music_tracks`，可继续走现有 `/api/play`。
- 实体元数据：新增 D1 `music_entities`（`0016`）保存稳定实体 id `me_<hash>` 和插件原始 meta；不把 meta 暴露给浏览器。
- 筛选/排序：平台/类型筛选；结果支持相关度/时长/音质（歌曲）或名称/曲目数（实体）排序；分类先以共享歌单/已有实体为主，不做全平台曲风爬取。
- 插件能力：解析服务暴露 MusicFree `supportedSearchType`/`supportedQualities`/支持动作；不支持的搜索/详情类型按插件降级。

## 2. 串行子任务

### Task 0.15.4a：Resolver 实体搜索/详情能力

允许修改：`services/lx-resolver/musicfree-host.mjs`、`services/lx-resolver/server.mjs`、`services/lx-resolver/README.md`、`tests/unit/music-resolver.test.ts`。
禁止修改 Worker、前端、迁移、版本文件。

验收：
- MusicFree host 动作白名单增加 `getAlbumInfo`、`getArtistWorks`、`getMusicSheetInfo`、`getPlaylistInfo`（存在才暴露）；读取并暴露插件 `supportedSearchType`、`supportedQualities` 等能力到 meta/listScripts。
- `POST /search` 支持 `type=music|album|artist|sheet|playlist`（`playlist` 归一为 `sheet`），匹配 MusicFree 插件 `search(query,page,type)`；实体结果返回 `entityType/platform/scriptId/platformId/title/artist/artwork/description/trackCount/meta`，不要求音乐曲目字段。
- 新增 `POST /entity`（或等价详情接口）：按 protocol/platform/scriptId/entityType/entityId/musicInfo 调 `getAlbumInfo`/`getArtistWorks`/`getMusicSheetInfo`/`getPlaylistInfo`，返回实体摘要 + 曲目列表 + `hasMore`；不支持时返回 `not_supported`，失败按解析错误映射。
- 保持已有 `search`（music）和 `/resolve`、`/lyric` 兼容；单测覆盖实体搜索、详情、能力声明、无能力降级与原有回归。

### Task 0.15.4b：Worker 实体曲库、搜索类型与详情 API

允许修改：`migrations/0016_music_entities.sql`、`src/worker/lib/music-store.ts`、`src/worker/routes/music.ts`、`tests/unit/music-routes.test.ts`。
禁止修改前端、resolver、版本文件。

验收：
- 迁移只新增 `music_entities`；稳定 id `me_<sha256(protocol/platform/entityType/platformId)[:32]>`，保存 meta_json 与服务端脚本信息；浏览器 DTO 不含 meta/scriptId/上游 URL。
- `GET /api/music/search?q=&type=music|album|artist|playlist`：music 保持现有 `MusicTrackDTO`；实体类型返回统一实体 DTO（`id,entityType,protocol,platform,trackId,title,artist,artwork,description,trackCount`），并 upsert `music_entities`；Cache API 10 分钟，key 含 type。
- `GET /api/music/entity/:id?page=1`：登录、解析实体、调用 resolver 详情，将返回的曲目规范化/upsert 到 `music_tracks`，返回 `{entity, tracks: MusicTrackDTO[], hasMore}`；不存在/不支持/解析失败明确映射。
- D1 与实体/曲目 ID 校验、分页/参数上限、缓存与敏感字段不泄露测试；原有 track/lyric/tracks/playlists 路由回归通过。

### Task 0.15.4c：音乐页多类型搜索、详情与排序

允许修改：`public/assets/music.js`、`public/assets/music.css`、`tests/unit/music-view.test.ts`、`scripts/check-music-browser.py`。
禁止修改 Worker/resolver/sw/版本文件。

验收：
- 搜索栏增加类型切换：歌曲/歌手/专辑/歌单；`/api/music/search?type=...` 结果按类型渲染卡片；无平台能力/空结果显示明确状态。
- 歌手/专辑/歌单卡片可点击进入详情面板/视图，调用 `/api/music/entity/:id`，展示摘要与曲目，支持播放全部/单曲播放；返回搜索/列表状态保持。
- 增加排序控件（相关度、时长、音质；实体支持名称/曲目数）与平台/类型筛选；分类/标签基于现有共享歌单/实体，不假造插件不提供的数据。
- 保留首页、歌词、收藏夹、默认收藏、Shared playlists、AudioDock 与电台行为；移动端无横向溢出、无新 `<audio>`/innerHTML/敏感存储。
- 单测与浏览器回归覆盖歌/歌手/专辑/歌单切换、详情打开/播放、排序筛选、旧快照兼容。

### Task 0.15.4d：主控集成与验收

- 全量单测、类型检查、`build:pages:beta`、浏览器回归、`git diff --check`。
- 版本升 `0.15.4`，PWA `SHELL_CACHE` 修订递增，更新断言。
- 写 `docs/music-0.15.4-validation.md`；说明插件能力差异、未验证的真实 MusicFree 插件行为。

## 3. 后续

- 0.15.5：深度音频元信息（MIME/码率/采样率/位深/大小）与精选/规则推荐。
