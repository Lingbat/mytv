# MyTV 自部署与初始化指南

这份指南面向第一次接触 MyTV 的朋友：从一个 GitHub 仓库开始，把 **MyTV 0.9.0** 部署到 **你自己的 Cloudflare 账号**，并完成管理员、TMDB、AI 助手和视频源的初始化。

- 上游仓库：<https://github.com/Lingbat/mytv>。请 **Fork** 到自己的 GitHub 账号再部署；不要直接向上游仓库提交密钥或数据库配置。
- 你需要有自己的 GitHub 与 Cloudflare 账号，以及一台装有 Node.js 24、npm 和 Git 的电脑（只做 Git 集成部署时，本地终端主要用于 D1 迁移）。
- MyTV **需要联网**：首次部署、登录、跨设备同步、直播/点播、TMDB 资料和 AI 助手都依赖网络。PWA 离线时只能打开应用壳，不能观看或同步。
- 仓库是公开的。Fork 后请使用 **自己的 D1 数据库、Pages 项目和密钥**；不要把 `.dev.vars`、真实的 API Key、TMDB 凭据、初始管理员口令或自己的 D1 备份提交、公开或分享给别人。
- 下文用反引号包住的 `<...>` 表示需要替换成你自己的值。不要原样复制尖括号里的内容。

整体数据流：

```text
浏览器 ──> https://<你的 Pages 项目>.pages.dev
              └─ Cloudflare Pages：静态前端 + 同源 Worker（_worker.js）
                    ├─ D1（绑定名 DB）：账号、收藏、源配置、加密后的管理员凭据
                    ├─ TMDB API（可选）
                    └─ 你配置的 AI 服务（可选）
```

部署顺序很重要，推荐按下面的顺序执行：

> 创建 D1 → 修改 `wrangler.jsonc` 为自己的资源 → 创建 Pages 项目并连接 GitHub → 设置 secrets/环境变量、确认 D1 绑定 → 应用迁移 `0001`–`0011` → 重新部署 → 访问 `/setup` 创建管理员 → 登录 `/admin` →「AI 与 TMDB」页签配置凭据。

---

## 1. Fork 并准备本地仓库

1. 打开上游仓库 <https://github.com/Lingbat/mytv>，点击 **Fork**，创建到自己的 GitHub 账号下（得到 `https://github.com/<你的用户名>/mytv`）。
2. 克隆自己的 Fork，并安装依赖：

   ```sh
   git clone https://github.com/<你的用户名>/mytv.git
   cd mytv
   npm ci
   ```

3. 确认本机 Node 版本为 24；Cloudflare 构建也会通过 `NODE_VERSION=24` 固定使用 24：

   ```sh
   node --version
   ```

之后的 `npx wrangler ...` 命令都在这个仓库根目录执行。Wrangler 已锁定在项目的开发依赖中，`npm ci` 之后无需全局安装。

