# MyTV 0.15.2 音乐首页与播放器验收记录

日期：2026-12-26（Asia/Shanghai）
基线：`dev` `0284bd3`（0.15.1 已部署 B；A/main 不动）。
状态：本地完成，未 commit、未 push、未部署。

## 1. 本轮交付

### 0.15.2a 音乐首页与二级导航

- `public/assets/music.js` / `public/assets/music.css`
  - 音乐页默认进入 `home`，不再因为空搜索词显示空白页。
  - 二级导航：首页 / 搜索 / 歌单 / 收藏 / 最近；桌面端左侧导航，移动端横向可滚动。
  - 首页复用现有数据源展示继续播放、最近收听、我的收藏、共享歌单（最多 6 项）；全部为空时显示欢迎与可点击的搜索引导。
  - “继续播放”只对 `item.type === 'music'` 展示；点击曲目继续播放，点击歌单进入现有歌单详情。
  - 兼容旧快照的 `search/playlists/favorites/recent`，新增 `home` 快照；导航支持方向键/Home/End、`aria-selected` 与 `aria-current`。
- `scripts/check-music-browser.py`
  - 首屏改为验证首页与歌单加载，再切换搜索完成原有搜索/播放/收藏/歌单/快照/移动端回归。

### 0.15.2b 音乐专用播放器展示

- `public/assets/audio-dock.js` / `public/assets/audio-dock.css`
  - `AudioDock` 增加 `data-audio-kind`（`music`/`radio`/`idle`）和 `is-music` 模式。
  - 音乐模式：收藏按钮（通过注入的 `musicLibrary` 操作 `musicFav`）、上一首/下一首、播放暂停、进度、音量、展开、浮动小窗；隐藏电台式停止按钮，线路标签改为“音质”，展示歌手/专辑。
  - 电台模式保持原有线路切换、停止、折叠小窗、悬浮启动按钮、上一台/下一台和空格键播放暂停。
  - 收藏按钮同步显示 `aria-pressed`、收藏/取消收藏文案及不可用提示；library 变更订阅与 `destroy()` 退订完整清理。
- `public/assets/app.js`
  - 仅在 `ensureAudioDock()` 通过 `getLibrary: () => ensureMusicLibrary()` 惰性接入音乐收藏；未引入第二个 `<audio>`，AudioSession 仍是唯一媒体/队列/租约所有者。

## 2. 主控集成

- 版本升至 `0.15.2`（`package.json`、`package-lock.json`）。
- PWA：`public/sw.js` `PWA_VERSION=0.15.2`，`SHELL_CACHE` 修订 `r24`；更新 `pwa.test.ts` 与 `hpp-app-integration.test.ts` 断言。
- `.gitignore` 增加 `__pycache__/` 与 `*.pyc`，避免本地浏览器回归产生字节码文件。
- 主控适配浏览器脚本：音乐模式停止按钮按设计隐藏，因此移动端回归改用音乐模式断言、收藏按钮可见与暂停状态验证。

## 3. 验证结果

| 检查 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm test -- --maxWorkers=3` | 140 个测试文件、1918 项测试全部通过 |
| `npm run build:pages:beta` | 通过；生成 `dist/pages/_worker.js` 与最新音乐静态资源 |
| `python3 scripts/check-music-browser.py` | 8/8 PASS（本地 mock Chromium，无公网请求） |
| `git diff --check` | 通过 |

浏览器回归覆盖：首页首屏与共享歌单、搜索/平台/分页、播放高亮、暂停继续、收藏/最近、歌单详情、跨路由历史快照、390px 移动端音乐 dock 无横向溢出。

## 4. 未验证项

- 未执行 git commit/push。
- 未部署 B，未触碰 A/main；B 站仍运行 0.15.1。
- 浏览器回归为本地 mock，未做 B 线上真实接口验收。
- 本轮不包含歌词、个人多收藏夹、歌手/专辑/歌单搜索、深度音频文件标签和推荐榜单；按 `docs/music-0.15.2-plan.md` 串行进入后续里程碑。
