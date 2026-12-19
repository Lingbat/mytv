# Cloudflare 部署记录

最后更新：2026-12-19 23:55（Asia/Shanghai）

## 当前部署

- Worker URL：<https://mytv-cloudflare-live.animated-cover.workers.dev>
- Cloudflare 账号：`Animated Cover`
- D1：`mytv-cloudflare-live`，region `APAC`（KIX），
  `database_id = bd7f9d8e-66be-46a6-a382-664451b86682`
- 已执行远程 D1 迁移 `0001_init.sql`。
- 远程 secrets（只列名称）：`SETUP_CODE`、`SIGNING_SECRET`、
  `ENCRYPTION_SECRET`。
- 初始部署版本：`b23af808-7129-4f64-bb51-5cfee15357ab`。
- **PBKDF2 修复后的当前部署版本：`ab55de47-b278-418c-bd65-d8af100bcb3f`**。
- 当前 D1 初始状态（已清理测试数据）：
  - `users = 0`
  - `sources = 1`（`src_default`，431 个频道）
  - `source_channels = 431`
  - `proxy_enabled = 1`
  - `/api/auth/setup-status` → `{"setupRequired":true}`

## PBKDF2 修复记录

首次部署使用 210,000 次 PBKDF2-SHA256 迭代。本地 Node 与 Wrangler workerd
可以运行，但真实 Cloudflare Workers WebCrypto 的 PBKDF2 上限是 **100,000 次**，
实际 `/setup` 在写用户之前抛出异常并返回 500。

已修复并重新部署：

- `src/worker/lib/password.ts`：`PASSWORD_HASH_ITERATIONS = 100_000`；
  `MAX_ACCEPTED_ITERATIONS = 100_000`，拒绝超上限的已存哈希，不再尝试
  Worker 不支持的 `deriveBits`。
- `src/worker/routes/auth.ts`：`DUMMY_PASSWORD_HASH` 换成合法的 100,000 次哈希。
- 增加 `tests/unit/password.test.ts`：断言迭代数、校验正确/错误密码，并拒绝
  旧 210,000 次哈希。
- 更新了 `docs/architecture.md` 和 `README.md` 的说明。
- 重新部署后，真实 Cloudflare 环境里运行完整 smoke，首次管理员 setup 成功，
  证明真实 Worker 的 PBKDF2 已正常。

## 线上验证结果（通过系统代理访问 workers.dev）

当前网络本地 DNS 把 `*.workers.dev` 污染为 `108.160.167.148`（Dropbox 地址），
所以直接访问仍会超时。系统 HTTP 代理（ClashX `127.0.0.1:7890`）已配置且可用；
Cloudflare 账号完成 OAuth 认领/登录后，通过代理访问不再出现 Turnstile 验证。

已实际验证：

- `GET /api/auth/setup-status` → HTTP 200 `{"setupRequired":true}`。
- Chrome/Playwright 通过代理打开 `/` 返回 HTTP 200、标题
  `MyTV · 私人云直播`，自动跳转到 `/setup`，`#setup-form` 可见，
  0 个 console/page error。
- 使用真实 Cloudflare Worker + APAC D1 运行完整 `scripts/smoke-test.mjs`：
  - 18 个阶段全部通过。
  - 首位管理员 setup、登录、CSRF、角色限制、会话撤销、源管理、设置、审计均通过。
  - 默认源 431 频道 / 578 线路 seed 成功。
  - 真实经过 Cloudflare Worker 代理播放并到达媒体分片的频道：
    **CCTV-1 综合、CCTV-5 体育、CCTV-13 新闻、CCTV-4 中文国际**。
  - 说明：同一验证中 `湖南卫视` 在 Cloudflare 出口走完三条线路均返回 502，
    这是上游对 Cloudflare 出口的地域/线路限制，不是本地代码错误；在家庭网络
    下湖南卫视可播放，海南卫视的备用线路回退也在本地 smoke 中验证成功。
- 测试结束后已清理远程测试用户、会话、租约、用量、审计和测试源；最终只保留
  默认直播源，`users=0`，`setupRequired=true`。

## 首次使用

1. 打开 <https://mytv-cloudflare-live.animated-cover.workers.dev/setup>。
   当前网络如无法直接打开，需要启用本机系统代理/VPN，或绑定自定义域名。
2. 输入交付消息中给出的一次性 `SETUP_CODE`，填写你之前使用的用户名
   `miaozidawang202612` 和自选密码（至少 12 位），提交即可创建首位管理员。
   该次失败发生在写入用户前，D1 里没有半成品账号。
3. setup 成功后该接口会永久拒绝再次初始化；建议在 Cloudflare 删除
   `SETUP_CODE` secret。
4. 后续如果希望不依赖系统代理，推荐在 Cloudflare Workers → Settings →
   Domains & Routes 绑定已经托管在 Cloudflare 的自有域名。

`SETUP_CODE` 和 OAuth 凭据不写入仓库；claim/授权信息只在交付消息中给出。

## 重新部署

```bash
npx wrangler login
npx wrangler deploy
```

当前 `wrangler.jsonc` 已绑定 `Animated Cover` 账号的 APAC D1。若重新创建永久
账号/数据库，使用：

```bash
npx wrangler d1 create mytv-cloudflare-live --location apac
# 将新 database_id 写入 wrangler.jsonc
npm run db:migrate:remote
npx wrangler secret put SETUP_CODE
npx wrangler secret put SIGNING_SECRET
npx wrangler secret put ENCRYPTION_SECRET
npm run deploy
```
