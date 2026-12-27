# MyTV 项目总览与技术手册（2026-12-26 快照）

> 本文描述 **2026-12-26 Asia/Shanghai** 的实际代码、部署与数据库快照。历史交接、版本说明和线上状态都应以本快照所列证据重新核验，不能直接把旧数字当成当前事实。
>
> 本文不包含管理员密码、API token、Cookie、上游直链、D1 用户数据或 ECS 环境文件内容。

## 1. 一句话结论

MyTV 是一个运行在 Cloudflare Pages + D1 上的私人直播、点播、电台和音乐 Web/PWA 应用。0.14 系列完成了统一音频会话与电台模块，0.15 系列在 B 站完成音乐插件解析、播放器、收藏/歌单、元信息、歌词、长播与六平台发现能力。A 站稳定在 `0.14.4.1`，B 站为 `0.15.7`；`0.15.7.1` 冷启动修复已合入 `dev` 并部署 B；仓库重组与 HGhub 快照也已合入 `dev`。当前线上 B 为 `0.15.7.1`，A 仍为 `0.14.4.1`。

## 2. 当前工作树与发布状态

| 项 | 当前事实 |
|---|---|
| 主开发工作树 | `/Users/bigcat/Documents/DeepSeekDSH/tv-source-task` |
| 当前分支 / HEAD | `dev`（已合入 `reorg/monorepo`、HGhub 修复和 `0.15.7.1`；最新提交以 `git log` 为准） |
| 本地版本号 | `dev` 为 `0.15.7.1` / PWA `r32`；`fix/music-0.15.7.1` 已合并 |
| 未提交改动 | 无（以最终 `git status` 为准） |
| `main` 工作树 | `/Users/bigcat/Documents/DeepSeekDSH/mytv-main-live`，`main` / `c280874` |
| HGhub 服务源码 | `/Users/bigcat/Documents/DeepSeekDSH/mytv-hghub-service`，独立 Git 仓库，`dev` / `7b3454a` |
| 历史归档 | `/Users/bigcat/Documents/DeepSeekDSH/MyTV-Archive` |
| 远端 | `git@github-dayedaqing:Lingbat/mytv.git` |

### 2.1 线上版本（本轮只读核验）

| 站点 | URL | 当前 PWA | Pages 部署 | 说明 |
|---|---|---|---|---|
| A 正式站 | `https://mytv-live.pages.dev` | `0.14.4.1` / `r20` | `7fe49492-bd36-446b-bed7-1f36c72a47e6`，源 `c280874` | 无音乐 0.15 模块、无 HGhub B 私有绑定；对应 main |
| B 测试/验收站 | `https://mytv-beta.pages.dev` | `0.15.7.1` / `r32` | `1e8f8c24-414d-4fec-964a-ea8269d15dda`，源 `aaac6e9` | 手动部署；自动生产/预览部署保持关闭 |

> B 的 Pages 项目当前显示 Git Provider，但历史上曾出现 Git 构建遗漏 `_worker.js`、自动部署不可靠和一次手动部署误读根 A 配置导致短暂错绑的事故。当前 `deployments_enabled=false`、`production_deployments_enabled=false`、`preview_deployment_setting=none`；`destination_dir` 已修正为 `dist/pages`，`npm run build:pages:beta` 已在模拟 Cloudflare 环境中验证生成 `_worker.js`。目前仍采用经核验的手动部署流程，详见 `docs/deploy-beta-runbook.md`。**不要假设 push 等于 B 已更新**；不要从仓库根直接执行 B 的 `wrangler pages deploy`。

### 2.2 配置与资源隔离

- A：`wrangler.jsonc`，Pages `mytv-live`，D1 `mytv-cloudflare-live`（`bd7f9d8e-66be-46a6-a382-664451b86682`）。
- B：`wrangler.beta.jsonc`，Pages `mytv-beta`，D1 `mytv-cloudflare-beta`（`4b6473f2-7b24-43cd-8604-6ebf3e114d13`），服务绑定：
  - `HGHUB_BRIDGE -> mytv-hghub-bridge-beta`
  - `LX_RESOLVER -> mytv-lx-bridge-beta`
