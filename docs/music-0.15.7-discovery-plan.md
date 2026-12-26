# MyTV 0.15.7 音乐平台发现能力接入计划

日期：2026-12-26（Asia/Shanghai）
基线：`dev` `d7b4d5d`（0.15.6.2，已推送；B 站当前生产已恢复 Worker 路由，A/main 不动）
目标：接入 6 个主流 MusicFree 插件的平台榜单、榜单歌曲详情、推荐歌单标签、按标签推荐歌单和热搜词能力，并复用现有曲目、歌单、采集/收藏、队列和播放链路。

## 1. 已确认的能力与实测结果

在 B 站 ECS 上对当前启用的 6 个主流 MusicFree 插件做了只读能力抽样：

| 插件 | 平台 | 榜单列表 | 榜单详情 | 推荐歌单标签 | 按标签取歌单 | 热搜词 |
|---|---|---|---:|---:|---:|---:|
| `mf-qq` | `tx` | 5 组 / 33 个榜单 | `musicList` 100 首 | 5 组 + 6 pinned | 30 条，可翻页 | 本次上游 500，需单源降级 |
| `mf-kuwo` | `kw` | 5 组 / 36 个榜单 | `musicList` 100 首 | 7 组 + 6 pinned | 22 条 | 20 条 |
| `mf-netease` | `wy` | 2 组 / 67 个榜单 | `musicList` 100 首 | 5 组 + 9 pinned | 30 条，可翻页 | 10 条 |
| `mf-kugou` | `kg` | 3 组 / 56 个榜单 | `musicList` 30 首 | 6 组 + 5 pinned | 30 条，可翻页 | 30 条 |
| `mf-migu` | `mg` | 1 组 / 14 个榜单 | `musicList` 100 首 | 6 组 + 8 pinned | 30 条，可翻页 | 20 条 |
| `mf-qishui` | `qishui` | 1 组 / 5 个榜单 | `musicList` 50 首 | `data=[]`，13 pinned | 以 pinned 作为标签 | 20 条 |

抽样结论：

- 6 个源都导出了 `getTopLists`、`getTopListDetail`、`getRecommendSheetTags`、`getRecommendSheetsByTag`、`getHotSearch`。
- 当前 `MUSICFREE_ACTIONS` 白名单没有放行这些动作；`host.call()` 虽然能调用导出函数，但解析器的能力判断依赖白名单，所以线上无法使用。
- 榜单详情中的曲目字段基本包含 `id/title/artist/album/duration/artwork/qualities`，可以直接通过现有 `normalizeSearchItem` 写入 `music_tracks`，再复用现有播放、歌词、音频信息、喜欢和收藏链路。
- 不同源的返回结构存在差异，必须有统一归一化层，不能直接把插件结果透传给 Worker 或浏览器：
  - 榜单列表是 `[{ title, data: [...] }]` 的分组结构；
  - 榜单详情可能是 `{ musicList, isEnd, topListItem }` 或带封面/标题的对象；
  - 标签统一是 `{ pinned, data: [{ title, data: [...] }] }` 风格，但汽水音乐使用 `pinned` 为主、`data` 为空；
  - 推荐歌单是 `{ data: [...], isEnd }`，继续使用现有 playlist 实体归一化；
  - 热搜词是字符串数组，少数源可能返回对象，需统一成字符串并去重。
- `getDailyRecommendations` 和 `getPersonalRadar` 依赖平台登录态/账号 cookie，本阶段不纳入匿名公开能力，避免把匿名结果伪装成个性化推荐。

## 2. 统一设计原则

1. **不新建第二套音乐数据模型**：榜单歌曲仍写入 `music_tracks`；推荐歌单仍复用 `music_entities`（`entity_type=playlist`）；播放继续走现有 `AudioSession` 和 `/api/play`。
2. **原始插件信息只留在服务端**：`meta_json`、插件 `scriptId`、上游 URL/headers 不进入公开 API。
3. **按平台隔离失败**：6 个源是独立非官方接口，单个平台失败只标记该平台失败，不能让发现页整体空白。
4. **缓存优先，按日刷新**：榜单列表、推荐标签、热搜词采用 D1 每日快照；当天后续访问直接命中快照，下一次本地日期切换后由当天第一次访问触发刷新。榜单详情和按标签推荐歌单使用较短 TTL 的 Cache API 缓存，避免把高基数详情无限写入 D1。
5. **能力边界诚实**：没有稳定数据源时显示空状态/单源错误，不伪造榜单、播放量或个性化推荐。
6. **安全沙箱不变**：继续使用 QuickJS、`allowHosts`、请求超时、响应字节上限和脱敏日志；Bridge 只增加显式路由。

