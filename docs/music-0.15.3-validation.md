# MyTV 0.15.3 歌词与个人多收藏夹验收记录

日期：2026-12-26（Asia/Shanghai）
基线：`dev` `4f7593e`（0.15.2 已发布 B；A/main 不动）。
状态：本地完成，未部署。

## 1. 本轮交付

### 0.15.3a Worker 歌词与批量曲目 API

- `src/worker/lib/music-store.ts`
  - 抽取 `buildMusicInfo()`，播放与歌词解析共用，完整保留原始 metadata 的类型/对象字段，只补齐缺失字段。
  - 新增 `resolveMusicLyric(env, trackId, userId?)`，调用解析服务 `/lyric`；`not_supported`/`no_source` 映射为 `{ lyric:'', tlyric:'', available:false }`，503/504/502 分别映射。
  - 新增 `getMusicTracksByIds(env, ids)`，按请求顺序去重、跳过缺失，80 个一批查询 D1。
  - `postResolver` 支持 `/lyric`，service binding 走 `/v1/lyric` 并带 `x-mytv-user`。
- `src/worker/routes/music.ts`
  - `GET /api/music/lyric/:trackId`：需要登录；Cache API key 不含用户信息，歌词缓存 7 天；不返回脚本 ID、meta 或上游 URL。
  - `GET /api/music/tracks?ids=...`：登录、严格校验、最多 100 个、去重保序、缺失跳过。
- `tests/unit/music-routes.test.ts` 补充歌词鉴权/保真/缓存/错误映射/空歌词/超限与批量曲目边界测试。

### 0.15.3b LRC 解析与歌词 UI

- 新增 `public/assets/music-lyrics.js`
  - `parseLrc`：支持 `[mm:ss.xx]`、`[mm:ss.xxx]`、多时间戳行、乱序排序、元数据跳过、纯文本与空文本。
  - `activeLyricIndex` 与 `alignLyricLines` 支持同步高亮和翻译歌词对齐。
- `public/assets/music.js` / `public/assets/music.css`
  - 当前音乐时显示“歌词”入口；桌面右侧歌词面板、移动端底部抽屉。
  - 请求 `/api/music/lyric/:trackId`，支持本次页面内存缓存、加载/空歌词/503/普通错误重试。
  - 按 `AudioSession.currentTime` 高亮当前行并安全滚动；切歌刷新，切到电台/无音乐关闭。
  - Escape/关闭按钮、焦点回入口；销毁 abort；无 innerHTML、无新 `<audio>`、无持久化存储。
- 新增 `tests/unit/music-lyrics.test.ts`，更新 `tests/unit/music-view.test.ts` 与浏览器回归脚本。

### 0.15.3c 个人多收藏夹

- 新增 `public/assets/music-collections.js`
  - 账号同步 kinds：`musicCollection`（收藏夹元数据）与 `musicCollectionItem`（成员/顺序）。
  - 只持久化收藏夹名称、曲目 ID、position、时间；完整曲目元数据按需通过批量 tracks API 还原。
  - 支持创建、重命名、删除级联、加入/移出、重复加入幂等、重排、订阅/销毁；名称与 `mu_...` ID 校验。
- `public/assets/app.js` 增加 `ensureMusicCollections()` 接线与清理，不改路由/音频层。
- `public/assets/music.js` / `public/assets/music.css`
  - 新增“收藏夹”二级导航；可创建、重命名、两段确认删除、打开详情、播放全部、单曲播放、移出曲目。
  - 曲目行提供“加入收藏夹”入口；弹出 `role=dialog` 选择面板，支持选择已有收藏夹或现场新建后加入。
  - 默认 ♥ 仍使用 `musicFav`；共享歌单仍只读；无 collections 服务时降级提示。
- 新增 `tests/unit/music-collections.test.ts`，更新 `tests/unit/music-view.test.ts` 与浏览器回归脚本。

## 2. 集成项

- 版本升至 `0.15.3`；PWA `PWA_VERSION=0.15.3`、`SHELL_CACHE` 修订 `r25`。
- `public/sw.js` 加入 `/assets/music-lyrics.js` 与 `/assets/music-collections.js`。
- 更新 `tests/unit/pwa.test.ts`、`tests/unit/hpp-app-integration.test.ts` 断言。
- 主控修正浏览器回归：收藏夹已播放第一首后，共享歌单改为点击第二首，避免同曲 toggle 导致后续“仍在播放”断言误判。

## 3. 验证结果

| 检查 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm test -- --maxWorkers=3` | 142 个测试文件、1953 项测试全部通过 |
| `npm run build:pages:beta` | 通过 |
| `python3 scripts/check-music-browser.py` | 10 组 PASS（含歌词、收藏夹、移动端、既有音乐/电台回归） |
| `git diff --check` | 通过 |
| `node --check` 音乐模块 | 通过 |

## 4. 未验证项与保留决策

- 未执行 B 部署或真实线上联调；真实 MusicFree/LX 插件的歌词返回格式与账号跨设备同步仍需上线验收。
- 歌词空结果（`not_supported`/`no_source`）当前与服务端 7 天缓存策略一致；若后续新增歌词脚本，可能需要等待缓存过期或清缓存。
- 单条 lyric/tlyric 超过 256 KiB 时 Worker 返回 502 `music_lyric_invalid_response`，不截断显示。
- 个人收藏夹使用现有 `/api/sync` 的 8 KB 单条限制，成员拆成独立记录，避免大收藏夹触碰限制。