- 两站账号、D1、同步数据与源配置相互独立。代码合并不会同步数据。
- 第三方音乐插件脚本、真实 token、ECS 环境文件不进入仓库。

## 3. 产品范围与主要入口

| 页面/能力 | 入口 | 当前实现 |
|---|---|---|
| 直播 | `/live` | 内嵌与动态 M3U 源、线路去重/健康度/自动换源、频道目录、后台分析 |
| 点播 | `/vod` | 内置 MacCMS 源、动态普通源、聚合搜索、资源详情/聚合来源、HPP 插件、隐私专区、TMDB 信息 |
| 电台 | `/radio` | 左侧两级目录树、统一 AudioDock、收藏/最近/队列、健康检查“测”、后台导入/编辑/删除、A/B 便携同步 |
| 音乐 | `/music` | 搜索、歌曲/歌手/专辑/歌单实体、发现（榜单/推荐歌单/热搜）、喜欢/收藏、共享歌单、歌词、队列、长播 |
| 管理后台 | `/admin` | 用户、直播/点播/电台来源、HPP/HGhub 插件、线路健康、A/B 同步、AI/TMDB、审计 |
| 遥控 | `/remote` | 设备配对与短期指令；优先级低，电视端配合方案暂缓 |
| 登录与初始化 | `/login`、`/setup` | 管理员与普通账号；登录页不提供数据库或密钥信息 |
| PWA | 全站 | 应用壳缓存、版本更新提示；不缓存业务音频直链 |

## 4. 总体架构

```text
Browser / PWA (plain JS + hls.js)
  ├─ Live / VOD video player ─┐
  ├─ Radio / Music views      ├─ AudioSession（单一 <audio> + 队列 + 租约 + 重连）
  └─ global AudioDock         ┘         │
                                        ├─ /api/play / renew / stop / started
                                        ├─ /api/music/* / api/radio/*
                                        └─ /p/<token>（同源媒体代理）
Cloudflare Pages + Pages Worker (_worker.js, TypeScript src/worker)
  ├─ D1: auth, sync, sources, leases, radio, music, discovery cache
  ├─ Cache API: short-lived search/entity/lyric/detail caches
  ├─ HGHUB_BRIDGE (Service Binding) ── mytv-hghub-bridge-beta ── private Tunnel ── ECS :17896/:17897
  └─ LX_RESOLVER (Service Binding) ─── mytv-lx-bridge-beta ──── private Tunnel ── ECS :17895
ECS (aliyun-ecs)
  ├─ mytv-hghub.service        127.0.0.1:17896  (Go, B 托管插件)
  ├─ mytv-hghub-live.service   127.0.0.1:17897  (Go, live 独立实例)
  ├─ mytv-lx-resolver.service  127.0.0.1:17895  (Node + QuickJS, LX/MusicFree)
  └─ mytv-beta-tunnel.service  Cloudflare private tunnel
External
  ├─ Radio Browser / qtfm / hacks.tools / fanmingming-live
  ├─ MusicFree/LX plugins: QQ/酷我/网易云/酷狗/咪咕/汽水
  └─ TMDB / OpenAI-compatible AI provider / public EPG
```

### 4.1 分层职责

- **前端**：原生 JavaScript + CSS，静态资源在 `public/assets/`；HLS.js 位于 `public/vendor/`。无前端框架运行时。
- **Pages Worker**：认证、CSRF、同步、来源注册、搜索聚合、播放授权、媒体代理、封装第三方服务响应。
- **D1**：关系型业务数据与每日发现快照；迁移在 `migrations/0001`–`0018`。
- **Cache API**：短期搜索结果、实体详情、歌词和发现详情的短缓存，不能缓存受保护播放 token/直链。
- **ECS Bridge/Resolver**：隔离第三方插件执行、管理域白名单、固定版本/哈希、网络访问和返回归一化协议。
- **播放安全边界**：浏览器只见短期加密播放 token；上游 URL、headers、脚本 ID、`meta_json` 不进入公开 DTO 或日志。

