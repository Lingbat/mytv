# Cloudflare 部署记录

部署日期：2026-12-19（Asia/Shanghai）

## 临时预览账号部署

- Worker URL：<https://mytv-cloudflare-live.animated-cover.workers.dev>
- Cloudflare 临时预览账号：`Animated Cover`
- Claim 截止：`2026-12-19T16:15:22Z`（北京时间 2026-12-20 00:15:22）
- Claim URL：含一次性 claim token，只放在交付消息中，不写入仓库。
- D1：`mytv-cloudflare-live`，region `APAC`（KIX），
  `database_id = bd7f9d8e-66be-46a6-a382-664451b86682`
- 已执行远程迁移 `0001_init.sql`（24 条命令成功）。
- 已设置远程 secrets（只验证名称）：`SETUP_CODE`、`SIGNING_SECRET`、
  `ENCRYPTION_SECRET`。
- 部署版本：`b23af808-7129-4f64-bb51-5cfee15357ab`。
- 最终检查时 D1 初始状态：`users=0, sources=0, source_versions=0,
  settings=4`。默认源会在首次登录后的目录请求（或管理员源列表请求）时由
  `ensureDefaultSource()` 自动写入；不会覆盖管理员后续修改。

## 本网络下的访问限制（重要）

部署本身已成功，但当前网络无法完成线上 HTTP/浏览器端到端验收：

1. 系统 DNS 把 `*.workers.dev` 解析为 `108.160.167.148`（Dropbox 地址），
   不是 Cloudflare。中国公网 DoH（DNSPod）返回的是
   `104.21.25.202` / `172.67.134.136`，说明本地 DNS 结果被污染。
2. 直接 HTTPS 请求超时；通过本机已配置的 HTTP 代理（ClashX）
   可以到达 Cloudflare 边缘，但会返回 Cloudflare 的 `Just a moment...`
   人机验证（Turnstile）。无头/可见自动化 Chrome 均未能完成验证；
   临时切换其它代理出口节点结果相同。
3. 因此，部署后的 URL/页面尚未在本机网络中以真实浏览器完成验证。已完成的
   线上步骤是：Wrangler 构建与上传、D1 创建与迁移、secrets 设置、部署版本
   生成。Worker 业务逻辑、D1 事务、HLS 代理、浏览器 UI 与回退线路均通过
   本地 Wrangler/workerd + 实网播放源验证（详见 `qa-acceptance.md`）。

## 完成首次访问的推荐步骤

1. 在 Claim 截止时间前打开交付消息中的 Claim URL，登录或创建 Cloudflare 账号，
   将该临时预览账号转正；否则部署和 D1 会在窗口结束后失效。
2. `*.workers.dev` 在当前网络不可用，**强烈建议在 Cloudflare 添加自定义域名**
   （Workers → Settings → Domains & Routes → Add Custom Domain），然后把该域名
   解析到 Cloudflare。绑定自定义域名后即可避开 DNS 污染与 Turnstile 验证。
   如果没有域名，需要换用可正常访问 `workers.dev` 的网络/代理。
3. 打开 `https://<最终域名>/setup`，输入交付消息中给的 `SETUP_CODE`，设置管理员
   用户名和密码。首位管理员创建后 setup 接口即永久关闭；可以在 Cloudflare
   secrets 中删除 `SETUP_CODE`。
4. 登录后访问 `/live`；首次 `/api/live/sources` 会写入默认 431 频道源。

## 重新部署（永久账号）

```bash
npx wrangler login
npx wrangler d1 create mytv-cloudflare-live
# 把 database_id 写入 wrangler.jsonc（保留 database_name）
npm run db:migrate:remote
npx wrangler secret put SETUP_CODE
npx wrangler secret put SIGNING_SECRET
npx wrangler secret put ENCRYPTION_SECRET
npm run deploy
```

如果为永久账号创建 D1，建议加 `--location apac`。若换新数据库，请重新执行迁移；
本仓库的 `wrangler.jsonc` 当前指向本次临时账号的 APAC 数据库，claim 后同一账号
可继续使用。

