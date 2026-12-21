# MyTV 0.7.1

> **第一次自行部署？** 从 GitHub 自行部署与初始化 → [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)

面向电脑和手机浏览器的私人直播与点播应用，支持 TMDB 影视资料与演员检索、站内 AI 助手（DeepSeek 或其他 OpenAI Chat Completions 兼容服务）和 PWA 安装。Cloudflare Pages 托管静态页面和同源 Worker，D1 保存账号、播放配置、个人片库、全局源偏好以及管理员保存的加密集成凭据。前端使用原生 JavaScript 和 hls.js。

上游仓库：<https://github.com/Lingbat/mytv>。自部署时请 fork 到自己的 GitHub 账号，使用自己的 Cloudflare D1、Pages 项目和密钥；完整步骤见[自部署与初始化指引](docs/SELF-HOSTING.md)。

| 使用目的 | 入口 |
| --- | --- |
| 观看直播、查节目单 | `/live` |
| 搜片、追剧、管理收藏 | `/vod` |
| TMDB 影视资料 | 影片详情页内自动展示（需要管理员配置 TMDB 凭据） |
| 搜演员、查演员作品 | `/vod` 页的「搜演员」入口，或 TMDB 演员表中的名字 |
| 站内 AI 助手 | 登录后顶栏「AI 助手」（需要管理员配置可用的 AI 供应商） |
| 配对手机和电脑 | 登录后选择顶部「遥控」 |
| 管理用户、片源、线路健康、预算及 AI/TMDB 配置 | `/admin`，限管理员；AI 与 TMDB 凭据在「AI 与 TMDB」页签配置 |
| 首次创建管理员、日常登录 | `/setup`、`/login` |