## 5. 核心模块

### 5.1 认证、同步与账号数据

- 账号、会话、CSRF、登录限流与审计在 `0001_init.sql` 及认证路由中。
- 通用同步表 `account_items` 用 `kind + item_id + rev + payload/tombstone` 同步个人数据；单条载荷受 8 KiB 约束。
- 现已使用的 `kind` 包括：`liveFav`、`liveHistory`、`liveLine`、`livePrefs`、`vodFav`、`vodHistory`、`vodLine`、`vodSearch`、`vodRate`、`vodSkip`、`radioFav`、`radioRecent`、`radioQueue`、`musicFav`、`musicRecent`、`musicQueue`、`musicEntityLike`、`musicCollection`、`musicCollectionItem`。
- 删除采用保留 tombstone 的方式，避免离线设备复活旧记录。
- 管理员凭据保存在 Cloudflare secrets/本地 `.dev.vars`；加密集成凭据使用 `CONFIG_SECRET` AES-GCM，不能提交仓库。

### 5.2 直播

- 内置约 431 条频道（`src/data/default-source.m3u` → `src/data/default-source.ts`），管理员可导入动态 M3U/TXT/URL/上传源。
- 线路身份、去重、健康度、失败轮换、跳过重复线路与增量分析见 `docs/live-source-governance.md`。
- 普通播放页不显示“原始/独立/去重”等技术统计；技术分析只在管理端。
- 刷新目录时按 `channelKey` 和 `lineKey` 保持可继续播放；健康分屏与主画面同步重映射。
- 直播与音频互斥：视频开播前暂停音频并释放音频租约；音频开播前清理视频实例。

### 5.3 点播、HPP 与 HGhub

- 普通点播：内置 MacCMS 提供者（iq/ik/md/bd/hn/lz）与动态普通源注册表（`vod_sources`）；聚合搜索、详情、选集、播放和自动换源沿用统一播放器。
- 动态源默认停用；只有经管理员审查并启用的普通源可参与。当前 B/A 的 `vod_sources.enabled=0` 快照不代表 6 个内置 MacCMS 提供者被禁用，内置提供者由代码配置并在运行时过滤。
- HPP：`hpp_plugins`、`hpp_rate_limits`，后端静态审查、隔离 QuickJS 执行、主机白名单与限流；不是任意 JAR/Python 执行平台。
- HGhub：独立 Go 服务 + 版本化注册表 + 审核/回滚；B 当前启用 10 个托管插件（数据库共 12 个）。
- **TVBox/影视仓 Spider**：尚未接入正式产品。最小 PoC 证明 `drpy2` 在 Node/QuickJS 可行，`csp_*` 在 ARM64 Android ART 可运行；生产网关、ARM 隔离运行器、Worker 适配层和管理审核均未实现。详见归档 `MyTV-Archive/06-TVBox-Spider-PoC-2026-12-26/`。

### 5.4 电台

- 独立数据表：`radio_sources/radio_versions/radio_stations/radio_streams/radio_health`；版本快照由触发器禁止原地更新。
- 当前 B/A 生效：38 个来源（3 个内置 + 35 个导入 M3U）、264 台、264 条生效线路。
- 内置 21 台经过真实 30 秒持续 PCM 解码抽样；音乐电台另抽样 39 个候选，15 个通过后内置。
- 上游参考与致谢：RadioDroid/radio-browser、jiexiang-radio 预设、hacks.tools FM、fanmingming/live 台标；只复用公开元数据和流地址。
- 左侧目录为唯一主筛选：推荐 / 内容分类（含音乐风格二级）/ 地区（国内省市与海外）/ 收藏 / 最近；分类网格不再占据主区。
- 按需“测”按钮会跟随最多 3 次重定向、做 URL/DoH 安全校验、6 秒总超时、读首个非空分片；30 秒缓存，不公开展示上游地址。
- 管理端支持来源预览、导入、刷新、启停、编辑、删除（保护内置源）和 A/B 便携配置导出/导入。

