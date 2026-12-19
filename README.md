# MyTV Cloudflare Live

私人使用的直播电视 Web 应用：Cloudflare Pages（`_worker.js` 高级模式 +
Pages 静态资产）提供单页前端、认证、管理、签名播放和 HLS 同源代理，D1 保存
用户、会话、直播源和限额设置。v1 只做直播，数据模型已预留 `vod` 类型和 adapter 字段。

生产站点：<https://mytv-live.pages.dev>（`*.pages.dev` 在本次测试网络中可直连，
不依赖 VPN）。旧 Worker 部署保留为回退/兼容入口。

> 这是个人自用项目，不提供公开注册。第三方直播源可能涉及版权/条款问题；
> 请保持私人访问，不要公开分享或商用。

![直播页：CCTV-1 播放中](docs/screenshots/live-playing.png)

## 给分析 Agent 的快照摘要（2026-12-20）

- 当前生产地址：<https://mytv-live.pages.dev>（Cloudflare Pages 项目 `mytv-live`）；
  最近生产部署 `500f4a52-03c0-41c2-85ac-cd82d0e6825a`。
- 这是一个可直接阅读/测试的源码快照；`npm install` 后可运行 typecheck、单测、
  本地 Pages 预览与冒烟脚本。压缩包不包含 `node_modules/`、`.git/`、secrets
  或本机状态。
- 近期关键修复：PBKDF2 迭代上限 100,000；Pages `_worker.js` 迁移；主线路瞬时
  失败后回退重试一轮；token 篡改测试去 flake。
- 已知问题：**部分默认直播源在 Cloudflare 出口不可达**（如 CCTV-5+ 唯一线路、
  CCTV-7 第 2/3 条备用线路），不是登录/前端整体故障；具体证据与需要分析的
  风险见 [docs/analysis-handoff.md](docs/analysis-handoff.md)。
- 建议首先阅读：`docs/architecture.md`、`docs/deployment.md`、
  `docs/qa-acceptance.md`、`src/worker/index.ts`、`public/assets/app.js`。

## 功能

- 鼠标操作的直播页：分组、搜索、频道列表、收藏、音量、静音、全屏
- `hls.js` 直播播放，主线路失败时按顺序回退到同一频道下一条线路；
  一轮全部失败后自动回到主线路再重试一次，避免瞬时故障把玩家困在失效备用线上
- 播放地址全部走 Worker 同源签名代理：前端拿不到真实上游 URL
- HLS 主/媒体清单、分片、`EXT-X-KEY`、`EXT-X-MAP`、`EXT-X-MEDIA`、
  `EXT-X-I-FRAME-STREAM-INF` 地址重写
- 自建账号、PBKDF2-SHA256（100,000 次，Workers WebCrypto 上限）密码哈希、
  HttpOnly 会话 Cookie、CSRF 防护
- 首个管理员只能通过一次性 `SETUP_CODE` 初始化，没有默认密码
- 管理员：用户新建/启停/角色/重置密码、直播源新增/预览/启停/默认/优先级/
  刷新/替换文本、代理开关和预算设置、审计日志
- 防滥用：每用户播放租约并发限制、个人/全局每日请求预算、关闭代理开关、
  登录限速、后台角色服务端校验
- 收藏、音量等偏好保存在浏览器 `localStorage`（不跨浏览器/设备同步）
- 默认内置 431 个频道、578 条线路的精选直播源

## 架构

```text
Browser
  ├─ GET /, /assets/*  → Pages 静态资产（SPA 壳，无敏感数据）
  ├─ /api/*             → `_worker.js` API（认证/管理/目录/签发播放 token）
  └─ GET /p/<token>     → `_worker.js` HLS proxy → 上游直播 CDN
                                │
D1: users, sessions, sources, source_channels, usage_daily, playback_leases,
    settings, audit_log
```

### 关键设计

- **一张播放租约对应一个并发播放槽**。切换线路/频道时复用同一租约，不重复占额度；
  页面关闭或空闲租约失效后释放。
- **代理 token 不暴露上游 URL**：payload 含用户/会话/租约/源版本和过期时间，
  上游 URL 与请求头用 AES-GCM 加密，整个 payload 用 HMAC-SHA256 签名。
- **清单两级签名**：顶层播放 URL 建议 60 分钟，子清单/分片约 5 分钟；每次请求
  还会在 D1 校验当前 session、用户状态和租约。禁用用户/重置密码/登出会立即
  撤销 session 和租约，旧 URL 随之失效。
- **源快照与内容只在服务端**：M3U 内容在 `source_contents`，线路 URL
  （`lines_json`）只在 D1；目录 API 只返回频道元数据和 `lineKinds` 线索。
