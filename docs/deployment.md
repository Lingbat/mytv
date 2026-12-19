# Cloudflare 部署记录

最后更新：2026-12-20 00:47（Asia/Shanghai）

## 当前生产部署（Cloudflare Pages）

- 生产 URL：**<https://mytv-live.pages.dev>**
- Cloudflare Pages 项目：`mytv-live`
- 生产分支：`main`
- 最新生产部署：`500f4a52-03c0-41c2-85ac-cd82d0e6825a`
- 配置：`wrangler.jsonc`（`pages_build_output_dir: ./dist/pages`）
- 构建：`npm run build:pages` → `dist/pages/`（`_worker.js` + 静态文件）
- 部署：`npm run deploy` → `wrangler pages deploy dist/pages --project-name mytv-live --branch main`
- 共享 D1：`mytv-cloudflare-live`，region `APAC`（KIX），
  `database_id = bd7f9d8e-66be-46a6-a382-664451b86682`（沿用 Worker 阶段的数据）
- Pages secrets（生产环境，具体值不记录）：`SETUP_CODE`、`SIGNING_SECRET`、
  `ENCRYPTION_SECRET`
- D1 当前状态：已有管理员 `miaozidawang202612`（role=admin）；`sources=1`
  （`src_default`，431 频道 / 578 线路）；`setupRequired=false`。PBKDF2 修复时
  创建的管理员和直播源数据均保留。

### 切换到 Pages 的原因

`workers.dev` 在本机网络被 DNS 污染，直接访问必须走代理/VPN。实测
`pages.dev` 在这个网络可直连：`mytv-live.pages.dev` 无需代理即可打开页面和
API。Pages 默认域名作为当前主入口；旧 Worker 仍保留为兼容/回退入口。

### Pages 实测结果（不使用代理/VPN）

- `GET https://mytv-live.pages.dev/` → HTTP 200，`text/html`，带完整 CSP 头。
- `GET /assets/app.js` → HTTP 200，带 CSP；`GET /api/auth/setup-status` →
  200 `{"setupRequired":false}`（D1 绑定正常）。
- 无代理 Chrome（`--no-proxy-server`）：
  - `/login` 返回 200，登录表单正常；
  - 登录后跳到 `/live`，频道列表 431 条；
  - 点击 CCTV-1 综合：`playing`，`readyState=4`、`currentTime` 前进、
    `1920x1080`、无页面错误。
- API 实测：CCTV-1、CCTV-5 经 Pages `_worker.js` 代理拿到播放列表和真实
  `video/mp2t` 分片；`/api/me`、`/api/admin/settings`、`/api/live/catalog`
  均正常。测试使用临时诊断管理员，结束后已从 D1 删除（用户、临时源、会话、
  租约、用量、相关审计均已清理）。

### 旧 Worker（保留，需代理访问）

- 旧 URL：<https://mytv-cloudflare-live.animated-cover.workers.dev>
- 旧配置单独保存在 `wrangler.worker.jsonc`，使用
  `npm run deploy:worker` 可部署；`wrangler.jsonc` 已改为 Pages 配置。
- PBKDF2 修复后的旧 Worker 版本：`ab55de47-b278-418c-bd65-d8af100bcb3f`。
- 旧 Worker 的 `workers.dev` 域名在当前网络需要系统代理；新 Pages 默认域名不需要。

## 备用线路回退修复（00:47）

用户提供的失败 token 解码后是 `ci=7, li=1`，对应 **CCTV-7 国防军事的第 2 条
备用线路**，不是第 1 条线路。该备用上游 `74.91.26.218:82` 在本机和 Cloudflare
都连接失败；而同频道第 1 条线路在无代理 Chrome 中可正常播放
（`readyState=4`、1920×1080）。

现象的原因是：主线路出现一次瞬时网络/分片失败后，前端直接切到后续备用线路；
该频道的备用线路已失效，于是最终显示“线路均不可用”。复现与修复：