### 5.5 音乐

#### 5.5.1 Resolver 与协议

- ECS `services/lx-resolver/` 是独立 Node 服务，使用 QuickJS 宿主运行固定版本插件；支持 LX 与 MusicFree 协议。
- 路由：`/search`、`/resolve`、`/lyric`、`/entity`、`/audio-info`、`/top-lists`、`/top-list-detail`、`/recommend-tags`、`/recommend-sheets`、`/hot-search`。
- 六个平台代码统一为：`tx`（QQ）、`kw`（酷我）、`wy`（网易云）、`kg`（酷狗）、`mg`（咪咕）、`qishui`（汽水）；另有 `maoerfm` 历史曲目。
- 第三方插件不进入仓库；ECS registry 记录文件哈希与 `allowHosts`，服务端按超时、响应大小、脱敏错误隔离。

#### 5.5.2 播放与统一 AudioSession

- 全局只有一个 `<audio>`，`AudioSession` 管队列、索引、播放/暂停、上下首、repeat/shuffle、长播标志、播放租约续期、有限重试、HLS、Media Session、错误分类。
- `AudioDock` 为电台/音乐共享控制器：合并播放/暂停、收藏/喜欢、紧凑音量、上一首/下一首、队列面板、播放模式、歌词按钮、长播开关、折叠小窗与 Document Picture-in-Picture。
- 音乐模式支持顺序、列表循环、单曲循环、随机；长播为 6 次有上限退避（1/2/4/8/15/30 秒），普通模式 2 次；续租按 TTL 并受 60 秒上限保护。
- 断网/恢复可见/页面恢复时只在错误或重连状态重试；用户主动暂停不自动恢复。
- 电台与音乐跨页面路由切换不断播；切换账号、退出登录、401、PIN 锁定会停止并释放租约。
- 长播已实现租约续期、Wake Lock、生命周期恢复和单测/浏览器回归；**尚未完成真实 65–75 分钟、锁屏、弱网和渐进流/HLS 全链路人工验收**。

#### 5.5.3 歌词、元信息与“格式不支持”

- 前端 `music-lyrics.js` 解析 LRC 多时间戳并沿播放时间滚动、对齐翻译。
- Resolver 已支持 LRC、KRC（XOR+压缩）、QRC（XML/Base64/gzip）、UTF-8/UTF-16/GB18030 及 Latin-1 乱码防线；不可恢复二进制不再直接显示。
- 播放格式按 MIME、文件头和清单实际探测，不只看插件返回值；Worker 会把 MIME 写入加密播放资源。
- 对真正不支持的编码返回 `unsupported_audio_codec`；网络/失效源归为可重试或 `source_unavailable`，不再一概提示“当前格式不支持”。
- 曲目音频元信息由 `/api/music/audio-info/:trackId` 深探测；实体元信息按插件实际可用字段展示，未知字段不伪造。

#### 5.5.4 喜欢、收藏、歌单与首页

- “收藏”已更名“喜欢”，“收藏夹”已更名“收藏”。
- 支持歌曲/歌手/专辑/歌单喜欢；收藏夹可包含实体成员。旧 `musicFav` 与旧收藏夹记录兼容。
- 音乐列表收藏图标为 ♥/♡ 样式；喜欢/收藏 Tab 内有横向二级 Tab。
- 搜索是全局搜索框入口，不再占独立左侧 Tab；旧 `search` 快照兼容。
- 首页已有新用户空态、搜索/随机入口、为你推荐、新歌速递、全站喜欢榜（只按真实 `account_items` 计数，不伪造播放量）、共享歌单、最近收听、我的喜欢。
- B 当前共享歌单：9 个，300 条歌单条目；曲库曲目 1019 首。