- **R2 暂缓**：v1 把源文本快照保存在 D1（应用限制 1 MiB），这符合交接文档
  “可选 R2”的范围；后续版本可以把 `source_contents` 切换到 R2。
- 静态壳和 JS 是公开的；所有用户、频道目录、源、签播和代理 API 都要求登录，
  管理 API 还在服务端逐请求校验 `role=admin`。

## 项目结构

```text
.
├── public/                      # 静态 SPA、CSS、本地 hls.js
│   ├── index.html
│   └── assets/{app.js,styles.css,vendor/hls.min.js}
├── src/
│   ├── data/
│   │   ├── default-source.m3u   # 默认 431 频道源（不进入前端静态目录）
│   │   └── default-source.ts    # 生成后的 Worker 内嵌文本
│   └── worker/
│       ├── index.ts             # Worker 路由入口
│       ├── env.ts / types.ts
│       ├── lib/                 # crypto, session, settings, playlist, token, hls...
│       └── routes/              # auth, admin-users, live, sources, playback, proxy
├── migrations/0001_init.sql     # D1 schema + 默认设置
├── tests/                       # vitest 单测 / 本地集成检查
├── scripts/                     # 默认源/依赖文件生成脚本
│   └── build-pages.mjs          # 把 src/worker 与 public 构建成 dist/pages
├── docs/
│   ├── handoff/                 # 原始交接文档
│   ├── source-audit/            # 历史选源/验证证据
│   └── architecture.md          # 实现契约
├── wrangler.jsonc               # 当前 Pages 项目配置（D1 等绑定）
├── wrangler.worker.jsonc        # 旧 Worker 回退入口的独立配置
├── dist/pages/                  # 构建产物（_worker.js + 静态资产），已忽略
└── package.json
```

## 本地开发

环境要求：Node.js 22+、npm。Cloudflare 账号不是本地开发的必要条件。

```bash
npm install
cp .dev.vars.example .dev.vars

# 为三个 secret 填入长随机值，例如：
#   openssl rand -base64 32
# .dev.vars 中的键：
# SETUP_CODE / SIGNING_SECRET / ENCRYPTION_SECRET

npm run vendor:sync
npm run default:generate
npm run db:migrate:local
npm run dev
```

访问 `http://127.0.0.1:8787/setup`，输入 `.dev.vars` 中的 `SETUP_CODE`，
创建首位管理员。之后 `/login` 登录。

说明：
- `SETUP_CODE` 只在系统还没有任何用户时有效；首位管理员创建后自动失效。
- `.dev.vars`、`.wrangler/`、`.wrangler-config/`、`.cache/`、`node_modules/`
  都被 `.gitignore` 忽略，不能提交。
- `wrangler.jsonc` 是 Cloudflare Pages 配置，`npm run dev` 会先构建
  `dist/pages/` 再运行 `wrangler pages dev`；`db:migrate:local` 使用本地 D1，
  不需要真实 Cloudflare 账号。
- 如果本机 Wrangler 报日志目录权限错误，可把 `WRANGLER_LOG_PATH` 指向
  项目内可写文件；使用隔离配置时可把 `XDG_CONFIG_HOME` 指向项目内目录。

## 部署到 Cloudflare

### 正式账号（Cloudflare Pages）

```bash
npx wrangler login
npx wrangler pages project create mytv-live --production-branch main
# 这个仓库的 wrangler.jsonc 已绑定现有 D1；全新账号请先创建 D1 并替换 database_id
npx wrangler d1 create mytv-cloudflare-live
# 把输出中的 database_id 写入 wrangler.jsonc（可加 --location apac）
npm run db:migrate:remote

npx wrangler pages secret put SETUP_CODE --project-name mytv-live
npx wrangler pages secret put SIGNING_SECRET --project-name mytv-live
npx wrangler pages secret put ENCRYPTION_SECRET --project-name mytv-live
npm run deploy
```

`npm run deploy` 执行 `build:pages`（esbuild 打包 `_worker.js` 并复制 `public/`），
再运行 `wrangler pages deploy dist/pages --project-name mytv-live --branch main --commit-dirty=true`。
生产默认域名为 <https://mytv-live.pages.dev>；本机本次实测可不用 VPN 直接打开。
如后续需要绑定自有域名，可在 Pages 项目的 Custom domains 中添加。

旧 Worker 部署配置保存在 `wrangler.worker.jsonc`，可用：

```bash
npm run deploy:worker
```

### Worker 临时预览（仅旧入口参考）

Wrangler 4.102+ 支持临时预览账号；如果要部署旧的 Worker 入口：