- 在真实 Pages 环境用原会话日志确认了 CCTV-7 第 1 条线路可播，以及第 2/3
  条均 502。
- `public/assets/app.js` 增加最多一轮回退重试：一轮内所有线路都失败且存在
  网络/媒体类失败时，等待 800ms 后从第 1 条线路再尝试一次；`unsupported`
  编解码失败不进行无意义循环。
- 本地 Pages 预览用 Playwright 主动中断第 1 条线路：`/api/play` 的
  `lineIndex` 顺序为 `0 → 1 → 2 → 0`，最终 `playing`。
- 重新部署后的 Pages（版本 `500f4a52-03c0-41c2-85ac-cd82d0e6825a`）同样
  在 Playwright 中断主线路后按 `0 → 1 → 2 → 0` 重试并进入 `playing`
  （`readyState=4`、`currentTime` 前进、1920×1080）。
- 用户端请刷新 `/live`（获取新 `app.js`），再点击频道重试。

注意：如果某频道所有线路本来都不可达（例如只有 1 条线路的 `CCTV-5+`），
重试也不会使其变成可播；需要更换可用源。

## 频道播放诊断（CCTV-5+）

截图中的 `CCTV-5+` 只有一个上游线路：

```
http://38.75.136.137:98/gslb/dsdqbv/cctv5p.m3u8?auth=test20251009
```

诊断证据：

- 本地 workerd/Wrangler 通过同一套代理代码播放 `CCTV-5+` 成功（重定向、
  播放列表、分片都成功）。
- 真实 Cloudflare Pages 环境中，同一登录会话、同一份代码：
  - CCTV-1 综合、CCTV-5 体育 → 播放列表及媒体分片 200；
  - `CCTV-5+` → `/api/play` 签发成功，但代理第一跳返回
    `502 {"error":{"code":"upstream_unavailable","message":"上游线路暂不可用"}}`。
- 该频道在默认源中只有这 1 条线路，没有可自动回退的备用线路。
- 又试了 5 条公开候选 CCTV-5+ 线路（不同主机/端口，包括 HTTPS 和 GitHub
  iptv-org 的候选）经临时源验证，Cloudflare 出口同样全部 502；因此这不是
  登录、PBKDF2 或前端问题，而是 Cloudflare 出口无法访问这些上游源站。
- **处理方式**：换一个可用的 CCTV-5+ 上游源，在“管理后台 → 直播源”添加/更新
  并设为默认后重试；或者选择其它可播频道。默认 431 频道中并非所有上游都对
  Cloudflare 出口可用，`湖南卫视` 也在本次实测中出现同样 502。

## PBKDF2 修复记录

首次 Worker 部署使用 210,000 次 PBKDF2-SHA256 迭代；本地 Node/Miniflare 可运行，
但真实 Workers WebCrypto 上限是 **100,000 次**，导致 `/setup` 在写入用户前返回 500。

已修复（提交 `e3eee1e`）：`PASSWORD_HASH_ITERATIONS` 和
`MAX_ACCEPTED_ITERATIONS` 都设为 100,000；`DUMMY_PASSWORD_HASH` 换成合法
100,000 次哈希；新增 `tests/unit/password.test.ts`。旧 Worker 修复后远程 smoke
验证成功；Pages 迁移沿用同一修复，现有管理员账号来自修复后的 Worker。

## 首次使用 / 重新部署 Pages

直接打开 <https://mytv-live.pages.dev/login>，用已创建的管理员
`miaozidawang202612` 和原密码登录即可（不再需要 setup）。旧 Worker 阶段的
会话 Cookie 只对旧域名有效，Pages 默认域名需要重新登录一次。

```bash
npx wrangler login
npm run build:pages
npm run deploy
```

绑定新的 D1/账号时参照根 README “正式账号（Cloudflare Pages）”。
`SETUP_CODE`、OAuth 凭据不写入仓库。提交/部署凭据仅由操作者在本地提供。