#### 5.5.5 平台发现与每日缓存

- 0.15.7 开放六平台榜单列表、榜单详情、推荐标签、按标签推荐歌单、热搜词；首页/发现页按需加载。
- `music_charts` 保存榜单；`music_discovery_cache` 保存 `charts`、`recommend-tags`、`hot-search` 的每日公开快照。
- 租约单飞、跨上海午夜过期、并发等待、失败保留旧快照并短退避，详情/推荐列表用 30 分钟 Cache API。
- 本地 `0.15.7.1` 将冷启动等待 `1500→6000ms`、lease `15000→25000ms`，前端 503 自动退避 1/2/4 秒并剥掉自动重试中的 `refresh=1`；该修复尚未上线 B。
- 当前 B 快照：榜单缓存 5 个平台（kg/kw/qishui/tx/wy），推荐标签 6 个平台，热搜缓存仅 tx；Migu 榜单/热搜未出现在当前 D1 快照，不代表插件能力不存在，需逐平台现场调用验证。

## 6. 数据模型与迁移

| 迁移 | 作用 |
|---|---|
| 0001–0007 | 账号、同步、健康、遥控、AI 配额、偏好、集成密钥 |
| 0008–0012 | 动态点播、隐私 PIN/专区、订阅、HPP、隐私空间 |
| 0013–0014 | 电台来源/不可变版本/台/线路/健康、Radio Browser 目录缓存 |
| 0015 | 音乐曲目、共享歌单与歌单条目 |
| 0016 | 音乐实体（artist/album/playlist） |
| 0017 | 音频深探测信息缓存 |
| 0018 | 音乐榜单与发现每日快照/租约 |

完整 schema 以 `migrations/` 与远端 `d1_migrations` 为准；已直接执行 SQL 的历史站点可能缺 Wrangler 迁移登记，升级前要同时核对表结构与迁移表，禁止盲目重跑 0001。

## 7. 来源清单与治理状态

### 7.1 来源类型

| 类型 | 代表来源 | 状态与边界 |
|---|---|---|
| 直播内置 | 我的電視·〇 精选 M3U（约 431 条） | 已上线；多线路、去重、健康管理与后台分析 |
| 直播动态 | 管理员 M3U/TXT/URL/上传 | 已上线；版本化快照、可预览/启停/回滚 |
| 电台内置 | Radio Browser 抽样 6 台、国内音乐广播 7 台、RadioDroid 音乐台 8 台 | 已上线；21 台经持续解码验证 |
| 电台导入 | hacks.tools FM 35 个分类源、264 台中的其余 243 台 | B/A 均已导入；已剔除 125 条失效流；按需健康检查继续筛 |
| 点播普通 | 内置 MacCMS 6 个提供者 + 管理员普通动态源 | 内置搜索/聚合/换源已上线；动态源当前无启用记录 |
| HPP/HGhub | 授权插件/托管索引 | B 启用 10 个；A 0 个；需审核、固定版本、主机白名单 |
| 音乐 LX/MusicFree | QQ/酷我/网易云/酷狗/咪咕/汽水 | B 已部署 Resolver + Bridge + D1；插件脚本在 ECS，不入库 |
| TVBox/影视仓 | 饭太硬、aiwex 等 `type=3` 配置 | 仅 PoC；`drpy2` 可行、`csp_*` 需要 ARM Android 隔离运行器，未接入产品 |
| 辅助 | TMDB、公开 EPG、AI Chat Completions、fanmingming logo | 由管理员配置/外部访问；凭据不公开 |

### 7.2 来源治理原则

1. 来源 ≠ 线路；稳定 ID 与不可变版本快照分离。
2. 未测不等于可用；失败、空结果、未测分别记录。
3. 自动换源只使用健康度和已授权线路，不把技术统计暴露给普通用户。
4. 第三方代码在独立进程/隔离环境中执行，固定版本/哈希、最小网络白名单、资源上限、可撤销。
5. 播放响应不回传上游 URL、headers、`scriptId`、`meta_json` 或 token。
6. 站内共享曲库数据与个人喜欢/收藏/历史隔离；个人同步数据不能当公共曲库统计暴露身份。

