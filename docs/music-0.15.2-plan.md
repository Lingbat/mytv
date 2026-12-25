# MyTV 0.15.2 音乐首页与播放器开发计划

日期：2026-12-26（Asia/Shanghai）
基线：本地 `dev` `0284bd3`（0.15.1 已部署 B；A/main 不动）。
目标：在不引入第二个播放器的前提下，把 `/music` 从“搜索工具页”升级为可用的音乐首页，并让共享播放器具备音乐专用展示能力。全程串行开发，先完成一个子任务并验收，再派发下一个。

## 1. 本轮范围（0.15.2）

- **首页非空**：默认进入 `home`，而不是空搜索页；加载继续播放、最近收听、我的收藏、共享歌单；无任何数据时显示引导搜索，不留白。
- **音乐导航**：音乐页增加左侧/顶部二级导航：首页、搜索、歌单、收藏、最近；移动端适配。
- **音乐专用播放器**：复用全局 `AudioSession`，`AudioDock` 在 `current.type === 'music'` 时展示封面、歌名、歌手、专辑、收藏按钮、上一首/播放/下一首、进度与音量；电台模式保留线路切换、停止、折叠小窗和悬浮启动按钮。
- **基础元信息**：标题、艺术家、专辑、封面、时长、平台、音质/线路、当前播放状态；不承诺文件大小/采样率等深度标签（放 0.15.5）。
- **兼容**：旧音乐快照、`AudioSession` 租约、电台播放、点播/HPP 互斥、PWA 离线壳均不回归。

## 2. 串行子任务

### Task 0.15.2a：音乐首页与二级导航

允许修改：`public/assets/music.js`、`public/assets/music.css`、`tests/unit/music-view.test.ts`、`scripts/check-music-browser.py`（只改必要断言/交互）。

验收：
- `/music` 首次进入默认首页，不发起无意义搜索，能够加载共享歌单与本地库数据。
- 首页展示“继续播放/最近收听/我的收藏/共享歌单”，空数据时显示引导而不是空白。
- 搜索仍可用；旧快照仍可恢复。
- `npx vitest run tests/unit/music-view.test.ts`、`python3 scripts/check-music-browser.py` 通过。

### Task 0.15.2b：音乐专用播放器展示

允许修改：`public/assets/audio-dock.js`、`public/assets/audio-dock.css`、`public/assets/app.js`、`tests/unit/audio-dock.test.ts`、`tests/unit/music-view.test.ts`（仅相关断言）。

验收：
- `current.type === 'music'` 时展示封面/歌手/专辑/收藏/上一首/下一首/播放暂停/进度/音量；收藏通过 `musicFav` 工作。
- `current.type === 'radio'` 保持现有线路、停止、折叠、小窗、空格键与悬浮启动按钮。
- 仍然只有 `AudioSession` 一个媒体元素/队列/租约所有者。
- 相关单测与浏览器回归通过。

### Task 0.15.2c：主控集成与验收

- 全量单测、类型检查、`build:pages:beta`、浏览器回归、`git diff --check`。
- 版本升 `0.15.2`，PWA `SHELL_CACHE` 修订递增，更新测试断言。
- 写 `docs/music-0.15.2-validation.md`，记录本地完成/未推送/未部署状态。

## 3. 后续串行里程碑

| 版本 | 内容 | 关键依赖 |
|---|---|---|
| 0.15.3 | 歌词（LRC + 同步高亮）与个人多收藏夹 | Worker `/api/music/lyric/:trackId`、`/api/sync` 新 kinds、批量曲目 API |
| 0.15.4 | 按歌曲/歌手/专辑/歌单搜索，筛选/排序，详情页 | 解析服务 `type` 透传、MusicFree `getAlbumInfo`/`getArtistWorks`/`getMusicSheetInfo` 白名单 |
| 0.15.5 | 深度音频元信息（MIME/码率/采样率/位深/大小）与精选/规则推荐 | ECS 侧 `music-metadata` 或等价解析、D1 缓存、插件能力矩阵 |

## 4. 明确不做

- 不复制咪咕品牌/广告/付费内容，只借鉴信息架构与交互模式。
- 不新增第二个 `<audio>` 元素或第二套播放器状态。
- 不依赖 MusicFree 插件提供统一的推荐/榜单/曲风接口；先用 MyTV 自己的共享歌单与规则推荐。
- 不在 0.15.2 中承诺 HLS 总文件大小或全平台完整音频标签。