> 如果你不准备使用 GitHub 集成，也可以跳过第 4 步，改用文末的[可选：本地 Direct Upload 部署](#可选本地-direct-upload-部署)。但 D1、`wrangler.jsonc`、secrets 和迁移的准备工作相同。

---

## 2. 创建自己的 D1 数据库

先登录并核对 Cloudflare 账号，再创建 D1：

```sh
npx wrangler login
npx wrangler whoami
npx wrangler d1 create mytv-db
```

- `npx wrangler login` 会打开浏览器授权；请确认登录的是 **你自己的** Cloudflare 账号。`whoami` 用来核对账号。
- 数据库名 `mytv-db` 只是示例，可以换成你喜欢的名字。
- 命令输出里会给出 `database_name` 和 `database_id`。请复制 `database_id`，下一步写入 `wrangler.jsonc`。不要把真实 ID 写进公开教程或提交给上游。

也可以在 Cloudflare 控制台操作：**Storage & Databases → D1 SQL Database → Create**，创建后在该数据库的详情里找到 Database ID。控制台入口名称可能随版本略有变化，认准 D1 即可。

> 这个 D1 是全新的空库；**不要**把 `wrangler.jsonc` 里的 `database_id` 留成上游示例的值。别人的 D1 你无权绑定，构建或运行会失败。

---

## 3. 修改 `wrangler.jsonc` 为自己的资源

打开自己 Fork 里的 `wrangler.jsonc`，只改与自身资源相关的值：

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "<你的 Pages 项目名>",
  "pages_build_output_dir": "./dist/pages",
  "compatibility_date": "2026-12-19",
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "<你的 D1 名称>",
      "database_id": "<你的 D1 database_id>",
      "migrations_dir": "migrations"
    }
  ]
}
```

要点：

- `name` 改成你将在 Cloudflare Pages 使用的项目名（下文以 `<your-pages-project>` 代称）。
- `database_name`、`database_id` 改成上一步属于你自己的 D1。
- **`binding` 必须保持为 `DB`**，不要改成其它名字；Worker 代码通过这个绑定访问数据库。
- `compatibility_date`、`pages_build_output_dir`、`migrations_dir` 等其它字段保持仓库值，不要删除 `migrations_dir`。
- 修改后提交并推送到自己的 GitHub 仓库：

  ```sh
  git add wrangler.jsonc
  git commit -m "chore: use my Cloudflare Pages project and D1"
  git push
  ```

> `npm run deploy` 脚本里写死了示例项目名 `mytv-live`。Git 集成由 Dashboard 的构建命令触发，不经过这个脚本，但项目名仍应与 Dashboard 一致；使用本地 Direct Upload 时，请换成 `npx wrangler pages deploy ... --project-name <your-pages-project>` 或相应调整脚本。

---

## 4. 创建 Cloudflare Pages 项目并连接 GitHub（Git 集成）

1. 打开 Cloudflare 控制台，进入 **Workers & Pages**（部分版本显示为 **Compute → Workers & Pages**）→ **Create** → **Pages** → **Connect to Git**（或 “Import an existing Git repository”）。
2. 按提示授权 Cloudflare 访问 GitHub，并只选择你自己的那个 MyTV Fork。
3. 项目名填 `<your-pages-project>`（与 `wrangler.jsonc` 的 `name` 一致），生产分支选 `main`。
4. 构建设置填写：

   | 设置项 | 值 |
   | --- | --- |
   | Framework preset（框架预设） | `None` |
   | Build command（构建命令） | `npm run build:pages` |
   | Build output directory（输出目录） | `dist/pages` |
   | Root directory（根目录） | 留空（仓库根目录） |

5. 在环境变量/高级设置里或创建后，为 **Production** 环境添加普通变量 `NODE_VERSION=24`，让构建使用 Node.js 24。若首次构建提示 Node 版本过低，补上这个变量后重新部署即可。
6. 保存并部署。Cloudflare 会立即触发首次构建；只打包，不需要运行时 secrets。此时页面还不能完成初始化，这是正常的，继续后面的步骤。

相关说明：

- 构建产物是 `dist/pages/`（其中包含 `_worker.js` 和 `_headers`）。**不要**把输出目录改成 `public`；只上传 `public` 会缺少接口和媒体代理。
- 修改环境变量、secret 或 D1 绑定后，需要 **重新部署**（Deployments 里 Retry deployment，或向 `main` 推送新提交）才会作用到线上部署。
- 如果你会启用 Preview 部署（例如 PR 预览），请为 Preview 环境另配测试用 D1/secrets；不要把 Preview 误指向正式数据库。不使用 Preview 时可以忽略。
- 上游仓库里还有 `wrangler.worker.jsonc`，那是维护旧独立 Worker 部署用的；Pages 站点不需要它，也不要运行 `deploy:worker`。

---

## 5. 设置环境变量、secrets 与 D1 绑定

### 5.1 生成四个运行时 secret

在本地终端分别生成四个独立随机值，**不要重复使用同一个值**。推荐运行四次：

```sh
openssl rand -hex 32
```

- `SETUP_CODE`：首次在 `/setup` 创建管理员时使用的一次性初始化码，可以取一次随机值。
- `SIGNING_SECRET`：签发/验证临时播放凭据。
- `ENCRYPTION_SECRET`：加密代理中的上游地址与请求头。
- `CONFIG_SECRET`：2.5 新增，用于加密管理员在后台保存的 AI/TMDB 凭据。**至少 24 个字符的随机值，必须与 `ENCRYPTION_SECRET` 不同。**

没有 `openssl` 时，也可以用密码管理器或其它密码学安全随机源生成等价的随机值。不要使用 `123456`、项目名或示例占位值。

### 5.2 在 Cloudflare Pages 中设置

**控制台方式**：进入你的 Pages 项目 → **Settings → Variables and Secrets**（不同版本可能在 Settings 下叫 “Environment variables”）→ 选择 **Production**：

- 普通变量（Plain text）：`NODE_VERSION` = `24`（供构建使用）。
- Secret（加密类型）：新增以下四个：

  | 名称 | 必需 | 用途与说明 |
  | --- | --- | --- |
  | `SETUP_CODE` | 是（首次初始化） | `/setup` 创建第一个管理员时输入。创建完成后可删除或停用。 |
  | `SIGNING_SECRET` | 是 | 随机长字符串，用于签名与校验临时播放凭据。 |
  | `ENCRYPTION_SECRET` | 是 | 独立随机长字符串，用于加密代理中的上游地址与请求头。 |
  | `CONFIG_SECRET` | 是（要使用管理员 AI/TMDB 配置时） | 独立随机字符串，**至少 24 个字符**；加密管理员保存的 AI/TMDB 凭据。不能与 `ENCRYPTION_SECRET` 相同。 |

**命令行方式**（可选，值按提示输入；用你自己的项目名）：

```sh
npx wrangler pages secret put SETUP_CODE --project-name <your-pages-project>
npx wrangler pages secret put SIGNING_SECRET --project-name <your-pages-project>
npx wrangler pages secret put ENCRYPTION_SECRET --project-name <your-pages-project>
npx wrangler pages secret put CONFIG_SECRET --project-name <your-pages-project>
```

命令行设置后，同样需要确认 Production 环境已获得这些值；然后继续做 D1 迁移并重新部署。

**不要**在 Pages secrets 里配置 AI 或 TMDB 的 API Key。新部署请把这两类凭据保存到管理员后台的「AI 与 TMDB」页签。仓库仍兼容以下 **旧版环境变量回退（可选）**，但仅用于旧部署兼容，不是新部署的推荐方式，也不要写进仓库：

| 旧版变量（可选） | 说明 |
| --- | --- |
| `TMDB_READ_ACCESS_TOKEN` | 旧版 TMDB v4 Read Access Token 回退；没有管理员 TMDB 配置时生效。 |
| `TMDB_API_KEY` | 旧版 TMDB v3 API Key 回退；没有管理员 TMDB 配置时生效。 |
| `DEEPSEEK_API_KEY` | 旧版 DeepSeek 官方 API Key 回退；没有管理员 AI 供应商配置时生效。 |
| `DEEPSEEK_MODEL` | 旧版模型名，默认 `deepseek-chat`。 |

`.dev.vars` 只用于本地开发（`npm run dev` / `wrangler pages dev`），**不会**上传到线上。Cloudflare 上的运行时配置必须通过 Pages 的 Variables and Secrets 设置。

### 5.3 确认 D1 绑定名为 `DB`

代码通过 `env.DB` 使用数据库，所以绑定名必须是 **`DB`**。

- Git 集成构建会读取仓库根目录 `wrangler.jsonc` 的 `d1_databases` 声明；请进入 Pages 项目 → **Settings → Bindings**（部分版本在 Functions 下），确认存在变量名为 `DB` 的 D1 binding，并指向你自己的 D1。
- 如果这里没有 `DB`，请添加一个 **D1 database binding**，变量名填 `DB`，选择你在第 2 步创建的数据库。Direct Upload 或未使用 `wrangler.jsonc` 绑定时尤其要手动确认。
- 如果控制台也手工添加了绑定，请确认它与 `wrangler.jsonc` 指向同一个数据库，避免两处配置了不同的库。
- 绑定、环境变量或 secret 变更后都要重新部署才会生效。详细排障见[常见故障](#常见故障排查)。

---

## 6. 应用 D1 迁移（`0001`–`0011`）

在你的本地仓库根目录（且 `wrangler.jsonc` 已指向自己的 D1）执行：

```sh
npx wrangler whoami
npx wrangler d1 migrations list DB --remote
npm run db:migrate:remote
npx wrangler d1 migrations list DB --remote
```

- `npm run db:migrate:remote` 等价于 `wrangler d1 migrations apply DB --remote`，会按顺序应用 `migrations/0001_init.sql` 到 `migrations/0011_hpp.sql`。
- 最后一条 `migrations list` 应显示没有待应用的迁移。也可以查看迁移输出确认 `0011_hpp.sql` 已应用。
- 迁移需要访问远程 D1，必须在能读取你 `wrangler.jsonc` 的本地仓库中运行，且 Wrangler 登录的是同一个 Cloudflare 账号。
- `npm run db:migrate:local` 只作用于本地模拟 D1，不会改动线上数据库；不要把本地迁移当成远程迁移。

迁移内容速览：

| 迁移 | 作用 |
| --- | --- |
| `0001_init.sql` | 账号、会话、直播源、播放租约、设置和审计 |
| `0002_sync.sql` | 账号同步记录与删除标记 |
| `0003_health.sql` | 线路统计、停用的点播接口 |
| `0004_remote.sql` | 设备配对和短期遥控指令 |
| `0005_ai.sql` | AI 助手每日配额与 token 统计 |
| `0006_preferences.sql` | 全局直播线路/点播片源播放偏好 |
| `0007_integrations.sql` | `ai_providers` 表；TMDB 密文与当前 AI 供应商指针写入 `settings` |
| `0008_vod_sources.sql` | `vod_sources` 动态点播源注册表和普通分级约束 |
| `0009_privacy.sql` | PIN 与隐私专区授权 |
| `0010_subscriptions.sql` | 订阅快照和版本 |
| `0011_hpp.sql` | HPP 插件及请求限流 |

> **全新空库**直接应用全部迁移即可。如果 D1 里已经有表或迁移历史不一致，**不要重跑 `0001_init.sql`**，先看[迁移历史不一致](#迁移历史不一致d1-已有表却提示未迁移)。升级已有站点前也请先备份。

### 静态资源与 `_routes.json`

仓库自带 `public/_routes.json`，构建后位于 `dist/pages/_routes.json`：`include` 为 `/*`，并排除 `/assets/*`、`/icons/*`、`/examples/*`、`/plugins/*`、`/favicon.svg`、`/site.webmanifest`、`/sw.js`、`/quickjs-LICENSE.txt`。这样 `/`、`/live`、`/vod`、`/admin` 等 HTML/SPA 导航会进入 `_worker.js`，用于按当前启用的 strict-direct 来源把精确 HTTPS 媒体主机注入运行时 CSP；静态脚本、样式、图标和示例媒体仍由 Cloudflare Pages 直接提供，不触发 Functions。完整 HTML 页面导航会计入 Pages Functions 请求，客户端 SPA 内切换不会额外触发；请把它计入 Workers Free 的每日 100,000 次额度。`/api/*` 中包含登录、同步、AI 和 TMDB 图片代理，仍会消耗额度；应用内“今日代理请求”只统计 `/p/*`。

Cloudflare Workers Free 的 100,000 次/日是**整个 Cloudflare 账号合计**的 Workers + Pages Functions 请求（UTC 零点重置），不是每个站点各 10 万；静态资源（不计入 Functions 的请求）免费且不限量。若要多站点合计超过 10 万，需要升级 Workers Paid 或拆分账号。仓库里的 A/B 两站当前各分配 55,000 与 44,000 的应用内 `/p/*` 日预算，仅作为示例，自部署请按需要调整。

### 进阶：同一仓库部署两套 Pages（A/B）

上游仓库的 A（mytv-live）从 `main` 发布，使用根目录 `wrangler.jsonc` 和 D1 `mytv-cloudflare-live`，通过 GitHub Actions 直接部署；B（mytv-beta）从 `dev` 发布，使用 `wrangler.beta.jsonc` 和独立 D1 `mytv-cloudflare-beta`，Cloudflare Pages Git 项目的构建命令设为 `npm run build:pages:beta`（`scripts/prepare-beta-build.mjs` 仅在 Pages 的 dev 构建中切换到 beta 配置）。给 B 重新部署时会保持 B 的 D1，不会被根配置改回 A 的库。**这两份 D1/项目配置是上游站点的示例，自部署者请换成自己的资源和密钥，并只保留/修改你需要的配置。** 两站之间的历史、账号或配置互不自动同步；若都使用管理员后台的加密凭据，记得为共享同一 D1 的部署使用相同 `CONFIG_SECRET`，独立 D1 可各自生成（若复制了 A 的密文，在更换前应先在 B 重新保存凭据）。

---

## 7. 重新部署并创建管理员

1. 在 Cloudflare Pages 的 **Deployments** 中，对最新部署执行 **Retry deployment**；或向 `main` 推送一个新提交。这样第 5 步的 secrets/变量/绑定才会进入新的生产部署。
2. 打开 `https://<your-pages-project>.pages.dev`（或你绑定的自定义域名），访问 `/setup`。
3. 输入 `SETUP_CODE`，创建第一个管理员账号与密码。初始化只能进行一次；如果页面提示已完成初始化，直接去 `/login`。
4. 登录后确认能进入管理后台（`/admin`）。
5. 确认后台可用后，可以在 Pages 的 Variables and Secrets 移除 `SETUP_CODE` 并重新部署。初始化完成后它不再用于日常登录；建议移除，减少不必要的秘密保留。

常见自定义与访问问题：

- 自定义域名在 Pages 项目的 **Custom domains** 绑定；绑定后仍需通过 HTTPS 访问。切换域名不会迁移浏览器本地数据，需要重新登录。
- 如果页面仍在提示初始化或出现 D1 相关错误，回到第 5、6 步核对绑定与迁移；不要反复访问 `/setup` 试图修数据库。

---

## 8. 管理员后台：配置 AI 与 TMDB

以管理员登录，进入 `/admin`，打开 **「AI 与 TMDB」** 页签。它会显示集成配置状态；保存操作需要 `CONFIG_SECRET` 已生效，否则会收到 503（`CONFIG_SECRET` 缺失或过短）。**先完成第 5、7 步，再保存凭据。**

这里没有单独的“测试连接”按钮或接口，保存后请直接打开影片详情或向 AI 助手提问来验证。新部署的 API Key 只在这个管理员页签填写；**不要**写进 `.dev.vars`、`wrangler.jsonc`、代码或 GitHub。旧版环境变量回退仅用于兼容，见[第 5.2 节](#52-在-cloudflare-pages-中设置)。

### 8.1 配置 TMDB（影视资料与演员检索）

1. 登录你的 TMDB 账号，打开 <https://www.themoviedb.org/settings/api>。
2. 按页面提示申请 **免费 API**（需要 TMDB 账号；具体表单以 TMDB 页面为准）。
3. 复制以下任意一个凭据：
   - **API Read Access Token (v4 auth)** — 推荐，填到管理员页签的 v4 Read Access Token 字段；
   - **API Key (v3 auth)** — 也可单独使用，填到 v3 API Key 字段。
4. 回到 MyTV 的 `/admin` →「AI 与 TMDB」，把凭据粘贴到对应字段并保存。
5. 验证：打开任意有片源匹配的影片详情页，稍等片刻应出现 TMDB 资料（海报、评分、简介、演员等）。TMDB 的“相似作品”和演员作品只是站内搜索入口，能否播放仍取决于站内片源；没有匹配时静默回退到原片源资料。

两者都填时优先使用 v4 Read Access Token，只需要填一个。若影片有片源但一直没有 TMDB 资料，先检查凭据是否对应正确字段、是否有多余空格/引号，以及是否被 TMDB 以 401/403 拒绝（见常见故障）。

### 8.2 配置 AI 供应商

「AI 与 TMDB」页签支持添加 **多个 OpenAI Chat Completions 兼容供应商**，每个供应商需要填写：

| 字段 | 说明 |
| --- | --- |
| 名称 | 自己辨认用的显示名，例如 `DeepSeek` 或 `OpenRouter`。 |
| Base URL | 服务地址。可填服务基址，或已经以 `/chat/completions` 结尾的完整地址；仅支持 `http`/`https`，不要带 `?` 查询参数或 `#` 片段，也不要内嵌用户名密码。 |
| 模型 | 该服务商要求的模型 ID，例如 DeepSeek 的 `deepseek-chat`。 |
| API Key | 服务商控制台创建的密钥。添加时留空表示该供应商不需要鉴权（仅适用于确实无鉴权的自建兼容端点）；编辑时留空表示保留原 Key，填写新值会替换，需要移除时使用供应商卡片上的“清除 API Key”。 |

推荐示例：

| 服务 | Base URL | 模型示例 | API Key 获取 |
| --- | --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `deepseek-chat` | 登录 DeepSeek 开放平台，在 API Keys 页面创建 |
| OpenAI | `https://api.openai.com/v1` | 使用你账号可用的 Chat Completions 模型 ID | 登录 OpenAI 平台创建 |
| OpenRouter | `https://openrouter.ai/api/v1` | 使用 OpenRouter 文档中的模型 ID（通常带供应商前缀） | 登录 OpenRouter 创建 |
| 其它兼容服务 | 服务商给出的 OpenAI 兼容 Base URL | 服务商文档中的模型 ID | 按服务商说明 |

操作流程：

1. 填写名称、Base URL、模型、API Key，保存。第一个添加的供应商会自动成为“当前”供应商；请确认页面上标出的当前供应商正是你要用的那个。可以继续添加多个，并随时**设为当前**。
2. 同样可以编辑名称、Base URL、模型、Key，或删除供应商。**取消当前或删除当前供应商后不会自动选用下一个**；如果还有其它供应商，请回到页签重新设为当前。
3. 验证：登录任意账号，点击顶栏「AI 助手」，问一个 MyTV 相关的问题（例如“怎么收藏影片？”）。问题必须在 MyTV 范围之内；每次提问都会占用每日配额。
4. 如果服务支持工具调用（OpenAI `tools`/function calling），AI 助手可自动调用服务端提供的 TMDB 查询工具检索演员和影片资料（需要同时配置 TMDB）；如果服务不支持工具调用，仍可正常进行普通文字回答，只是不会自动查询 TMDB 资料。工具调用失败或超时时也会回退为说明无法查证，而不是编造。

AI 回答只有在**管理员配置了可用的当前供应商**，或旧版 DeepSeek 环境变量提供可用配置时才启用。没有任何可用配置时，AI 助手发送消息会提示尚未配置。旧版 `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL` / `TMDB_READ_ACCESS_TOKEN` / `TMDB_API_KEY` 仍兼容作为回退，但新部署推荐全部在这里配置；管理员配置存在时不会回退到旧 env 的那套凭据。

---

## 9. 维护直播源与点播接口

### 9.1 直播源（`/admin` →「视频源」）

- 进入 `/admin` →「视频源」，可以新增或导入自己的 M3U（也支持“分组,#genre# / 名称,地址”格式的 TXT）。填写名称、粘贴内容或上传文件后，必须先 **预览并校验**，再保存并启用。文件有大小限制（页面提示为 1 MiB）。
- 已保存的直播源可以查看版本历史；更新内容或刷新远程源会生成新版本并立即生效，旧版本保留在版本历史中。也可以**启用/停用**、设置默认、调整优先级；界面会提示内置源与自建源的可操作差异。
- 默认内置的精选直播源定义在 `src/data/default-source.m3u`。修改该文件后，运行：

  ```sh
  npm run default:generate
  ```

  然后提交并重新构建/部署，内置源才会更新。已有数据库中的直播源请在后台维护。
- 不确定直播源是否可用时，先在后台预览，再到 `/live` 检查频道能否播放；线路失败可能取决于地区、网络或上游编码。

### 9.2 点播接口（`/admin` →「线路健康」）

- 点播聚合由项目内置的六个接口提供：爱奇资源（`iq`）、魔都资源（`md`）、百度资源（`bd`）、红牛资源（`hn`）、iKun（`ik`）、量子资源（`lz`）。后台「线路健康」可以**启用/停用**这些接口，并查看播放成功率、首帧耗时等健康数据。
- 当前版本不支持在后台导入自己的点播片库；如果六个接口都被停用，或上游接口全部不可用，点播搜索没有结果属于预期行为。请至少启用一个接口，并结合健康数据排查。
- 直播与点播都依赖第三方上游，接口或直播地址可能随时变化。**请只添加或使用你有权使用的直播源，并遵守当地法律、版权授权和各服务条款；不要公开分享含上游私有地址、私有 token 或来源不明内容的播放列表或数据库导出。**

---

## 10. 初始化检查清单

完成部署后，建议按下面逐项确认：

- [ ] 访问站点可以打开登录页，没有 5xx 或 D1 绑定错误。
- [ ] `/setup` 已用 `SETUP_CODE` 创建管理员；之后可以正常 `/login`。
- [ ] 普通用户登录、退出正常；收藏/历史等同步可用。
- [ ] Cloudflare Pages 的 Production 已配置 `SIGNING_SECRET`、`ENCRYPTION_SECRET`、`CONFIG_SECRET`、`SETUP_CODE`（初始化完成后 `SETUP_CODE` 可移除），且 `CONFIG_SECRET` 至少 24 个字符、与 `ENCRYPTION_SECRET` 不同。
- [ ] `NODE_VERSION=24` 已设置，Git 构建命令为 `npm run build:pages`，输出目录为 `dist/pages`。
- [ ] Pages 项目存在名为 `DB` 的 D1 绑定，并指向你自己的 D1。
- [ ] 已在远程 D1 上应用 `0001`–`0011` 全部迁移（包括 `0011_hpp.sql`）。
- [ ] 修改 secret/绑定后已重新部署；管理员可进入 `/admin` 并看到「AI 与 TMDB」页签。
- [ ] 已在「AI 与 TMDB」保存 TMDB 凭据（v4 Read Access Token 或 v3 API Key，至少一个）；打开有片源的影片详情能看到 TMDB 资料。
- [ ] 已添加至少一个 AI 供应商并设为当前；AI 助手能回答 MyTV 相关问题。
- [ ] 已在「直播源」确认/导入可用的、自己有权使用的 M3U 源并启用；`/live` 有频道且可播放。
- [ ] 已在「线路健康」启用至少一个点播接口；`/vod` 搜索有结果。若接口异常，已查看健康数据。
- [ ] 已在密码管理器保存所有 secrets（尤其是 `CONFIG_SECRET`）的副本；没有把它们写进仓库、Issue 或聊天记录。
- [ ] `git status` 没有把 `.dev.vars`、真实 API Key 或 D1 导出文件加入版本控制；没有把 D1 备份分享给别人。
- [ ] 可选的 `SETUP_CODE` 已在初始化后移除，并已重新部署。

---

## 可选：本地 Direct Upload 部署

如果你不使用 GitHub → Cloudflare 的 Git 集成，而是在自己电脑上构建并上传，可按下面的流程。两种方式不要混用同一个项目的构建配置；核心原则仍然是：**自己的 D1、自己的项目名、自己的 secrets、先迁移后使用**。

```sh
npx wrangler login
npx wrangler whoami
npx wrangler pages project create <your-pages-project> --production-branch main
npx wrangler d1 create mytv-db
# 然后编辑 wrangler.jsonc：name / database_name / database_id 改成上面创建的资源

npx wrangler pages secret put SETUP_CODE --project-name <your-pages-project>
npx wrangler pages secret put SIGNING_SECRET --project-name <your-pages-project>
npx wrangler pages secret put ENCRYPTION_SECRET --project-name <your-pages-project>
npx wrangler pages secret put CONFIG_SECRET --project-name <your-pages-project>

npm run db:migrate:remote
npm run typecheck
npm test
npm run build:pages
npx wrangler pages deploy dist/pages --project-name <your-pages-project> --branch main
```

- `npm run deploy` 这个脚本写死了示例项目名 `mytv-live`；自部署请使用上面的显式 `--project-name <your-pages-project>` 命令（或在你自己的 Fork 里调整 `package.json` 的 deploy 脚本）。未改名的示例项目才可直接用 `npm run deploy`。
- Direct Upload 不会从 GitHub 自动构建；每次改代码/配置后都要在本地重新 `npm run build:pages` 并部署。修改 secret、绑定或环境变量后，也要重新部署一次。
- 本地 `.dev.vars` 只用于 `npm run dev` 或 `wrangler pages dev` 的本地调试，不会被 `wrangler pages deploy` 上传为线上 secret。线上凭据请在 Cloudflare 控制台或 `wrangler pages secret put` 设置。
- 上传后在 Pages 项目 → Settings → Bindings 确认 `DB` 绑定已存在并指向你的 D1；然后访问 `https://<your-pages-project>.pages.dev/setup` 完成初始化，再进入 `/admin` →「AI 与 TMDB」。

本地开发预览（可选）：

```sh
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars，填入四个独立随机值，CONFIG_SECRET 至少 24 个字符
npm run db:migrate:local
npm run dev
# 打开 http://127.0.0.1:8787/setup
```

本地 D1 与线上 D1 相互独立；本地创建的管理员不会出现在线上。更多本地开发与维护命令见[项目 README](../README.md)。

### 可选：用 GitHub Actions 自动部署已有 Direct Upload 项目

Cloudflare 规定 Direct Upload 项目不能改成原生 Git 集成。如果你要保留一个已经用 `wrangler pages deploy` 部署的现有项目（而不是新建 Git 集成的 Pages 项目），可以用仓库自带的 GitHub Actions 工作流 `.github/workflows/deploy-production.yml` 自动执行同样的 Direct Upload：每次推送到 `main` 都会先跑类型检查、测试与构建，再上传到已有项目。

1. 在 Cloudflare 控制台 **My Profile → API Tokens** 创建一个 API Token，至少授予该账号的 **Cloudflare Pages: Edit** 权限；不要把 Token 写进仓库文件。
2. 在你的 GitHub 仓库 **Settings → Secrets and variables → Actions** 中配置：
   - Secret：`CLOUDFLARE_API_TOKEN`；
   - Variables：`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_PAGES_PROJECT`（上游限制为 `mytv-live`，Fork 使用其他项目名时请同步修改工作流的项目名检查），见[仓库工作流](../.github/workflows/deploy-production.yml)。
3. 推送 `main` 或选择 `main` 手动运行 **Check MyTV and deploy main to mytv-live**。推送 `dev` 和提交 PR 只运行检查。若没有配置上述变量/Secret（例如别人 fork 后尚未配置），工作流只运行检查与构建，**自动跳过部署步骤**，不会误部署到上游账号。
4. 该 Actions 路径只是 Direct Upload 的 CI；新部署优先推荐上面的 Cloudflare 原生 Git 集成。两种方式请勿同时启用并指向同一个项目，以免部署来源混乱。

---

## 常见故障排查

### D1 未绑定或绑定错误

**表现**：页面/接口返回 D1 相关错误，或日志提示找不到 `DB` 绑定、数据库对象不存在。

检查：

1. `wrangler.jsonc` 的 `d1_databases[].binding` 是否为 `DB`，`database_id` 是否为你自己 D1 的 ID。
2. Pages 项目 → Settings → Bindings 是否存在变量名 `DB` 的 D1 绑定；Direct Upload 时尤其可能需要手工添加。
3. 修改绑定后是否重新部署（Retry deployment 或重新上传）。
4. 运行迁移的 Wrangler 登录账号，是否与 Pages 项目所属账号一致；`npx wrangler whoami` 可核对。

`DB` 这个绑定名不能改；只改项目名或数据库显示名不影响它。

### 迁移历史不一致：D1 已有表却提示未迁移

**表现**：`migrations list` 显示 `0001` 等仍未应用，但库里已有 `users` 等表；或直接运行迁移时报 “table already exists”。

原因通常是此前手动执行过 SQL，或迁移历史被改动过。处理原则：

- **已有基础表时，切勿重跑 `0001_init.sql`。** 先备份当前数据库。
- 先查看实际表与迁移历史：

  ```sh
  npx wrangler d1 migrations list DB --remote
  npx wrangler d1 execute DB --remote --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
  npx wrangler d1 execute DB --remote --command "SELECT * FROM d1_migrations"
  ```

- 核对哪些表/索引实际缺失，只补齐缺失的增量迁移。例如只缺 2.5 的集成配置时，可核对后执行：

  ```sh
  npx wrangler d1 execute DB --remote --file=migrations/0007_integrations.sql
  ```

- 手工执行 SQL 不会写入 Wrangler 的迁移历史；请记录已补的迁移，之后继续用 `migrations list` 核对。不要为了“消除提示”而盲目删除迁移记录或重跑非幂等迁移。
- 如果是全新空库却卡在迁移，先确认 `DB` 确实绑定的是你的空库，而不是别的数据库。
- 不确定时先备份并停止操作；数据库恢复会覆盖恢复点后的改动，不要在未核对的情况下删除迁移记录或重建表。

### `CONFIG_SECRET` 缺失、过短或不匹配（解密失败）

**表现**：在管理员页签保存 TMDB/AI 时返回 503，错误码 `config_secret_missing`；或状态提示 `config_secret_missing` / `configSecretReady` 为 false。

- 确认已在 Pages 项目的 **Production** 环境添加名为 `CONFIG_SECRET` 的 **Secret**（不是普通变量、不是只写在本地 `.dev.vars`），值至少 24 个字符（会去掉首尾空白后判断）。
- 修改 secret 后要**重新部署**；部署完成后刷新管理员页签。
- 如果 D1 里已经存在旧密文但 `CONFIG_SECRET` 曾经被更换，旧密文无法解密：管理员页签会显示解密失败/未配置警告。请把 Pages 项目的 `CONFIG_SECRET` 改回原值，或者保持新值并在页签里**重新保存**所有 AI 供应商 Key 和 TMDB 凭据。单纯把 `CONFIG_SECRET` 设成另一串字符不能读回旧密文。

### `CONFIG_SECRET` 轮换、丢失与多部署共享 D1

- `CONFIG_SECRET` 是加密 D1 中管理员凭据的根密钥。**轮换或丢失后，已经保存的凭据都无法解密**，对应功能会按未配置处理；需要管理员在「AI 与 TMDB」页签重新保存凭据。没有旧值的转换或恢复入口。
- 同一套 D1 被多个 Pages 部署共用时（例如同一站点的 A/B 两套部署、或主站+预览共用同一个库），这些部署必须使用**相同**的 `CONFIG_SECRET`，否则一边写入的密文另一边无法解密，出现一边能写入、另一边却提示解密失败的现象；任一部署重新保存凭据也会覆盖共享值。
- 如果每个部署有各自独立的 D1，则各自生成**不同**的随机 `CONFIG_SECRET`，不要复用。不要把任何部署的 `CONFIG_SECRET` 提交到仓库或公开。
- 轮换前先备份并准备好逐个重填凭据；若担心泄露，还应到 AI 供应商和 TMDB 侧撤销/更换 API Key，再在后台保存新 Key。

### TMDB 401 或没有影视资料

- **401** 通常表示凭据无效、已撤销、类型填错或复制不完整。确认你填的是 TMDB 页面给出的 **API Read Access Token (v4 auth)** 或 **API Key (v3 auth)**，并放在对应字段；重新从 TMDB 复制，注意不要带多余空格、引号或换行。
- 确认该 TMDB 账号已成功申请 API；如果账号被限制或 API 权限异常，按 TMDB 页面提示处理。
- 若管理员保存的凭据因为 `CONFIG_SECRET` 变化而无法解密，页签会提示警告，此时 TMDB 会按未配置处理；见上一节重新保存。
- 保存正确仍然没有资料时，也可能是片名没有匹配到 TMDB 条目、TMDB 暂时不可用，或图片被网络环境拦截；换一部热门影片验证。没有 TMDB 凭据时，影片详情会正常回退到片源自带资料，不影响播放。

### AI 401/403、余额不足、模型错误或限流

- **401/403**：先确认 API Key 正确、未过期、对应你选择的供应商，并且该 Key 有调用所选模型的权限。部分服务还会限制地区、余额或要求先完成账户验证；查看供应商控制台的具体错误。
- **余额/额度不足**：到供应商控制台充值或提高额度。供应商的额度与 MyTV 自己“每账号每日 20 次、全局每日 200 次”的配额是两回事；MyTV 配额用尽会有单独的可重试提示。
- **模型错误（400/404 等）**：核对模型 ID 的大小写与拼写，确认该模型属于该 Key 可用的模型且服务支持 Chat Completions。Base URL 不要带查询参数或片段；代码会在 Base URL 后补 `/chat/completions`，如果已经以 `/chat/completions` 结尾则保持原样。填错服务地址或多了路径会得到 404。
- **429/限流**：供应商临时限流或并发限制，稍后重试；必要时换供应商或在后台切换为当前可用供应商。
- 排障时不要把完整 API Key 贴到公开的 Issue、仓库或聊天记录里；共享日志前先遮盖密钥。

### 提示“AI 助手尚未配置”、没有 AI 供应商

- 打开 `/admin` →「AI 与 TMDB」，确认至少有一个供应商并且它是“当前”供应商。取消当前或删除当前供应商后不会自动选择下一个，需要手动把另一个设为当前。
- 如果状态提示解密失败或 `CONFIG_SECRET` 不可用，按上面的 `CONFIG_SECRET` 小节重新部署并保存 Key。
- 只有无需鉴权的自建兼容端点才可以留空 API Key；对 DeepSeek、OpenAI、OpenRouter 等商业服务必须填写正确 Key。
- 仍可使用旧版 `DEEPSEEK_API_KEY`（可选 `DEEPSEEK_MODEL`）环境变量作为兼容回退，但新部署推荐后台配置。
- 供应商不支持工具调用不会导致 AI 完全不可用：可普通回答，只是不能自动用服务端工具查 TMDB。

### 无视频源（没有直播频道 / 点播没有结果）

- **直播**：进入 `/admin` →「视频源」，确认存在已启用（必要时设为默认）的直播源，内容已通过“预览并校验”。如果修改了内置 `src/data/default-source.m3u`，记得运行 `npm run default:generate` 并重新构建部署。保存后到 `/live` 刷新查看；仍失败时先换一部线路/频道，再检查上游。
- **点播**：进入 `/admin` →「线路健康」，确认 `iq`、`md`、`bd`、`hn`、`ik`、`lz` 至少启用了一个并查看健康数据。全部停用或上游接口/网络异常时，`/vod` 没有结果。当前版本后台不能导入自己的点播片库。
- 直播和点播都不是离线功能；请确认浏览器网络、Cloudflare 部署和上游服务可用。外部源会变化，请遵守授权与合规要求。

### 改了配置或 secrets，线上没有变化

- Pages 的环境变量、secret 与绑定更改需要**新部署**才会生效：在 Deployments 中 Retry deployment，或推送新提交；Direct Upload 请重新执行 `wrangler pages deploy`。
- 打开的是旧页面时先刷新；PWA 若提示新版本可用，点击刷新；仍异常可在浏览器中更新/注销 Service Worker 后重试（见 README 的 PWA 说明）。
- 管理员页签没有出现时，确认你使用的是**管理员**账号。普通用户看不到 `/admin`。

### 构建失败

- 检查构建命令是 `npm run build:pages`、输出目录是 `dist/pages`、根目录留空；Node 版本用 `NODE_VERSION=24` 固定。
- 部署日志里的依赖安装或构建错误会指向具体文件；不要通过提交 `.dev.vars` 或任何密钥来“修复”构建。

---

## 安全、备份与合规速查

- **公开仓库不含真实凭据。** AI/TMDB 的 API Key 只填管理员页签，由 `CONFIG_SECRET` 加密后存 D1；`SIGNING_SECRET`、`ENCRYPTION_SECRET`、`CONFIG_SECRET`、`SETUP_CODE` 只放 `.dev.vars`（本地）或 Pages secrets。不要提交 `.dev.vars`、D1 导出文件或任何真实密钥。
- **Fork 后用你自己的资源。** 自己的 D1、自己的 Pages 项目、自己生成的 secrets；不要共用或公开别人的数据库备份。不要把账号 ID、真实凭据写进 README/Issue/教程。
- **D1 备份是敏感数据。** 导出包含用户、收藏、观看记录以及加密凭据，`wrangler d1 export` 的文件放在仓库和静态目录之外，不要提交或分享。升级前先备份并保留上一个 Pages 部署版本。
- **最小化保留秘密。** 初始化完成后可移除 `SETUP_CODE`；疑似泄露时立即在供应商侧撤销并重建 API Key，在后台重新保存；如 `CONFIG_SECRET` 泄露，需更换它并在后台重新保存全部凭据。
- **合规使用。** 只导入你被授权使用的 M3U/直播源；默认直播源与点播聚合接口来自第三方，可能变化或受限。使用前确认当地法律、版权授权和各服务条款。面向朋友开放前，请了解 Cloudflare、TMDB、AI 服务与上游片源各自的配额和条款。
- **需要联网。** 自部署不会让内容离线；PWA 只缓存静态壳，登录、同步、直播、点播、TMDB 与 AI 都需要网络。

更多日常使用、本地开发、升级与回滚说明见[项目 README](../README.md)。