```bash
npx wrangler deploy --temporary --config wrangler.worker.jsonc
```

临时部署 60 分钟内有效并输出 Claim URL。用 `wrangler d1 create` 创建临时账号
的 D1 后更新 `database_id`，应用迁移、配置 secrets 并重新部署。最终用户打开
Claim URL 登录/注册 Cloudflare 即可把临时账号转正并保留部署。本文档的
`docs/deployment.md` 记录本次实际部署的 URL、Pages 绑定和测试结果。

必需 secrets：

| Secret | 用途 |
| --- | --- |
| `SETUP_CODE` | 首位管理员一次性初始化码 |
| `SIGNING_SECRET` | 播放 token 的 HMAC-SHA256 密钥 |
| `ENCRYPTION_SECRET` | 代理 URL/请求头的 AES-GCM 密钥 |

## 管理员操作

- 登录管理员后访问 `/admin`；普通用户访问会被服务端的 403 拒绝。
- 用户：新建用户（普通/管理员）、启用/禁用、修改角色、重置密码。禁用/重置/
  角色变化会撤销目标用户的 session 和播放租约。
- 直播源：添加 URL、粘贴文本或上传 M3U/TXT 文件；先预览解析结果（频道数、
  线路数、分组、告警），确认后保存并启用；可改名、调整优先级、启用/禁用、
  设为默认、远程刷新、替换文本内容。每次内容变更会保存新版本。
- 设置：关闭代理、调整每用户并播上限（1–10）、个人/全局每日请求上限；
  查看当天请求和活跃租约。达到预算时 API 返回可读的 429 错误。
- 审计：查看最近管理员操作。
- “点播（即将上线）”仅占位；v1 不创建/播放 VOD。

![管理后台：设置与用量](docs/screenshots/admin-settings.png)

## 测试与验证

```bash
npm run typecheck
npm test
```

本地 Pages 预览启动且数据库为空时，还可跑完整的 HTTP 冒烟：

```bash
npm run smoke
# 对远端空库：
# SMOKE_BASE_URL=https://mytv-live.pages.dev SMOKE_SETUP_CODE=... SMOKE_ADMIN_PASSWORD=... npm run smoke
```

`smoke` 覆盖：首次 setup、登录/错误密码/角色校验、431 频道目录、CSRF、签名与
防篡改、Pages `_worker.js` 经手播放列表/分片（CCTV-1、CCTV-5、CCTV-13、
CCTV-4；本地额外验证过湖南卫视与海南备用线路）、租约复用与并发限制、日预算、代理总开关、用户禁用/重置
密码撤销会话、源预览/添加/默认切换/禁用、设置/审计/登出。

完整的手工验收清单见 `docs/handoff/Cloudflare网页版-v1-交接.md` 第 9 节。

## 已知限制

- 浏览器只稳定支持 HLS（H.264/AAC 最佳）。部分 H.265、AC3、MP2 或非 HLS
  progressive 线路可能无法播放；前端会给出明确错误，不会假装支持。
- 公开直播源会失效或换域名。管理员通过源管理刷新/新增；默认源是导入时的快照。
- 收藏/音量/上次频道只存在当前浏览器的 `localStorage`；Mac 与 Windows 不同步，
  清除站点数据会丢失。
- Cloudflare 的出口 IP/地区可能被某些上游 403 或限速；需线上实测。视频分片
  经过 Worker 会占用请求预算：4–6 秒分片约 1,200–1,800 请求/小时/观看者，
  2 秒分片约 3,600 请求/小时/观看者。默认每日预算为全局 90,000、个人 50,000。
- 当前默认源中的 `CCTV-5+` 只有一条 `38.75.136.137:98` 上游，Cloudflare
  出口访问该线路失败（返回 502），而 CCTV-1/CCTV-5 等频道实测可播；
  可在管理员源管理中添加其它 CCTV-5+ 来源作为回退。
- v1 的日请求计数使用 D1，会对每个代理请求读写一次；适合私人小规模使用，
  大并发/多用户需要切到 Durable Object 或重做计数聚合。
- v1 暂不实现 R2 快照、转码、公开注册、跨设备同步。

## 相关文档

- [分析交接（给其他 Agent）](docs/analysis-handoff.md)
- [实现契约与 API](docs/architecture.md)
- [部署记录与 Cloudflare 访问状态](docs/deployment.md)
- [QA / 验收记录](docs/qa-acceptance.md)
- [原交接目标](docs/handoff/Cloudflare网页版-v1-交接.md)
- [选源与电视端验证报告](docs/source-audit/验证报告.md)
