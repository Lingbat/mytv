# MyTV 0.15.7 音乐平台发现能力验收记录

日期：2026-12-26（Asia/Shanghai）
基线：`dev` `d7b4d5d`（0.15.6.2）
目标：接入 6 个主流 MusicFree 插件的平台榜单、榜单歌曲详情、推荐歌单标签、按标签推荐歌单和热搜词，并实现“当天首次访问拉取、当天复用”的每日快照缓存。

## 1. 实现结果

### 1.1 Resolver 层（0.15.7a）

- `MUSICFREE_ACTIONS` 新增并开放：
  - `getTopLists`
  - `getTopListDetail`
  - `getRecommendSheetTags`
  - `getRecommendSheetsByTag`
  - `getHotSearch`
- 新增 Resolver 服务方法与路由：
  - `topLists` / `POST /top-lists`
  - `topListDetail` / `POST /top-list-detail`
  - `recommendTags` / `POST /recommend-tags`
  - `recommendSheets` / `POST /recommend-sheets`
  - `hotSearch` / `POST /hot-search`
- 统一处理 6 源差异：分组的榜单列表、`musicList` 榜单详情、`pinned + data` 标签、汽水 pinned-only 标签、分页 `isEnd` 推荐歌单、字符串/对象热搜。
- 单平台失败以 `failures: [{ platform, code }]` 隔离；榜单详情最多 100 首，推荐歌单每页最多 30 条，热搜每平台最多 50 条。
- 真实联调发现并修复：插件导出的展示名（如 `qq`/`kugou`/`kuwo`）不能作为平台代码；Resolver 统一输出 registry 代码 `tx/kw/wy/kg/mg/qishui`，保证榜单详情、推荐歌单等后续调用能选中同一插件。
- `getDailyRecommendations`、`getPersonalRadar` 未开放，避免把匿名结果伪装成个性化推荐。

### 1.2 Bridge、Worker 与 D1（0.15.7b）

- Bridge 新增 5 条受控 `/v1/*` 路由，沿用 token、用户 ID、超时、1MB/4MB 限制和脱敏错误。
- 新增迁移 `0018_music_discovery.sql`：
  - `music_charts`：保存榜单公开摘要与服务端 `meta_json`。
  - `music_discovery_cache`：保存每日快照、租约和失败退避状态。
- 新增登录保护的 Worker API：
  - `GET /api/music/charts?platform=...`
  - `GET /api/music/charts/:chartId`
  - `GET /api/music/recommend-tags?platform=...`
  - `GET /api/music/recommend-sheets?platform=...&tagId=...&tagTitle=...&page=1`
  - `GET /api/music/hot-search?platform=...`
- 榜单详情曲目复用 `music_tracks` 与 `MusicTrackDTO`；推荐歌单复用 `music_entities`（`sheet -> playlist`）；公开 DTO 不包含 `meta`、`scriptId`、`platformId`、URL、headers 或 token。

### 1.3 每日快照缓存（用户补充需求）

- `charts`、`recommend-tags`、`hot-search` 使用 D1 每日快照，按 Asia/Shanghai 次日 00:00 过期。
- 当天后续访问直接读取 D1，不请求上游 Resolver。
- 跨日后的第一次访问通过 15 秒 D1 条件租约单飞：只有抢占成功的请求回源；并发请求有旧快照则立即返回旧快照，无旧快照最多等待约 1.5 秒，仍无则返回可重试的 503 `music_discovery_refreshing`。
- 回源失败保留旧快照并设置约 5 分钟短退避，不覆盖已有成功快照。
- 榜单详情与按标签推荐歌单使用 30 分钟 Cache API 短缓存，缓存键带 schema version，支持 `refresh=1` 强制刷新。
- 音乐页进入时后台预取当前默认平台（默认 QQ 音乐）的榜单、标签、热搜三类快照，不阻塞首页首屏；切换平台时按需触发该平台快照。

### 1.4 前端发现与热搜（0.15.7c）

- 左侧新增「发现」Tab（首页 / 发现 / 歌单 / 喜欢 / 收藏 / 最近）。
- 发现页支持 6 平台切换、榜单/推荐歌单二级 Tab、榜单分组卡片、榜单详情与播放全部、推荐标签筛选、推荐歌单分页/进入详情后返回状态恢复。
- 搜索框下增加当前平台热搜词，点击词条直接复用现有搜索流程。
- 首页仅增加轻量发现入口，不请求榜单详情或全部平台推荐。
- 旧快照兼容，新增 `discoverSection/discoverPlatform/chartId/discoverTagId/discoverTagTitle` 恢复字段。
- 不修改 AudioSession/AudioDock、歌词、音频信息、喜欢/收藏夹、共享歌单和电台逻辑。