## 8. 当前使用情况（只读聚合快照）

> 时间为 2026-12-26；只读查询均未输出用户名、载荷或媒体地址。数字会随使用变化。

### 8.1 B 站

- 账号：12；活跃会话：34；代理累计请求（`usage_daily` 求和）：7,909；审计记录：699。
- 直播：7 个启用直播源，2,473 条生效频道。
- 电台：38 个来源（35 个导入 M3U + 3 个内置），264 台、264 条生效线路；健康记录中 3 条 ok、2 条 failed（其余未测）。
- 点播：动态 `vod_sources` 启用 0；HPP 插件 12 个、启用 10 个。
- 音乐：曲目 1,019；实体 450（歌手 150、专辑 100、歌单 200）；榜单记录 196；发现快照 12 行；共享歌单 9、条目 300；音频深信息缓存 4 行。
- 音乐曲目平台分布：kg 209、kw 131、maoerfm 14、mg 194、qishui 128、tx 145、wy 198。
- 个人同步记录中可见已使用：电台队列/最近、音乐队列/最近/喜欢/收藏夹/实体喜欢、点播历史/搜索/收藏、直播历史/收藏/线路偏好等。

### 8.2 A 站

- 账号：2；活跃会话：17；代理累计请求 5,722；审计记录 41。
- 直播：5 个启用直播源，1,919 条生效频道。
- 电台：38 个来源、264 台、264 条生效线路（与 B 的电台配置已同步）。
- HPP：0；尚未升级 0.15 音乐模块，因此无音乐表/页面能力。

## 9. 部署与运维方式

### 9.1 A/B 发布边界

- A：`main` → GitHub Actions `deploy-production.yml` → Direct Upload 到 `mytv-live`。
- B：`dev` 代码，配置文件 `wrangler.beta.jsonc`；历史上 B 采用手工构建/直传或受控 Pages 构建。发布前必须查看 Cloudflare Pages 部署列表，确认 `Source` 指向预期提交。
- 禁止把 B 测试提交直接推到 `main` 当作备份；A/B D1 不一致，迁移必须分别备份、审批、执行。

### 9.2 ECS 服务

| systemd 服务 | 监听 | 说明 |
|---|---|---|
| `mytv-lx-resolver` | `127.0.0.1:17895` | Node/QuickJS 音乐解析服务，当前 active |
| `mytv-hghub` | `127.0.0.1:17896` | Go 托管插件服务，当前 active |
| `mytv-hghub-live` | `127.0.0.1:17897` | Go live 独立实例，当前 active |
| `mytv-beta-tunnel` | Cloudflare Tunnel | 私有 Tunnel，当前 active |

- 配置在 `/etc/mytv-*`，代码在 `/opt/mytv-*`，备份在 `/var/backups/mytv-*`；未授权不要改。
- Resolver `/health` 的历史版本字段可能仍是旧字符串，版本判断应核对部署文件哈希、服务状态和实际协议响应，不仅看字符串。

### 9.3 发布前检查

1. `git status` 保护未提交工作；确认分支/提交与目标环境一致。
2. `npm run typecheck`、`npm test -- --maxWorkers=3`、`npm run build:pages:beta`、`git diff --check`。
3. 需要迁移时先导出 D1 备份，仅在目标站点执行，保留旧快照/回滚点。
4. 发布后检查 `/sw.js` 版本/修订、Worker API、关键页面、登录/同步、播放租约、缓存和错误日志（不得打印敏感字段）。
5. 未获明确授权不部署 A、不改 main、不改生产账号/凭据。

## 10. 版本演进

