# MyTV 2.3

面向电脑和手机浏览器的私人直播与点播应用，支持 TMDB 影视资料、站内 DeepSeek AI 助手和 PWA 安装。Cloudflare Pages 托管静态页面和同源 Worker，D1 保存账号、播放配置及个人片库。前端使用原生 JavaScript 和 hls.js。

| 使用目的 | 入口 |
| --- | --- |
| 观看直播、查节目单 | `/live` |
| 搜片、追剧、管理收藏 | `/vod` |
| TMDB 影视资料 | 影片详情页内自动展示（需要配置 TMDB 凭据） |
| 站内 AI 助手 | 登录后顶栏「AI 助手」 |
| 配对手机和电脑 | 登录后选择顶部「遥控」 |
| 管理用户、片源、线路健康及预算 | `/admin`，限管理员 |
| 首次创建管理员、日常登录 | `/setup`、`/login` |

**已有站点请先读[升级与回滚](#升级与回滚)。** 本包包含项目源码和数据库结构。生产账号、观看记录、收藏、Cloudflare 密钥及 D1 数据备份均未随包分发。仅下载或解压不会改变线上服务。

## 2.3 更新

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
- 输入频道编号选台，按 `+` 或 `-` 切台，按 `Q` 返回上次频道。支持排序、收藏分组和最近观看。旧版未标注账号的收藏需在原浏览器中选择「导入本机旧收藏」，确认归属。
- 选台后打开「节目单」，查看昨天、今天、明天的节目。时间按北京时间显示。预约会同步到账号，开播前约一分钟在可见网页内提醒，关闭网页后不推送。节目数据来自央视网和 112114，覆盖范围有限。栏目往期链接可能指向栏目合集。
- 「＋ 分屏」可同时显示 2 至 4 路。每路单独占用播放并发名额和流量。若无法增加画面，检查管理后台的并发限制。时移范围取决于直播流提供的可定位时间窗口。

### 点播与账号同步

- 爱奇资源、魔都资源、百度资源、红牛资源、iKun 五个接口参与聚合。管理员可在「线路健康」启停接口，并查看实际播放成功率与首帧耗时。
- 按题材、年份、地区、演员、导演、片源和评分筛选。筛选与榜单基于当前载入的数据，评分、预告片和演职员信息取决于来源。推荐参考个人历史和收藏：推荐页会根据当前账号展示追剧、今日更新、本周热门、高分精选、因为你看过《…》和猜你喜欢，仅在有足够片源数据时显示。
- 影片详情中可选集、换源、收藏到多个分组。删除分组会保留影片。「追剧」显示近七天的片源更新和未看集数。下一集预热只获取播放信息。
- 同一账号可跨设备同步历史、播放进度、收藏、分组、搜索记录和线路偏好。断网时先保存到本地，恢复后补传。同一记录多端修改时以较新的编辑为准。清除浏览器数据前请先联网完成同步。
- 旧版按账号保存的点播历史会在使用原浏览器进入点播时迁移。切换域名后无法直接读取旧域名的本地存储。

### 播放器与手机遥控

「播放设置」可调整画面比例、定时暂停、查看缓冲与带宽，或导入 UTF-8 编码的 SRT、VTT 字幕。清晰度和音轨切换需要片源支持。画中画、投屏取决于浏览器和接收设备。手机手势默认关闭，开启后左侧上下滑动调画面亮度，右侧调音量，点播时可横滑定位、长按加速。

1. 电脑与手机登录同一站点的同一账号。电脑打开「遥控」，选择「在这台电脑上生成配对码」。
2. 手机打开「遥控」，在三分钟内输入六位一次性配对码，选择「连接电脑」。
3. 手机可暂停、调音量、前后跳转 15 秒、换台或换集，也可搜索频道和影片发送到电脑。浏览器限制自动播放时，请先在电脑上手动播放一次。
4. 电脑页面需保持打开。每个账号同时保留一组配对，连接最长两小时。刷新页面或选择「断开连接」后需重新配对。接收端会定期查询指令，使用结束后建议断开。

### TMDB 影视资料与 AI 助手

- 打开影片详情时，若 Worker 已配置 TMDB 凭据，会异步补充 TMDB 资料；TMDB 不可用、无匹配或未配置时静默回退到原有片源资料。TMDB 的“相似作品”只是站内搜索入口，能否播放仍取决于站内片源。
- 「AI 助手」需要登录，使用 DeepSeek 官方 API。它只能依据 MyTV 当前真实功能和当前账号自己的同步记录回答；越界请求会得到固定的边界说明。AI 不会操作播放器、不会改账号/收藏/设置，也不会访问其他账号或外部工具。
- AI 回答可能不准确；页面上有“仅回答 MyTV 相关问题”的说明。每账号每日与全局配额用尽时会返回可重试提示。

### 安装为应用（PWA）

- 在支持 `beforeinstallprompt` 的浏览器（桌面 Chrome/Edge、Android Chrome 等）登录后，顶栏会出现「安装应用」；也可使用浏览器地址栏的安装入口。安装后从桌面或应用列表启动，会以独立窗口显示。
- iOS Safari 没有安装提示事件，可在「分享 → 添加到主屏幕」手动添加；本版不显示无效的 iOS 专用按钮。
- 离线仅可打开静态应用壳；登录、直播/点播、收藏同步仍需要网络。Service Worker 不缓存账号数据和媒体内容。
- 发布新前端时同步修改 `public/sw.js` 的 `PWA_VERSION`，新的 Service Worker 才会替换旧缓存。看到「新版本可用」提示时点击「刷新」即可切换；正在播放时不会自动刷新。

## 本地开发

建议使用 Node.js 24、npm 和项目锁定的 Wrangler。以下命令在解压后的项目根目录执行。Windows 用户可用文件管理器复制配置模板。

```sh
npm ci
cp .dev.vars.example .dev.vars
```

编辑本地 `.dev.vars`，把前三个必需值替换为独立的随机值（可运行三次 `openssl rand -hex 32`）。TMDB 与 DeepSeek 是可选项：不填时对应功能自动隐藏/降级，不影响本地直播和点播。不要提交或公开这些值。

| 变量 | 用途 |
| --- | --- |
| SETUP_CODE | 空库首次创建管理员时的初始化码 |
| SIGNING_SECRET | 签发与验证临时播放凭据 |
| ENCRYPTION_SECRET | 加密代理中的上游地址与请求头 |
| TMDB_READ_ACCESS_TOKEN（可选） | TMDB v4 Read Access Token，用于高清影视资料 |
| TMDB_API_KEY（可选） | TMDB v3 API key，作为 v4 token 缺失时的回退 |
| DEEPSEEK_API_KEY（可选） | DeepSeek 官方 API key，仅 Worker 服务端调用 |
| DEEPSEEK_MODEL（可选） | 默认 `deepseek-chat`；也可显式使用账号可用的模型 |

```sh
npm run db:migrate:local
npm run dev
```

访问 <http://127.0.0.1:8787/setup>，输入初始化码并创建管理员。已有账号时使用 `/login`。本地 D1 与线上 D1 相互独立。前端代码修改后需重新构建并重启开发服务。

## 新建 Cloudflare Pages 站点

1. 运行 `npx wrangler login` 和 `npx wrangler whoami`，核对目标账号。
2. 新项目可运行以下命令。将示例项目名和数据库名替换为自己的名称。

```sh
npx wrangler pages project create mytv-live --production-branch main
npx wrangler d1 create mytv-cloudflare-live
```

3. 修改 `wrangler.jsonc` 中的 `name`、`database_name` 和 `database_id`，保留绑定名 `DB`。随包配置沿用原项目标识，部署到其他账号时必须替换。若更改 Pages 项目名，同时调整下列命令及 `package.json` 的 deploy 脚本。
4. 初始化新数据库，按提示单独输入三个生产环境密钥，完成验证并发布。

```sh
npm run db:migrate:remote
npx wrangler pages secret put SETUP_CODE --project-name mytv-live
npx wrangler pages secret put SIGNING_SECRET --project-name mytv-live
npx wrangler pages secret put ENCRYPTION_SECRET --project-name mytv-live
# 可选（启用 TMDB 资料 / AI 助手）
npx wrangler pages secret put TMDB_READ_ACCESS_TOKEN --project-name mytv-live
npx wrangler pages secret put TMDB_API_KEY --project-name mytv-live
npx wrangler pages secret put DEEPSEEK_API_KEY --project-name mytv-live
npm run typecheck
npm test
npm run deploy
```

5. 在 Pages 的生产环境配置中确认 D1 绑定 `DB` 指向目标库。使用新域名访问 `/setup` 创建管理员，完成后测试登录、直播、点播和收藏同步。初始化完成后可移除 SETUP_CODE。

`npm run deploy` 会重新构建并发布到 main。仅构建可运行 `npm run build:pages`，输出为 `dist/pages/`，包含 `_worker.js` 与 `_headers`。只上传 public 目录会缺少接口和媒体代理。独立 Worker 配置仅供维护旧部署，Pages 无需另发 Worker。

## 升级与回滚

**原站已经运行 2.3，保存此包无需再次部署。** 延用原 D1 和密钥才能保留现有账号与数据。升级前保留上一个 Pages 部署版本，并先备份数据库。将导出文件保存在项目和静态目录之外。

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

迁移记录和实际表结构应一起检查。曾直接执行 SQL 的站点可能未登记 Wrangler 迁移历史。**已有 users 等基础表时切勿重跑 0001。** 迁移历史一致时使用 `npm run db:migrate:remote`。若历史不一致，核实缺失的表和索引后逐个补齐所需增量，例如仅缺遥控表时执行下列命令。

```sh
npx wrangler d1 execute DB --remote --file=migrations/0004_remote.sql
```

完成类型检查、测试和构建后再发布。若新版异常，在 Pages 部署记录中回滚至上一个可用版本。代码回滚不会恢复 D1，新增表可先保留。数据库恢复会覆盖恢复点之后的变更，操作前另存当前数据并核对恢复时间。

2.3 需要应用 `0005_ai.sql`（AI 配额表）；其余沿用 `0001`–`0004`。TMDB 与 AI 的功能开关是可选 secrets，没有这些 secrets 时应用照常启动。

## 维护与验证

- `src/worker/` 包含路由、会话、媒体代理和片源处理逻辑。前端位于 `public/`。数据库结构在 `migrations/`，单元测试在 `tests/unit/`。
- 修改 `src/data/default-source.m3u` 后运行 `npm run default:generate`。已有数据库中的直播源可通过后台维护。更换 hls.js 版本后运行 `npm run vendor:sync`。
- PWA：修改 `public/` 的静态资源或修好新版本后，同步递增 `public/sw.js` 中的 `PWA_VERSION`。本地调试如被旧 Service Worker 缓存，可在浏览器 DevTools → Application → Service Workers 中更新/注销后刷新。
- `npm run typecheck`、`npm test` 和 `npm run build:pages` 分别检查类型、运行测试和生成发布目录。仅在全新、可丢弃的测试数据库上运行 `npm run smoke`，该脚本会创建账号和测试数据。
- AI 配额在 `migrations/0005_ai.sql` 的 `ai_usage` 表；每账号 20 次/日、全局 200 次/日（Asia/Shanghai）。TMDB/AI 的密钥只放在 `.dev.vars` 或 Pages secrets，不要提交或写进数据库。
- 若某一频道不可用，先检查其他线路及后台「线路健康」。大范围失败时检查代理开关、每日预算、并发数、D1 绑定、密钥和 Cloudflare 请求配额。
- 外部片源会变化，使用前请确认播放授权和服务条款。源文件含上游地址，数据库导出含个人数据，均应妥善保管。分享代码前请检查项目标识、播放列表和私有地址。