## 3. 分层改造

### 3.1 MusicFree 主机

文件：`services/lx-resolver/musicfree-host.mjs`

- 将以下动作加入 `MUSICFREE_ACTIONS`：
  - `getTopLists`
  - `getTopListDetail`
  - `getRecommendSheetTags`
  - `getRecommendSheetsByTag`
  - `getHotSearch`
- 暂不加入 `getDailyRecommendations`、`getPersonalRadar`，留到账号授权和匿名可用性验证之后。
- 保持现有动作能力元数据过滤逻辑，确保 `/scripts` 和宿主能力查询能看到新增动作。
- 为 `getTopListDetail`、`getRecommendSheetTags`、`getRecommendSheetsByTag` 的参数做最小校验；参数对象只允许传递序列化安全的纯 JSON。

### 3.2 ECS 解析器

文件：`services/lx-resolver/server.mjs`

新增归一化函数和受控响应 DTO：

```text
TopListResult:
  { ok: true, platforms: [{ platform, groups: [{ title, charts: ChartMeta[] }] }], failures: [{ platform, code }] }

ChartMeta:
  { protocol, platform, scriptId, platformId, groupTitle, title, description, artwork, trackCount, meta }

TopListDetailResult:
  { ok: true, items: TrackItem[], hasMore: boolean, truncated: boolean }

RecommendTagResult:
  { ok: true, platforms: [{ platform, groups: [{ title, tags: [{ id, title, pinned }] }] }], failures }

RecommendSheetResult:
  { ok: true, items: EntityItem[], hasMore: boolean }

HotSearchResult:
  { ok: true, platforms: [{ platform, words: string[] }], failures }
```

新增 `createResolverService` 方法：

- `topLists(body)`：接收可选 `protocol/platform/scriptId`；MusicFree 按平台调用 `getTopLists()`；没有指定平台时可聚合 6 个源，合并分组并保留单源失败。
- `topListDetail(body)`：接收 `platform/scriptId/musicInfo`；调用 `getTopListDetail([musicInfo])`；使用现有 `normalizeSearchItem` 归一化 `musicList`，按榜单上限截断并返回 `hasMore/truncated`。
- `recommendTags(body)`：调用 `getRecommendSheetTags()`，合并 `pinned` 与分组标签；汽水音乐的 pinned 需要补成一个分组。
- `recommendSheets(body)`：接收 `platform/scriptId/tag/page`；调用 `getRecommendSheetsByTag([{ id, title }], page)`；用现有 `normalizeEntityItem(..., entityType: "sheet")` 输出歌单实体列表。
- `hotSearch(body)`：调用 `getHotSearch()`；统一字符串/对象结果、去重并限制长度。

`createRequestHandler` 增加：

```text
POST /top-lists
POST /top-list-detail
POST /recommend-tags
POST /recommend-sheets
POST /hot-search
```

响应上限：

- 榜单列表单平台最多 80 个榜单，防止异常上游返回无限分组；
- 榜单详情最多返回 100 首，原列表更长时设置 `truncated: true`；
- 推荐歌单单页最多 30 条，沿用 `isEnd` 计算 `hasMore`；
- 热搜词单平台最多 50 条，每条最多 80 字符。

### 3.3 Bridge Worker

文件：`deploy/lx-bridge/src/index.mjs`

在 `ROUTES` 增加：

```text
top-lists         -> POST /top-lists
top-list-detail   -> POST /top-list-detail
recommend-tags    -> POST /recommend-tags
recommend-sheets  -> POST /recommend-sheets
hot-search        -> POST /hot-search
```

继续使用现有 1 MB 请求上限、4 MB 响应上限、20 秒超时、用户 ID 校验、Bearer token 和 `no-store` 响应头，不新增公开入口。

### 3.4 Cloudflare Worker 与 D1

#### 新迁移

