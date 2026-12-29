# MyTV 0.15.4 音乐多类型搜索与详情验收记录

日期：2026-12-26（Asia/Shanghai）
基线：`dev` `e530b7e`（0.15.3 本地提交；A/main 未动）。
状态：本地完成，待提交；未推送、未部署、未执行远端 D1 迁移。

## 1. 本轮交付

### 0.15.4a Resolver 实体搜索与详情

- `services/lx-resolver/musicfree-host.mjs`
  - 动作白名单增加 `getAlbumInfo`、`getArtistWorks`、`getMusicSheetInfo`、`getPlaylistInfo`。
  - 读取并暴露插件 `supportedSearchType`、`supportedQualities`、`defaultSearchType`；能力字段不包含脚本 config。
- `services/lx-resolver/server.mjs`
  - `/search` 支持 `music|album|artist|sheet|playlist`（`playlist` 在解析层映射为 `sheet`）。
  - 新增 `POST /entity`：专辑、歌手、歌单详情按插件能力调用对应动作，返回实体信息、规范化曲目和 `hasMore`；无能力返回 `not_supported`/`no_source`。
  - 保留 `/scripts`、`/resolve`、`/lyric` 与既有音乐搜索兼容。
- 更新 `services/lx-resolver/README.md` 与 `tests/unit/music-resolver.test.ts`。

### 0.15.4b Worker 实体曲库与 API

- 新增 `migrations/0016_music_entities.sql`
  - 仅新增 `music_entities` 表与索引；不修改 0015 的曲目/歌单表。
  - 唯一键 `(entity_type, protocol, platform, platform_id)`；公开 id 为稳定 `me_<sha256[:32]>`。
  - `meta_json`、`script_id` 仅服务端保存，不进入浏览器 DTO。
- `src/worker/lib/music-store.ts`
  - 新增 `searchMusicEntities()`、`getMusicEntityDetail()`、稳定实体 id 与校验。
  - 实体搜索调用 `/search`（`playlist→sheet`），归一实体并 upsert `music_entities`；详情调用 `/entity`，曲目规范化并 upsert `music_tracks`，继续走既有 `/api/play` 播放链路。
  - `not_supported`/`no_source`、503/504/502 分别映射为明确 HTTP 错误；公开 DTO 不泄露 `meta`、`scriptId` 或上游 URL。
- `src/worker/routes/music.ts`
  - `GET /api/music/search?type=music|album|artist|playlist`；Cache API 10 分钟，key 明确包含 `type`。
  - 新增 `GET /api/music/entity/:id?page=1`，校验登录、实体 id 与分页范围。
- 更新 `tests/unit/music-routes.test.ts`，测试库初始化执行 `0016` 迁移。

### 0.15.4c 音乐页多类型搜索、详情与排序

- `public/assets/music.js` / `public/assets/music.css`
  - 搜索类型切换：歌曲、歌手、专辑、歌单；请求带 `type`，切换类型保留关键词并忽略迟到响应。
  - 实体卡片展示封面、类型、标题、创建者、摘要、曲目数、平台；点击进入实体详情。
  - 详情加载 `GET /api/music/entity/:id`，展示摘要、曲目、播放全部、单曲播放、收藏/收藏夹与正在播放高亮；支持分页追加去重和 404 不支持/不存在专用空态。
  - 歌曲按相关度、时长、音质排序；实体按名称、曲目数排序；保留平台筛选；状态写入现有搜索快照，旧快照默认 `music`/`relevance`、无详情。
  - 未新增 `<audio>`、`innerHTML`、`localStorage`、`sessionStorage` 或 cookie；不渲染 `scriptId`/`meta`/上游私密地址。
- 更新 `tests/unit/music-view.test.ts` 与 `scripts/check-music-browser.py`。

### 0.15.4d 主控集成

- `deploy/lx-bridge/src/index.mjs` 增加 `/v1/entity` → ECS `/entity`，沿用 POST、用户校验、鉴权注入、请求/响应上限和超时策略；同步更新 Bridge/部署文档与 `tests/unit/lx-bridge.test.ts`。
- 版本升至 `0.15.4`；PWA `PWA_VERSION=0.15.4`、`SHELL_CACHE` 修订 `r26`；更新 PWA/HPP 断言。
- 未新增静态模块，不修改 `SHELL_ASSETS` 文件清单。

## 2. 验证结果

| 检查 | 结果 |
|---|---|
| 0.15.4a/b 组合测试（音乐路由、播放、解析） | 3 文件 / 55 项通过 |
| 0.15.4c 组合测试（前端、歌词、收藏夹、电台集成） | 4 文件 / 73 项通过 |
| 集成相关测试（Bridge、PWA、HPP） | 3 文件 / 26 项通过 |
| `npm run typecheck` | 通过 |
| `npm test -- --maxWorkers=3` | 142 个测试文件 / 1979 项测试通过 |
| `npm run build:pages:beta` | 通过 |
| `python3 scripts/check-music-browser.py` | 13 组 PASS（多类型搜索、详情、排序筛选、歌词、收藏夹、播放、快照、移动端） |
| `node --check`（Bridge、Resolver、music.js、sw.js） | 通过 |
| `git diff --check` | 通过 |

## 3. 未验证项与保留决策

- 未对真实线上 MusicFree/LX 插件做实体搜索与详情联调；不同插件对 `supportedSearchType`、详情动作和返回形状的支持存在差异，缺失能力会按 404 `music_entity_not_supported` 降级。
- 未执行 B/A 的远端 D1 迁移，也未部署 Bridge Worker、ECS 解析服务或 Pages；上线时需按顺序执行 `0016` 迁移并同时更新 ECS 与 Bridge。
- LX 协议当前未实现实体详情，按解析层现状返回 `not_supported`；歌曲搜索、播放、歌词路径不受影响。
- 排序在当前客户端已加载结果内稳定执行；跨页追加后按当前排序规则重新排序，后续如需服务端全局排序再扩展协议。