| 版本 | 主要内容 |
|---|---|
| 0.7–0.9 | 版本分流、动态点播、隐私 PIN、HPP 插件中心、跨端片源接口、播放恢复 |
| 0.10–0.13 | HGhub 服务化、托管插件管理与审核、缓存/TMDB/点播体验统一 |
| 0.14.0–0.14.4.1 | 电台来源抽样、Radio Browser/导入源、收藏与队列、统一音频会话、A/B 便携同步、两级目录树 |
| 0.14.4.2–0.14.4.3 | 点播反馈修复；电台音乐源扩展与管理端编辑/删除 |
| 0.15.0–0.15.5 | LX/MusicFree ECS Resolver、六平台搜索/播放/歌词、音频元信息、喜欢/收藏夹、推荐 |
| 0.15.6 | 歌词 KRC/QRC 解码、格式分类修复、统一 AudioDock、播放模式/队列、首页真实榜单、长播/Wake Lock |
| 0.15.7 | 六平台榜单/推荐歌单/热搜、D1 每日快照、并发单飞与发现 UI；当前 B 线上版本 |
| 0.15.7.1 | 本地修复冷启动等待/lease/前端 503 重试；未提交、未推送、未上线 |

## 11. 已知风险与技术债

1. **B 发布链路的确定性**：自动部署与 `_worker.js`/绑定持久化历史上有坑，发布必须以实际部署记录与线上资源为准。
2. **线上登录态与真实供应商**：本轮只做只读统计和 HTTP/服务检查；未用用户凭据重新跑完整登录态播放验收。
3. **长播人工验收不足**：65–75 分钟、锁屏、弱网、切台/HLS 全链路尚未完成真机实播。
4. **真实插件差异**：六平台榜单/推荐/热搜覆盖不同；Migu 榜单当前无 D1 快照，某些平台热搜/推荐接口可能失败或分页异常，需逐平台回归。
5. **文档滞后**：`README.md` 仍以 0.9.6.3 开头，`docs/ROADMAP.md` 主要是 0.9–0.13 阶段；本文件与 `RETROSPECTIVE-AND-BACKLOG-2026-12-26.md` 是当前最新总览，但未来变更仍需同步更新。
6. **来源与版权**：第三方直播/点播/音乐/插件/歌词随时可能失效、限流、变更协议或受地域/版权限制；需要持续健康检查和授权边界。
7. **TVBox Spider**：PoC 仅证明可行；未做隔离运行器前不得接入生产。
8. **A/B 差距**：A 仍缺 0.15 音乐与后续修正；是否合并需要单独发布计划、D1 备份和回滚方案。

## 12. 关键文件索引

- 前端：`public/assets/{app,audio-session,audio-dock,audio-library,music,music-lyrics,music-collections,radio}.js` 及对应 CSS。
- Worker：`src/worker/routes/`（auth/sync/live/vod/radio/music/playback/proxy/hghub/hpp）、`src/worker/lib/`（store/cache/source/health/playback limits）。
- Resolver/Bridge：`services/lx-resolver/`、`deploy/lx-bridge/`、`wrangler.beta.jsonc`。
- 数据库：`migrations/`。
- 测试：`tests/unit/`、`scripts/check-*-browser.py`、`scripts/check-radio-source-samples.mjs`。
- 历史与验收：`docs/audio-*`、`docs/music-0.15.*`、`docs/live-source-governance*.md`、`docs/hghub-*`。

## 13. 新会话接手建议

1. 先读 `docs/HANDOFF-2026-12-26.md` 和 `docs/RETROSPECTIVE-AND-BACKLOG-2026-12-26.md`。
2. 先核对 `git status`，不要覆盖本地 `0.15.7.1` 改动；决定是提交/发布还是继续开发。
3. 涉及部署/数据时先核对 A/B 边界、Cloudflare 账号、D1 迁移与备份。
4. 需要与开源项目比较时，优先读 `MyTV-Archive/07-开源项目对照研究/` 以及本文“来源与治理”章节，再对照 RadioDroid、LX/MusicFree、HGhub/CatVod/TVBox 的源码与协议。