新增 `migrations/0018_music_discovery.sql`，只新增表，不修改已有表：

```text
music_charts
  id TEXT PRIMARY KEY                  -- mc_<sha256[:32]>
  protocol TEXT NOT NULL               -- musicfree
  platform TEXT NOT NULL
  platform_id TEXT NOT NULL
  script_id TEXT NOT NULL
  group_title TEXT NOT NULL
  chart_order INTEGER NOT NULL
  title TEXT NOT NULL
  description TEXT NOT NULL
  artwork TEXT NOT NULL
  track_count INTEGER NOT NULL
  meta_json TEXT NOT NULL              -- 仅服务端保存 getTopListDetail 所需原始榜单对象
  created_at BIGINT NOT NULL
  updated_at BIGINT NOT NULL
  UNIQUE (protocol, platform, platform_id)
```

同一迁移新增每日快照表：

```text
music_discovery_cache
  kind TEXT NOT NULL                   -- charts | recommend-tags | hot-search
  platform TEXT NOT NULL               -- tx/kw/wy/kg/mg/qishui
  cache_key TEXT NOT NULL              -- 包含 schema version 与固定维度
  payload_json TEXT NOT NULL DEFAULT ''
  fetched_at BIGINT NOT NULL
  expires_at BIGINT NOT NULL           -- 下一次 Asia/Shanghai 00:00 或失败短退避
  lease_until BIGINT NOT NULL DEFAULT 0
  last_status TEXT NOT NULL DEFAULT 'ready'
  last_error_code TEXT NOT NULL DEFAULT ''
  updated_at BIGINT NOT NULL
  PRIMARY KEY (kind, platform, cache_key)
```

推荐歌单不建新表，沿用 `music_entities` 的 `playlist` 实体；标签与热搜不落 D1。

#### `music-store.ts`

新增：

- 数据类型 `MusicChartDTO`、`MusicChartGroupDTO`、`MusicChartDetailResult`、`MusicRecommendTagGroupDTO`、`MusicRecommendSheetsResult`、`MusicHotSearchResult`。
- `listMusicCharts(env, platform, userId?)`：调用 Resolver `/top-lists`，upsert `music_charts`，返回公开分组 DTO；不返回 `meta_json`、`scriptId`。
- `getMusicChartDetail(env, chartId, userId?)`：读 `music_charts`，把 `meta_json` 作为 `musicInfo` 调 `/top-list-detail`，归一化曲目并 upsert `music_tracks`，返回榜单摘要 + `MusicTrackDTO[]`。
- `getMusicRecommendTags(env, platform, userId?)`、`getMusicRecommendSheets(env, platform, tag, page, userId?)`、`getMusicHotSearch(env, platform, userId?)`。
- 复用的边界：推荐歌单实体写入 `music_entities` 时沿用现有 `upsertMusicEntities`；详情继续走 `/api/music/entity/:id` 和 `getMusicSheetInfo`。
- 新增每日快照辅助函数：计算 Asia/Shanghai 次日 00:00 的 `expiresAt`；读取有效快照；通过 D1 条件更新抢占短租约；刷新成功后原子 upsert 快照；失败时保留旧快照并设置短退避，不覆盖已有成功数据。

#### `music.ts`

新增需要登录的公开 API：

```text
GET /api/music/charts?platform=tx&refresh=0
GET /api/music/charts/:chartId
GET /api/music/recommend-tags?platform=tx
GET /api/music/recommend-sheets?platform=tx&tagId=...&tagTitle=...&page=1
GET /api/music/hot-search?platform=tx
```

缓存分为两层，键中只放公开查询参数和 schema 版本，不放用户/会话信息：

| 数据 | TTL | 说明 |
|---|---:|---|
| 榜单列表 | D1 每日快照 | 当天首次访问触发一次；key 含 platform + schema |
| 推荐歌单标签 | D1 每日快照 | 当天首次访问触发一次；合并 pinned 与分组 |
| 热搜词 | D1 每日快照 | 当天首次访问触发一次；单源失败短退避 |
| 榜单详情 | Cache API 30 分钟 | chartId 参与缓存键；曲目 upsert D1 |
| 按标签推荐歌单 | Cache API 30 分钟 | platform/tagId/page 参与缓存键；实体 upsert D1 |

沿用歌词修复的经验：