**已有站点请先读[升级与回滚](#升级与回滚)。** 本包包含项目源码和数据库结构。生产账号、观看记录、收藏、Cloudflare 密钥及 D1 数据备份均未随包分发。仅下载或解压不会改变线上服务。

## 0.7.x 开发基线

沿用 2.7.0 的功能和数据库，本次重新编号不需要迁移。后续开发使用 0.x，各端完成验收后统一升至 1.0.0。详见[迭代计划与验收标准](docs/ROADMAP.md)。

- 正式站 A 由 GitHub Actions 从 `main` 发布。测试站 B 通过 Cloudflare Pages Git 集成从 `dev` 发布，使用独立 D1。两站的运行时数据不会随代码合并同步。
- 本地 `npm run deploy` 只允许在干净的 `main` 上执行。`npm run build:pages:beta` 在本地校验并构建，不覆盖根目录的 Wrangler 配置。
- 已安装 PWA 的用户看到更新提示后可刷新切换版本。旧版应用壳会被清理。

## 订阅分析（dev）

在 `/admin?tab=sources` 的「视频源」中粘贴 HTTPS 地址或文本。0.7.1 的完整说明见 [发布说明](docs/0.7.1-release-notes.md)。可识别 TVBox、影视仓多仓、HGhub 清单和 MacCMS JSON 候选，或统计 M3U/TXT 频道。每次只分析一层，选择「分析此仓」再读取下一层。相对路径按下载后的最终地址解析。上限为 1 MiB、500 个 JSON 条目。

0.7.1 支持直接粘贴公开 GitHub 文件页（包含 /blob/）、Raw 地址或 JS 原文。可识别标准 plugins 清单，以及含 id、file 的 _index.json 数组。索引中的文件名是相对路径时请粘贴索引网址。点击「查看插件」才会读取该项的静态 export const meta 声明，动态计算的元数据暂不支持。仓库启停和成人标记来自第三方声明，仅供参考。

分析无需保存。选择「填入直播表单」后检查名称和地址，点击「预览并校验」，最后手动确认保存。候选尚未测试播放。此版不执行插件、不自动导入点播、不改变已有六个点播源。

## 2.7 历史更新

- 点播聚合从 5 个接口扩展为 **6 个**：新增量子资源（`lz`），原有爱奇资源、魔都资源、百度资源、红牛资源、iKun 保留。搜索、分类筛选、换源播放、线路健康与后台启停都按原有逻辑生效；新源支持按标签对齐的分类映射，媒体/图片主机使用精确允许列表。
- 另外检查了暴风资源（`bf`）、极速资源（`js`）、巨量资源（`jl`）：搜索/详情可通，但它们的播放 CDN 从 Cloudflare 生产出口分别返回 404/444/403（即使加站点 Referer/Origin 和浏览器 UA），无法在 MyTV 播放；按质量要求未纳入。
- A/B 两套 D1 各新增 3 个可切换直播源：**Guovin IPTV**（610 频道/1616 条线路）、**zbds IPTV**（329/330）、**IPTV-org 中文**（231/231）。默认源仍是「精选直播源」；新源启用但非默认，可在直播页「直播源」中切换，并保留远程地址供后台刷新。两站源 ID/版本内容相同，数据互相独立。
- 本轮还检查了用户提供的 TVBox 配置：点播配置不能直接被 MyTV 消费（其中大部分点播站依赖 TVBox 的 JS spider）；只接入了可直连的 MacCMS 接口与 M3U 直播列表。完整筛选与质量记录见 [2.7 发布说明](docs/2.7-release-notes.md)。
- 2.7 没有新增 D1 迁移；版本与 PWA 版本升至 2.7.0，静态壳仍 26 项。

## 2.6 历史更新

- **A/B 的 D1 分开**：B 新建独立 D1 `mytv-cloudflare-beta`，A 保留 `mytv-cloudflare-live`。B 从 A 的持久数据快照初始化（账号/权限、AI/TMDB 加密配置、视频源、设置、收藏/历史等），清空日用计数、AI 日用量、播放租约等临时状态。之后两站的账号、历史、额度、并发和 AI 用量独立；B 仍可用原账号密码登录，AI/TMDB 配置无需重新填写。
- **每日额度**：A 每日全局/单用户额度为 **55,000**，B 为 **44,000**（UTC 日界）。Cloudflare Workers Free 是同一 Cloudflare 账号合计 100,000 次/日的 Workers/Pages Functions 请求额度，**不是每站各 10 万**；两站额度之外还有 API、图片代理等 Function 请求，使用时应留余量，需要更多需升级 Workers Paid 或拆分 Cloudflare 账号。
- **静态资源不进 Functions**：新增 `public/_routes.json`，只有 `/api/*` 与 `/p/*` 进入 `_worker.js`；HTML/JS/CSS/SW/图标等由 Pages 免费直接提供，不占 10 万次 Function 请求；SPA 路由继续由 Pages 的 index.html 回退。应用内代理计数仍只统计 `/p/*`。
- **同一仓库两套 Pages**：A 使用根目录 `wrangler.jsonc`（GitHub Actions 直接部署）；B 使用 `wrangler.beta.jsonc`，Cloudflare Pages Git build command 为 `npm run build:pages:beta`（预先切换 beta 配置再构建）。B 已绑定自己的 D1；自部署者应改成自己的资源。2.6 没有新增 D1 迁移，PWA 版本 2.6.0。
- 计划与验收见 [2.6 迭代计划](docs/2.6-plan.md)、[2.6 发布说明](docs/2.6-release-notes.md)。
- **2.5 时 A/B 曾共用 D1；2.6 已按上面的方式分开。** `docs/2.5-release-notes.md` 记录的是当时的历史状态。

## 2.5 历史更新

- **管理员后台新增「AI 与 TMDB」页签**：可配置多个 OpenAI Chat Completions 兼容的 AI 供应商（名称、Base URL、模型、API Key），支持新增、编辑、删除和设为当前使用；也可保存 TMDB v4 Read Access Token 或 v3 API Key（两者都填写时 v4 优先）。新部署推荐在这里配置，不再依赖 Worker 环境变量。
- **集成凭据加密存储**：管理员保存的 AI API Key 与 TMDB 凭据使用 AES-GCM 加密后存入 D1（AI 供应商在 `ai_providers` 表，TMDB 密文与当前 AI 供应商指针在 `settings` 表）。加密密钥来自环境变量 `CONFIG_SECRET`：至少 24 个字符的随机值，必须与 `ENCRYPTION_SECRET` 不同，只放在 `.dev.vars` 或 Cloudflare Pages secrets 中。缺失或过短时，相关管理员写接口返回 503。仓库不包含任何实际 API 凭据。
- **AI 回答的启用与回退**：仅当管理员配置了可用的当前供应商，或旧环境变量提供了可用配置时，AI 助手才可用。支持工具调用的服务可自动调用 TMDB 检索演员/影片资料；不支持工具调用的 OpenAI 兼容服务仍可普通回答。旧版 `DEEPSEEK_API_KEY`、`DEEPSEEK_MODEL`、`TMDB_READ_ACCESS_TOKEN`、`TMDB_API_KEY` 仍兼容作为回退，但仅用于兼容，不是新部署的推荐方式。
- **自部署与初始化文档**：新增 [从 GitHub 自行部署与初始化](docs/SELF-HOSTING.md)，覆盖 fork、Cloudflare Pages Git 集成（及可选的本地 Direct Upload）、D1、secrets、迁移、初始化管理员、TMDB 与 AI 供应商配置、直播源与点播接口维护、常见故障排查。
- **数据库迁移**：新增 `0007_integrations.sql`，创建 `ai_providers` 表，并沿用 `settings` 保存 TMDB 密文与当前 AI 供应商指针。升级时需要应用该迁移；从 2.4 升级见[升级与回滚](#升级与回滚)。
- **`CONFIG_SECRET` 运维注意**：轮换或丢失后，D1 中已保存的 AI/TMDB 凭据无法解密，需要管理员在「AI 与 TMDB」页签重新保存。如果多套 Pages 部署（例如同一站点的 A/B 两套部署）共享同一个 D1，必须使用同一个 `CONFIG_SECRET` 才能互相解密管理员凭据；各自独立的部署应分别生成随机值。
- 新增管理员集成 API（均需管理员会话，写操作还需 CSRF 与同源校验）：`GET /api/admin/integrations`、`PATCH /api/admin/integrations/tmdb`、`POST /api/admin/integrations/ai/providers`、`PATCH/DELETE /api/admin/integrations/ai/providers/:id`。没有单独的「测试连接」接口，保存后请直接使用功能验证。
- 仓库新增 GitHub Actions 工作流（`.github/workflows/deploy-production.yml`）：现有 Direct Upload 项目（例如原 `mytv-live`）可以配置 Cloudflare API Token 后由 GitHub 推送自动部署；未配置 secrets/variables 的 fork 只跑检查与构建，跳过部署。新部署仍推荐原生 Git 集成（见自部署文档）。`docs/SELF-HOSTING.md` 已说明两条路径。
- 计划与验收见 [2.5 迭代计划](docs/2.5-plan.md)、[2.5 发布说明](docs/2.5-release-notes.md)。

## 2.4 历史更新

- **全局播放源记忆**：直播按稳定的「分组 + 频道名」记住最近一次成功播放的线路；点播按「片名 + 年份 + 类型」记住最近一次成功的片源。记忆存于 D1（跨设备/账号共享）；下次优先使用，失效仍自动回退其它线路/片源。只有实际播放成功才更新记忆。
- **点播下一集真实分片预取**：临近本集结尾时，提前获取下一集的播放凭据、codec/清晰度清单和开头最多 2 个媒体分片（上限 6 MiB、8 秒）；切到下一集时复用预取凭据与分片字节，未命中或失败时自动回退正常加载。仅点播、非省流量、非「本集结束即停」时触发。
- **播放器增强**：Media Session 系统/锁屏媒体控制、播放时屏幕常亮（Wake Lock，暂停/离开时释放）、本地字幕 ±30 秒时间偏移（0.5 秒步进，记忆在浏览器本地）；HLS 文本轨暂不做偏移。
- **直播界面清理**：移除直播中的「导入本机旧收藏」入口；点播旧历史迁移保持原样。
- **演员检索**：新增「搜演员」，使用 TMDB 搜索演员并查看其电影/电视作品（头像/海报经同源图片代理）；TMDB 详情页的演员表可点击进入，点击作品会在站内搜索对应片名。无 TMDB 凭据或无匹配时优雅降级，不保证站内有相应片源。
- **AI 助手可调用 TMDB**：在原有范围守卫下，回答阶段可通过服务端工具查询 TMDB 的演员搜索、演员详情/作品、影片资料；查询结果仅作资料，仍拒绝站外话题与不存在的 MyTV 能力。每人 20 次/全局 200 次日配额不变。
- 新增 D1 迁移 `0006_preferences.sql`（全局源偏好）；PWA 缓存版本升至 2.4.0（26 项静态壳）。
- 计划见 [2.4 迭代计划](docs/2.4-plan.md)，验收记录见 [2.4 发布说明](docs/2.4-release-notes.md)。

## 2.3 历史更新

- 影片详情接入 TMDB 影视资料：高清背景/海报、评分、类型、片长或季集数、简介、演员与角色头像、导演/编剧、预告片和相似作品。相似作品点击后转站内搜索，不伪造播放源；未配置或未匹配时原有详情页不受影响。
- 新增站内 DeepSeek AI 助手（登录后顶栏「AI 助手」）：只回答 MyTV 当前功能的使用方法、当前账号自己的观看/收藏摘要、站内影片资料与推荐；采用服务端范围判定 + 严格回答提示词，明确拒绝通用写作/编程/天气/医疗等无关请求，以及对尚未上线能力的承诺。密钥只在 Worker 服务端。
- AI 助手每账号每日 20 次、全局每日 200 次（Asia/Shanghai 日界）；需要迁移 `0005_ai.sql`。
- 新增可选配置项：`TMDB_READ_ACCESS_TOKEN`、`TMDB_API_KEY`、`DEEPSEEK_API_KEY`、`DEEPSEEK_MODEL`。未配置时对应功能优雅降级，不影响原有直播/点播/同步。
- 新增 [2.3 迭代计划与播放器/Android 路线](docs/2.3-plan.md)。
- 详细实现与验收记录见 [docs/2.3-release-notes.md](docs/2.3-release-notes.md)。

## 2.2 历史更新

- 推荐首页增加「我的追剧 / 今日更新 / 本周热门 / 高分精选 / 因为你看过《…》/ 猜你喜欢」等发现栏目；会按当前账号的观看与收藏计算，缺少热度、评分等片源字段的栏目自动隐藏。「猜你喜欢」可换一批。
- 支持 PWA 安装到桌面或手机主屏幕，并获得独立窗口、主题色和快捷入口；新增仅缓存静态资源壳的 Service Worker。
- 新版本就绪时页面会显示「新版本可用 / 刷新」提示，由用户主动点击，不会自动刷新打断播放。Service Worker 不缓存 `/api/*`、`/p/*`、登录/同步响应或媒体分片；离线仅能打开应用壳，观看和同步仍需联网。
- 2.2 没有新增 D1 迁移，沿用 `0001`–`0004`。

详细实现与验收记录见 [docs/2.2-release-notes.md](docs/2.2-release-notes.md)。

## 使用指南

### 直播

- 内置 431 个频道，44 个频道名称配置了 49 条补充线路。部分线路共用上游，实际可用性取决于地区、网络和编码。可从后台添加自己的授权播放列表。
- 输入频道编号选台，按 `+` 或 `-` 切台，按 `Q` 返回上次频道。支持排序、收藏分组和最近观看。播放时会优先沿用最近一次成功的线路（全局源记忆）；若该线路不再可用，会自动尝试其它线路并在成功后更新记忆。
- 选台后打开「节目单」，查看昨天、今天、明天的节目。时间按北京时间显示。预约会同步到账号，开播前约一分钟在可见网页内提醒，关闭网页后不推送。节目数据来自央视网和 112114，覆盖范围有限。栏目往期链接可能指向栏目合集。
- 「＋ 分屏」可同时显示 2 至 4 路。每路单独占用播放并发名额和流量。若无法增加画面，检查管理后台的并发限制。时移范围取决于直播流提供的可定位时间窗口。

### 点播与账号同步

- 六个点播接口参与聚合：爱奇资源（`iq`）、魔都资源（`md`）、百度资源（`bd`）、红牛资源（`hn`）、iKun（`ik`）、量子资源（`lz`）。管理员可在「线路健康」启停接口，并查看实际播放成功率与首帧耗时。
- 按题材、年份、地区、演员、导演、片源和评分筛选。筛选与榜单基于当前载入的数据，评分、预告片和演职员信息取决于来源。推荐参考个人历史和收藏：推荐页会根据当前账号展示追剧、今日更新、本周热门、高分精选、因为你看过《…》和猜你喜欢，仅在有足够片源数据时显示。
- 影片详情中可选集、换源、收藏到多个分组。删除分组会保留影片。「追剧」显示近七天的片源更新和未看集数。同一影片再次播放时会优先使用最近成功的片源（全局源记忆），失效时自动回退其它片源。
- 临近本集结束，会预取下一集的播放清单与开头分片；切换下一集时优先复用预取内容，失败则按原路径加载。对于无结束标记的直播型 playlist、省流量模式、关闭自动续播或最后一集不预取。
- 点播页的「搜演员」可以按姓名查找演员并查看其电影/电视作品；影片详情中的 TMDB 演员表名字也可点击进入演员页。点击作品会在站内搜索该片名，实际可播放情况取决于站内片源。
- 同一账号可跨设备同步历史、播放进度、收藏、分组、搜索记录和线路偏好。断网时先保存到本地，恢复后补传。同一记录多端修改时以较新的编辑为准。清除浏览器数据前请先联网完成同步。
- 旧版按账号保存的点播历史会在使用原浏览器进入点播时迁移。切换域名后无法直接读取旧域名的本地存储。

### 播放器与手机遥控

「播放设置」可调整画面比例、定时暂停、查看缓冲与带宽，或导入 UTF-8 编码的 SRT、VTT 字幕；本地字幕可设置 −30 秒到 +30 秒的时间偏移（0.5 秒步进）。清晰度和音轨切换需要片源支持。画中画、投屏取决于浏览器和接收设备。手机手势默认关闭，开启后左侧上下滑动调画面亮度，右侧调音量，点播时可横滑定位、长按加速。在支持的浏览器中，播放会接入系统/锁屏媒体控制并请求屏幕常亮；暂停、结束或离开页面时会释放常亮锁。

1. 电脑与手机登录同一站点的同一账号。电脑打开「遥控」，选择「在这台电脑上生成配对码」。
2. 手机打开「遥控」，在三分钟内输入六位一次性配对码，选择「连接电脑」。
3. 手机可暂停、调音量、前后跳转 15 秒、换台或换集，也可搜索频道和影片发送到电脑。浏览器限制自动播放时，请先在电脑上手动播放一次。
4. 电脑页面需保持打开。每个账号同时保留一组配对，连接最长两小时。刷新页面或选择「断开连接」后需重新配对。接收端会定期查询指令，使用结束后建议断开。

### TMDB 影视资料与 AI 助手

- 管理员登录后进入 `/admin` 的「AI 与 TMDB」页签：TMDB 可填写 v4 Read Access Token 或 v3 API Key（同时填写时 v4 优先）；AI 可添加多个 OpenAI Chat Completions 兼容供应商（名称、Base URL、模型、API Key），并设置当前使用的供应商。没有单独的「测试连接」按钮或接口，保存后请打开影片详情或向 AI 助手提问来验证。
- 申请 TMDB API：登录 [TMDB 账号的 API 设置](https://www.themoviedb.org/settings/api)，按页面提示申请免费 API，再把 v4 Read Access Token 或 v3 API Key 保存到管理员页签。该功能需要联网访问 TMDB。
- 连接 AI：可使用从 DeepSeek 平台获取的 API Key，Base URL 填 `https://api.deepseek.com`，Model 填 `deepseek-chat`；也可以使用 OpenAI（Base URL 如 `https://api.openai.com/v1`）、OpenRouter（Base URL 如 `https://openrouter.ai/api/v1`）或其他 OpenAI Chat Completions 兼容服务，模型名以服务商的控制台/文档为准。Base URL 只填服务基址或完整的 `/chat/completions` 地址，不要带查询参数或片段。不支持工具调用的服务仍可普通回答，只是不会自动查询 TMDB 的演员/影片资料。
- **新部署的 API Key 只填在管理员后台**，由 `CONFIG_SECRET` 派生密钥加密后保存到 D1；不要写进 `.dev.vars`、`wrangler.jsonc`、代码或 GitHub。旧版环境变量回退仅用于兼容已有部署。仓库不包含真实凭据；`CONFIG_SECRET` 只放 `.dev.vars` 或 Cloudflare Pages secrets。
- 打开影片详情时，若已配置 TMDB 凭据，会异步补充 TMDB 资料；TMDB 不可用、无匹配或未配置时静默回退到原有片源资料。TMDB 的“相似作品”和演员作品都是站内搜索入口，能否播放仍取决于站内片源；演员头像/海报经同源 `/api/vod/image` 代理。
- 「AI 助手」需要登录；未配置可用的 AI 供应商（或旧版 DeepSeek 环境变量）时发送消息会提示尚未配置。它只能依据 MyTV 当前真实功能、当前账号自己的同步记录，以及经服务端工具查询的 TMDB 演员/影片资料回答；越界请求会得到固定的边界说明。AI 不会操作播放器、不会改账号/收藏/设置，也不会访问其他账号或任意外部网站。
- AI 回答中用到 TMDB 资料时会注明来源；工具不可用/超时/无匹配时会说明无法查证，而不是编造。配额按一次用户消息计，工具的多轮调用不重复占用配额。
- AI 回答可能不准确；页面上有“仅回答 MyTV 相关问题”的说明。每账号每日与全局配额用尽时会返回可重试提示。
- 凭据管理与故障排查（`CONFIG_SECRET` 缺失/变化、TMDB 401、AI 403/余额/模型错误、没有 AI 供应商、无视频源等）见 [自部署与初始化指引](docs/SELF-HOSTING.md)。

### 管理员后台：直播源与点播接口

- `/admin` → 「视频源」：管理员可新增或导入自己的 M3U/TXT 直播源，先预览校验再保存启用；可查看版本历史，更新内容或刷新远程源会生成新版本并立即生效（旧版本保留在版本历史中），也可启停、设为默认、调整优先级。内置直播源定义在 `src/data/default-source.m3u`，修改后运行 `npm run default:generate`；已有数据库中的直播源可在后台维护。
- `/admin` → 「线路健康」：管理员可启停点播聚合接口（`iq`、`md`、`bd`、`hn`、`ik`、`lz`），查看播放成功率、首帧耗时等健康统计，并据此排查故障。
- 只添加或导入自己有权使用的直播源；默认直播源与点播聚合接口可能随上游变化。使用前请确认当地法律、播放授权和各服务条款；不要公开分享含上游地址、私有 token 或来源不明内容的播放列表或数据库导出。

### 安装为应用（PWA）

- 在支持 `beforeinstallprompt` 的浏览器（桌面 Chrome/Edge、Android Chrome 等）登录后，顶栏会出现「安装应用」；也可使用浏览器地址栏的安装入口。安装后从桌面或应用列表启动，会以独立窗口显示。
- iOS Safari 没有安装提示事件，可在「分享 → 添加到主屏幕」手动添加；本版不显示无效的 iOS 专用按钮。
- 离线仅可打开静态应用壳；登录、直播/点播、收藏同步仍需要网络。Service Worker 不缓存账号数据和媒体内容。
- 发布新前端时同步修改 `public/sw.js` 的 `PWA_VERSION`，新的 Service Worker 才会替换旧缓存。看到「新版本可用」提示时点击「刷新」即可切换；正在播放时不会自动刷新。

## 本地开发

建议使用 Node.js 24、npm 和项目锁定的 Wrangler。以下命令在项目根目录执行。Windows 用户可用文件管理器复制配置模板。

```sh
npm ci
cp .dev.vars.example .dev.vars
```

编辑本地 `.dev.vars`，把 `SETUP_CODE`、`SIGNING_SECRET`、`ENCRYPTION_SECRET`、`CONFIG_SECRET` 都替换为各自独立的随机值（可运行四次 `openssl rand -hex 32`）；`CONFIG_SECRET` 至少 24 个字符，且不能与 `ENCRYPTION_SECRET` 相同。TMDB 与 AI 凭据推荐在启动后由管理员页签配置；旧版环境变量仅用于兼容。`.dev.vars` 已被 `.gitignore` 忽略，不要提交或分享任何密钥。

| 变量 | 用途 |
| --- | --- |
| SETUP_CODE | 空库首次创建管理员时的初始化码 |
| SIGNING_SECRET | 签发与验证临时播放凭据 |
| ENCRYPTION_SECRET | 加密代理中的上游地址与请求头 |
| CONFIG_SECRET | 2.5 起加密管理员在后台保存的 AI/TMDB 凭据；至少 24 个字符的随机值，须与 `ENCRYPTION_SECRET` 不同 |
| TMDB_READ_ACCESS_TOKEN（旧版兼容，可选） | TMDB v4 Read Access Token；仅在没有管理员 TMDB 配置时回退，新部署请用「AI 与 TMDB」页签 |
| TMDB_API_KEY（旧版兼容，可选） | TMDB v3 API key；仅在没有管理员 TMDB 配置时回退，新部署请用「AI 与 TMDB」页签 |
| DEEPSEEK_API_KEY（旧版兼容，可选） | 旧版 DeepSeek 官方 API key；仅在没有管理员 AI 供应商配置时回退 |
| DEEPSEEK_MODEL（旧版兼容，可选） | 旧版模型配置，默认 `deepseek-chat`；与旧版 `DEEPSEEK_API_KEY` 配合使用 |

```sh
npm run db:migrate:local
npm run dev
```

访问 <http://127.0.0.1:8787/setup>，输入初始化码并创建管理员。已有账号时使用 `/login`。然后以管理员登录，打开 `/admin` 的「AI 与 TMDB」页签，按需保存 TMDB 凭据和 AI 供应商；不需要这些功能时可跳过，本地直播与点播不受影响。本地 D1 与线上 D1 相互独立。前端代码修改后需重新构建并重启开发服务。

## 新建 Cloudflare Pages 站点

**推荐通过 GitHub + Cloudflare Pages Git 集成部署**：fork、构建配置、secrets、迁移与初始化清单见 [自部署与初始化指引](docs/SELF-HOSTING.md)。下面保留命令行创建项目与本地 Direct Upload 的简短流程；两条路径都需要换成自己的项目名、D1 和密钥。

1. 运行 `npx wrangler login` 和 `npx wrangler whoami`，核对目标账号。上游 `wrangler.jsonc` 中的项目名与 D1 是原站示例，部署到其他账号前必须替换。
2. 新项目可运行以下命令（示例项目名和数据库名请替换为自己的名称）：

```sh
npx wrangler pages project create mytv-live --production-branch main
npx wrangler d1 create mytv-cloudflare-live
```

3. 修改 `wrangler.jsonc` 中的 `name`、`database_name` 和 `database_id`，保留绑定名 `DB` 和 `migrations_dir`。若更改 Pages 项目名，同时调整下列命令及 `package.json` 的 deploy 脚本（或直接运行 `npx wrangler pages deploy dist/pages --project-name <你的项目名> --branch main`）。
4. 为 Pages 项目设置四个生产环境 secret。`CONFIG_SECRET` 至少 24 个字符，须与 `ENCRYPTION_SECRET` 不同，并各自使用独立随机值：

```sh
npx wrangler pages secret put SETUP_CODE --project-name mytv-live
npx wrangler pages secret put SIGNING_SECRET --project-name mytv-live
npx wrangler pages secret put ENCRYPTION_SECRET --project-name mytv-live
npx wrangler pages secret put CONFIG_SECRET --project-name mytv-live
```

   AI/TMDB 的 API Key 不要在这里设置，部署后到管理员后台「AI 与 TMDB」页签保存即可。旧版 `TMDB_*` / `DEEPSEEK_*` 环境变量仅作兼容回退，新部署不需要。

5. 初始化远程 D1（应用 `0001`–`0007`），再检查类型、测试和构建并发布：

```sh
npm run db:migrate:remote
npm run typecheck
npm test
npm run build:pages
npm run deploy
```

6. 在 Pages 的生产环境配置中确认 D1 绑定 `DB` 指向自己的目标库（若修改了绑定、环境变量或 secret，需要重新部署使其生效）。使用新域名访问 `/setup` 创建管理员，登录后进入 `/admin` 的「AI 与 TMDB」页签配置 TMDB 与 AI 供应商，再测试登录、直播、点播和收藏同步。初始化完成后可按需移除 `SETUP_CODE`。

`npm run deploy` 会重新构建并发布到 main（项目名沿用 `mytv-live` 示例；改名时请使用上面的 `npx wrangler pages deploy` 命令或调整脚本）。仅构建可运行 `npm run build:pages`，输出为 `dist/pages/`，包含 `_worker.js` 与 `_headers`。只上传 public 目录会缺少接口和媒体代理。独立 Worker 配置仅供维护旧部署，Pages 无需另发 Worker。

## 升级与回滚

**从 2.7.0 切换到 0.7.0 不涉及数据库降级。** 沿用原 D1 和密钥才能保留现有账号与数据。升级前保留上一个 Pages 部署版本，并先备份数据库。将导出文件保存在项目和静态目录之外，不要提交或分享 D1 备份。

```sh
npx wrangler whoami
npx wrangler d1 export DB --remote --output=../mytv-before-upgrade.sql
npx wrangler d1 migrations list DB --remote
npx wrangler d1 execute DB --remote --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
```

| 迁移文件 | 作用 |
| --- | --- |
| 0001_init.sql | 账号、会话、直播源、播放租约、设置和审计 |
| 0002_sync.sql | 账号同步记录与删除标记 |
| 0003_health.sql | 线路统计、停用的点播接口 |
| 0004_remote.sql | 设备配对和短期遥控指令 |
| 0005_ai.sql | AI 助手每日配额与 token 统计（不含聊天正文） |
| 0006_preferences.sql | 全局直播线路/点播片源播放偏好 |
| 0007_integrations.sql | AI 供应商配置（`ai_providers`）；TMDB 密文与当前 AI 供应商指针（`settings`） |

迁移记录和实际表结构应一起检查。曾直接执行 SQL 的站点可能未登记 Wrangler 迁移历史。**已有 users 等基础表时切勿重跑 0001。** 迁移历史一致时使用 `npm run db:migrate:remote`。若历史不一致，核实缺失的表和索引后逐个补齐所需增量，例如仅缺遥控表时执行下列命令。

```sh
npx wrangler d1 execute DB --remote --file=migrations/0004_remote.sql
```

完成类型检查、测试和构建后再发布。若新版异常，在 Pages 部署记录中回滚至上一个可用版本。代码回滚不会恢复 D1，新增表可先保留。数据库恢复会覆盖恢复点之后的变更，操作前另存当前数据并核对恢复时间。

2.5 需要应用 `0007_integrations.sql`；从 2.4 升级时，`0006_preferences.sql` 已在上一版应用。更早版本升级还需依次补齐 `0005_ai.sql`、`0006_preferences.sql`。2.5 还需要为 Pages 项目添加新的 `CONFIG_SECRET` secret（至少 24 个字符，不同于 `ENCRYPTION_SECRET`），并重新部署使其生效；否则在管理员后台保存 AI/TMDB 配置会返回 503。旧版 `TMDB_*` / `DEEPSEEK_*` secrets 仍可作为兼容回退保留，但推荐升级后在「AI 与 TMDB」页签重新保存凭据。

2.7 不新增迁移；新增点播接口随代码重新部署即可生效。A/B D1 中的 3 个新直播源是本轮添加的运行时数据（不是 schema 迁移）：自部署到其他站点时，可在 `/admin` →「视频源」用 2.7 发布说明中的远程地址重新预览、保存并启用；它们不会自动出现在新部署中。

## 维护与验证

- `src/worker/` 包含路由、会话、媒体代理和片源处理逻辑。前端位于 `public/`。数据库结构在 `migrations/`，单元测试在 `tests/unit/`。
- 修改 `src/data/default-source.m3u` 后运行 `npm run default:generate`。已有数据库中的直播源可通过后台维护。更换 hls.js 版本后运行 `npm run vendor:sync`。
- PWA：修改 `public/` 的静态资源或修好新版本后，同步递增 `public/sw.js` 中的 `PWA_VERSION`。本地调试如被旧 Service Worker 缓存，可在浏览器 DevTools → Application → Service Workers 中更新/注销后刷新。
- `npm run typecheck`、`npm test` 和 `npm run build:pages` 分别检查类型、运行测试和生成发布目录。仅在全新、可丢弃的测试数据库上运行 `npm run smoke`，该脚本会创建账号和测试数据。
- AI 配额在 `migrations/0005_ai.sql` 的 `ai_usage` 表；每账号 20 次/日、全局 200 次/日（Asia/Shanghai）。AI 供应商在 `migrations/0007_integrations.sql` 的 `ai_providers` 表；TMDB 密文与当前 AI 供应商指针在 `settings` 表。管理员保存的凭据由 `CONFIG_SECRET` 派生密钥以 AES-GCM 加密，明文不会返回前端或写入审计；`CONFIG_SECRET` 只放在 `.dev.vars` 或 Pages secrets，不要提交到仓库。轮换或丢失后已存凭据无法解密，需在管理员页签重新保存；共享同一个 D1 的部署必须使用相同的 `CONFIG_SECRET`，独立部署各自生成随机值。旧版环境变量仅作兼容回退。
- 全局播放源偏好保存在 `0006_preferences.sql` 的 `source_preferences` 表（无用户字段）；播放成功后才会写入，失败不会覆盖。点播分片预取仅使用当前播放租约，不额外占用并发槽，但预取已经发出的媒体请求仍按正常规则计入当日流量预算。
- 若某一频道不可用，先检查其他线路及后台「线路健康」。大范围失败时检查代理开关、每日预算、并发数、D1 绑定、密钥和 Cloudflare 请求配额。
- 外部片源会变化，使用前请确认播放授权和服务条款。源文件含上游地址，数据库导出含个人数据和加密凭据，均应妥善保管；不要把自己的 D1 备份或 `.dev.vars` 分享或提交到公开仓库。分享代码前请检查项目标识、播放列表和私有地址。
