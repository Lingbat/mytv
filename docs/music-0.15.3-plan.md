# MyTV 0.15.3 歌词与个人多收藏夹开发计划

日期：2026-12-26（Asia/Shanghai）
基线：`dev` `4f7593e`（0.15.2 已发布 B；A/main 不动）。
目标：在现有音乐曲库、AudioSession 和账号同步上，增加歌词与个人多收藏夹，保持与电台/点播完全隔离。

## 1. 范围

- **歌词**
  - Worker：`GET /api/music/lyric/:trackId`，调用解析服务 `/lyric`，7 天服务端缓存；无歌词能力时返回空结果而不报错。
  - 前端：LRC 解析、同步高亮、翻译歌词、桌面侧栏/移动端抽屉、错误与空态。
  - 兼容：不新增音频元素，不改变播放租约；歌词只读，不写敏感存储。
- **个人多收藏夹**
  - 新增账号同步 kinds：`musicCollection`（收藏夹元数据）与 `musicCollectionItem`（成员）。
  - 新增批量曲目查询 `GET /api/music/tracks?ids=mu_...`，避免把完整曲目元数据塞进 `/api/sync` 的 8KB 单条限制。
  - 播放器/曲目列表可将当前曲目加入指定收藏夹；支持新建、重命名、删除、移除曲目和排序播放。
  - 与全站共享歌单 `music_playlists` 明确区分：前者全站管理员维护，后者仅当前账号同步。

## 2. 串行子任务

### Task 0.15.3a：Worker 歌词 API 与批量曲目 API

允许修改：`src/worker/lib/music-store.ts`、`src/worker/routes/music.ts`、`tests/unit/music-routes.test.ts`（或新增 `tests/unit/music-lyrics.test.ts`）。
禁止修改前端、解析服务、migrations、页面和版本文件。

验收：
- `resolveMusicLyric(env, trackId, userId?)` 复用 `musicInfo` 字段保真逻辑，调用解析服务 `/lyric`。
- `GET /api/music/lyric/:trackId` 需登录，返回 `{ lyric, tlyric, available }`；`not_supported` 返回 `available:false`；resolver 503/504/502 正确映射。
- 7 天 Cache API，key 不含用户数据；缓存命中不重复调用 resolver。
- `GET /api/music/tracks?ids=...` 校验 `mu_...`，最多 100 个，按请求顺序返回存在的曲目。
- 单测覆盖鉴权、缓存、not_supported、错误映射、批量顺序/无效 ID；`npm run typecheck`、`git diff --check` 通过。

### Task 0.15.3b：LRC 解析与歌词 UI

允许修改：新增 `public/assets/music-lyrics.js`、`public/assets/music.js`、`public/assets/music.css`、`tests/unit/music-view.test.ts`、`scripts/check-music-browser.py`（必要断言）。
禁止修改音频层、Worker、解析服务、版本文件。

验收：
- LRC 解析支持 `[mm:ss.xx]`、`[mm:ss.xxx]`、多时间戳行、翻译歌词、普通文本、空歌词、时间乱序。
- 音乐页当前为音乐时显示“歌词”入口；打开面板后调用 `/api/music/lyric/:trackId`，加载/空态/错误可见，按 `AudioSession.currentTime` 高亮当前行并自动滚动。
- 桌面侧栏、移动端抽屉，Escape/关闭按钮可退出；无歌词不阻断播放；无 innerHTML、无新 `<audio>`、无敏感存储。
- 浏览器回归覆盖打开/高亮/关闭；单测覆盖解析与视图。

### Task 0.15.3c：个人多收藏夹数据服务与音乐页集成

允许修改：新增 `public/assets/music-collections.js`、`public/assets/music.js`、`public/assets/music.css`、`public/assets/app.js`（只接线）、`tests/unit/music-collections.test.ts`、`tests/unit/music-view.test.ts`、`scripts/check-music-browser.py`。
禁止修改 Worker/解析服务/迁移/版本文件。

验收：
- 使用 `/api/sync` 的 `musicCollection` / `musicCollectionItem`；支持创建、重命名、删除、加入/移出、排序、读取；与 `musicFav`、共享歌单隔离。
- 批量使用 `GET /api/music/tracks?ids=` 还原曲目元数据；同步不可用时优雅降级。
- 播放器/曲目行提供“加入收藏夹”入口；收藏面板显示默认收藏与多个收藏夹；移动端可用。
- 单测覆盖同步调用、权限/离线降级、重复曲目、排序、删除级联；浏览器回归覆盖新建收藏夹、加入和播放。

### Task 0.15.3d：主控集成与验收

- 全量单测、类型检查、`build:pages:beta`、浏览器回归、`git diff --check`。
- 版本升 `0.15.3`，PWA `SHELL_CACHE` 修订递增，更新断言。
- 写 `docs/music-0.15.3-validation.md`，记录本地完成/未推送/未部署状态。

## 3. 后续里程碑

- 0.15.4：按歌曲/歌手/专辑/歌单搜索、筛选/排序、详情页。
- 0.15.5：深度音频元信息与精选/规则推荐。