- 缓存键带 schema version，解析/归一化修复可通过升级版本立即失效；
- 缓存读取校验 DTO 结构，损坏/缺字段缓存删除后重取；
- `refresh=1` 绕过读取并覆盖缓存，供显式刷新/重试使用；
- 单平台失败不写入成功缓存；聚合响应可带 `failures`，前端展示单源重试入口。

每日快照的并发策略：

1. 读取快照；`expires_at > now` 直接返回，不发任何上游请求。
2. 快照过期时用 D1 原子条件更新抢占 `lease_until = now + 15s`；只有成功抢占的请求回源 Resolver。
3. 未抢占到租约的请求：已有旧快照则立即返回旧快照并带 `stale: true`；没有旧快照则最多等待约 1.5 秒后重读，仍未完成返回可重试的刷新中状态。
4. 回源成功写入新快照，`expires_at` 设为 Asia/Shanghai 次日 00:00；失败时保留旧快照并把重试时间设为 5 分钟后，避免故障时每个请求都打爆上游。
5. 浏览器打开音乐页时只对当前默认平台触发榜单/标签/热搜三类快照；切换到其他平台时再按需触发，不在首屏同时请求 6 个平台，也不预取全部榜单详情和标签页。

## 4. 前端信息架构

文件：`public/assets/music.js`、`public/assets/music.css`

### 4.1 导航

左侧新增“发现”Tab（`discover`），位置在“首页”和“歌单”之间；搜索继续由顶部搜索框进入，不增加独立搜索 Tab。旧 snapshot 自动映射，新增快照字段：

```text
discoverSection: charts | recommends
discoverPlatform: tx | kw | wy | kg | mg | qishui
chartId
discoverTagId
```

### 4.2 发现页

- 平台切换：QQ 音乐、酷我、网易云、酷狗、咪咕、汽水音乐 6 个平台标签。
- 二级 Tab：
  - **榜单**：调用 `/api/music/charts?platform=...`；按 `groupTitle` 展示榜单卡片；点击榜单进入详情，调用 `/api/music/charts/:chartId`；支持“播放全部”和单曲点击，直接写入现有 `AudioSession` 队列。
  - **推荐歌单**：调用 `/api/music/recommend-tags?platform=...`；显示 pinned 标签和分组标签；选中标签调用 `/api/music/recommend-sheets?...&page=1`；歌单卡片复用现有 playlist 实体详情入口，继续通过 `getMusicSheetInfo` 加载曲目；支持“加载更多”。
- 单平台失败显示该平台错误与重试，不阻断其他平台；空结果展示明确空状态。

### 4.3 搜索页热搜

- 搜索框下增加热搜词条区域，按当前平台请求 `/api/music/hot-search?platform=...`。
- 进入音乐页时对当前平台触发一次榜单/标签/热搜快照加载；当天后续进入优先读 D1 快照，不重复请求上游。
- 点击热词填入搜索框并直接执行现有搜索流程，不新建搜索状态机。
- 热搜请求失败不影响手动搜索；QQ 热搜 500 作为单源失败处理，不缓存为永久空结果。

### 4.4 首页

一期不在首页请求 6 个外部源，避免首屏变慢；首页增加一个轻量“发现平台榜单/推荐歌单”入口卡片，点击进入发现页。等缓存命中率和上游稳定性验证后，再考虑首页展示单平台精选。

### 4.5 不改动的部分

- `AudioSession`、`AudioDock`、长播、歌词、音频信息、喜欢/收藏夹、共享歌单不重写。
- 榜单曲目和推荐歌单曲目继续使用现有 `MusicTrackDTO`、`MusicEntityDTO` 和播放接口。
- 不把平台热词/榜单数据写入 `music_playlists` 运营精选，两者保持语义分离。

## 5. 测试与验收

### 单元测试