## 2. 本地验证

| 检查 | 结果 |
|---|---|
| `npm test -- --maxWorkers=3` | 142 个测试文件 / 2093 项测试通过 |
| `npm run typecheck` | 通过 |
| `npm run build:pages:beta` | 通过，生成 `dist/pages/`（_worker.js 727.3kb） |
| `python3 scripts/check-music-browser.py` | 28 组 PASS（含发现预取、平台切换、榜单播放、推荐分页/详情恢复、热搜、移动端） |
| `node --check`（music.js、Resolver、Bridge） | 通过 |
| `python3 -m py_compile scripts/check-music-browser.py` | 通过 |
| `git diff --check` | 通过 |

## 3. 真实 6 源 Resolver 抽样

在 B 站 ECS 用真实插件调用 0.15.7 Resolver：

- 平台代码统一为 `kg/kw/mg/wy/qishui/tx`；
- 榜单列表：酷狗 55、酷我 36、咪咕 14、网易云 67、汽水 5、QQ 33 个榜单；
- 推荐标签：酷狗 87、酷我 91、咪咕 83、网易云 79、汽水 13、QQ 70 个标签；
- 热搜：酷狗 30、酷我 20、咪咕 20、网易云 10、汽水 20、QQ 30 个词（QQ 在其他抽样中曾出现上游 500，单源失败可隔离）；
- 榜单详情抽样：酷狗 30 首、酷我 100 首、咪咕 100 首，均成功；
- 按标签推荐歌单抽样：酷狗 30、酷我 30、咪咕 6，均成功；
- 猫耳 FM 无榜单/热搜能力，返回 `not_supported`，不影响 6 个主平台。

## 4. B 站部署状态

### 4.1 D1

- 已应用 B 站迁移 `0018_music_discovery.sql`。
- 迁移前 Time Travel 恢复点：`000000ce-0000007a-0000514d-c31066a1687e1949ee12e0c0c7cd6ab5`。
- `music_charts`、`music_discovery_cache` 初始为空，应用后首次访问由页面预取创建快照。

### 4.2 ECS Resolver

- 备份：`/var/backups/mytv-lx-resolver/services-lx-resolver-pre-0.15.7-20261226-170715.tar.gz`。
- 运行状态：`active`。
- 文件 SHA-256：
  - `server.mjs`: `dd3be49c3474d07579224b355c894e1d10ee5cd2af2298cfff8364d242d55f07`
  - `musicfree-host.mjs`: `226619f6ab4760a8c1c011f258a547fa2aa4b07e7fdfb7ffe3fc3ab8d28dc0df`

### 4.3 Bridge Worker

- 当前版本：`0dfbc6a6-b9fa-457f-b833-442b4d483061`（100%）。
- 上一版本回滚点：`743e6774-f1bc-4f0f-99d5-b1f19197d0f8`。

### 4.4 Pages

- 当前生产部署：`624fea59-202a-488d-b5d9-59a4011012a2`（手动直传，Worker 路由完整）。
- 上一可回滚部署：`0783d93c-c383-4777-bf0a-ba73b44c03f8`。
- 公网正式域名已确认：
  - `https://mytv-beta.pages.dev/api/auth/setup-status` → 200 JSON
  - `/api/me` → 401 JSON
  - `/api/music/charts?platform=tx` / `recommend-tags` / `hot-search` → 401 JSON
  - `sw.js` → PWA `0.15.7` / `r31`
- 已关闭 B 站 Git 自动生产/预览部署（`production_deployments_enabled=false`、`preview_deployment_setting="none"`）。原因是 Git 自动构建日志虽显示生成了 `_worker.js`，上传阶段却遗漏函数文件，曾产生缺少 Worker 的静态部署；后续 B 发布先手动直传并验证 `/api/*` 返回 JSON。

## 5. 未验证项

1. 未用真实登录态打开 B 站发现页完成端到端人工验收；公网只验证了部署、静态资源和未登录 API 路由，真实登录后快照写入/播放需要用户在 B 站验收。
2. 每日快照的真实跨日行为由本地 fake timer/D1 单测覆盖，尚未等到真实 Asia/Shanghai 次日 00:00 做线上跨日观察。
3. 榜单详情和推荐歌单中的真实曲目尚未在 B 站逐条做播放、换源、歌词和移动端人工验收。
4. `main`、A 站、A D1 均未触碰。