- `tests/unit/music-resolver.test.ts`：新增 5 个动作白名单、6 种真实结构 fixture、榜单 `musicList`、pinned/group 标签、汽水 pinned-only、字符串/对象热搜、单源失败隔离、参数上限与脱敏。
- `tests/unit/lx-bridge.test.ts`：新增 5 条 `/v1/*` 路由，保留未授权/超限/上游错误映射。
- `tests/unit/music-routes.test.ts`：charts 列表、chart 详情、标签、推荐歌单、热搜的鉴权、参数校验、每日快照 TTL/跨日刷新、并发租约单飞、失败短退避、`refresh=1`、D1 写入与 DTO 不含私有字段。
- `tests/unit/music-view.test.ts`：发现 Tab、平台切换、榜单详情、标签筛选、加载更多、热搜点击、空/错/重试、snapshot/Back/移动端。
- 迁移测试：`0018_music_discovery.sql` 幂等、唯一键、字段约束。

### 浏览器回归

更新 `scripts/check-music-browser.py`，覆盖：

- 发现页首次加载与平台切换；
- 榜单详情播放全部/单曲播放，队列和 AudioDock 状态一致；
- 推荐歌单标签筛选、加载更多、进入歌单详情再返回；
- 热搜词点击进入搜索结果；
- 单平台失败/空结果不造成空白页；
- 390px 移动端无横向溢出，旧快照恢复。

### 真实源抽样（部署前）

在 B 站 ECS 对 6 个插件分别验证：

- `getTopLists` 分组数/榜单数；
- 每个平台首个榜单的 `getTopListDetail` 曲目数和字段；
- `getRecommendSheetTags` pinned + 分组；
- 首个标签的 `getRecommendSheetsByTag` 数量和 `isEnd`；
- `getHotSearch` 返回条数；
- 任一层失败不输出直链、headers、token 或 `meta_json`。

## 6. 串行任务拆分

继续沿用“一个子智能体完成一项 → 主控核对 diff 与测试 → 再派下一项”的串行模式。每个子任务使用独立上下文，不继承主会话。

### 0.15.7a：Resolver 能力开放与归一化

允许修改：`services/lx-resolver/musicfree-host.mjs`、`services/lx-resolver/server.mjs`、`tests/unit/music-resolver.test.ts`。
禁止：Worker/前端/Bridge/D1/版本号/部署。

验收：5 个动作白名单生效；5 个 Resolver 方法与 DTO 可用；6 源结构 fixture 与单源失败测试通过；现有 `/search`、`/entity`、`/resolve`、`/lyric` 不回归。

### 0.15.7b：Bridge、D1 与 Worker API

允许修改：`deploy/lx-bridge/src/index.mjs`、`migrations/0018_music_discovery.sql`、`src/worker/lib/music-store.ts`、`src/worker/routes/music.ts`、相关单测与 Bridge 测试。
禁止：前端/Resolver/版本号/部署。

验收：5 条 Bridge 路由映射；`music_charts` 与 `music_discovery_cache` 迁移；5 组 Worker API 鉴权、参数、每日快照、并发单飞、失败降级和隐私约束；推荐歌单复用 `music_entities`；榜单详情可产生可播放曲目 DTO。

### 0.15.7c：音乐页发现与热搜 UI

允许修改：`public/assets/music.js`、`public/assets/music.css`、`tests/unit/music-view.test.ts`、`scripts/check-music-browser.py`。
禁止：Resolver/Worker/音频会话/播放器/版本号/部署。

验收：发现 Tab、平台标签、榜单详情、推荐歌单标签/加载更多、搜索热搜词、快照兼容、空/错/移动端全部通过；不新增 `<audio>`，不泄露上游信息。

### 0.15.7d：主控集成与验证

- 版本升级、PWA cache revision、Bridge/ECS/Pages 构建检查；
- 全量单测、typecheck、`npm run build:pages:beta`、浏览器回归、真实源抽样记录；
- 新增 `docs/music-0.15.7-validation.md`；
- B 站发布时遵守“先等待 Git 自动部署完成，再做 API content-type 检查；不并发手动直传”的流程，A/main 不动。

## 7. 暂不纳入本阶段

- 每日推荐歌曲（`getDailyRecommendations`）：先确认匿名可用性和是否真的个性化，再决定是否提供“通用每日推荐”。
- 私人雷达/账号个性化（`getPersonalRadar`）：需要平台登录态、cookie 托管、账号授权和隔离方案，本阶段不做。
- 推荐歌手/推荐专辑：6 个插件没有统一接口，继续使用现有搜索 + 详情/作品。
- 假播放量、假榜单或把内部规则榜包装成平台榜：禁止。
- 新播放器/新音频架构：不涉及。
