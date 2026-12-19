# v1 QA / 验收记录

最后更新：2026-12-20 00:47（Asia/Shanghai）。线上部署位于 `Animated Cover` 的
Cloudflare 账号。

## 自动化检查

| 检查 | 结果 |
| --- | --- |
| `tsc --noEmit` | exit 0 |
| `vitest run` | 6 个测试文件 / 17 个测试全部通过（含 PBKDF2 回归测试） |
| 本地 `npm run smoke`（Worker 阶段） | 18 个阶段全部通过 |
| 真实 Cloudflare Worker `npm run smoke`（经系统代理） | 18 个阶段全部通过 |
| Playwright UI（本地，两轮） | 设置初始化/登录、431 频道、CCTV-1 起播、收藏、用户/源/设置/审计；0 console/page error |
| Cloudflare Pages 无代理验证 | 页面、静态资源、API、登录、播放（详见下文） |

## Cloudflare Pages 迁移验证（当前生产）

- 项目：`mytv-live`，生产 URL <https://mytv-live.pages.dev>，D1 沿用
  `bd7f9d8e-66be-46a6-a382-664451b86682`（431 频道）。
- 不使用代理/VPN，直接 `curl`：`/`、`/assets/app.js` 均 200 且带 CSP；
  `/api/auth/setup-status` → 200 `{"setupRequired":false}`，证明同一 D1 已绑定。
- 无代理 Chrome（`--no-proxy-server`）：
  - `/login` 200，登录后跳到 `/live`，频道列表 431 条；
  - 点击 `CCTV-1 综合`：状态 `playing`，`readyState=4`，`currentTime` 向前，
    `1920x1080`，无页面错误。
- Pages `_worker.js` API 实测：`/api/me`、`/api/admin/settings`、
  `/api/live/sources`、`/api/live/catalog` 200；`/api/play` 签发的同源地址
  经代理取得播放列表和实际 `video/mp2t` 分片：CCTV-1、CCTV-5 均成功。
- 源管理临时验证（之后已清理）：预览→创建临时源（5 条线路）→设为默认→
  恢复默认→禁用，全部成功。
- 测试用的临时管理员及源、会话、租约、用量、相关审计已从 D1 清理；用户
  `miaozidawang202612`（admin）和默认源保留。

### 频道播放诊断：CCTV-5+

- 本地 workerd + 同一代理代码播放 `CCTV-5+` 成功：上游重定向、播放列表和
  分片均 200。
- 真实 Cloudflare Pages：同一登录、同一代码，`CCTV-1 综合`、`CCTV-5 体育`
  可播；`CCTV-5+` `/api/play` 能签发，但代理第一跳返回
  `502 upstream_unavailable`。该频道默认源只有 1 条线路
  （`38.75.136.137:98`，HLS），没有备用可回退。
- 另试了 5 条公开候选 CCTV-5+ 线路（不同主机/端口/HTTPS），通过 Pages 临时源
  验证全部 502。结论：**该失败是 Cloudflare 出口访问上游受限，不是登录、
  PBKDF2、前端或 Pages 配置问题**。解决需要可被 Cloudflare 出口访问的备用源，
  或在后台源管理替换线路。
- 同类限制也出现在 `湖南卫视`（之前 Worker 阶段 3 条线路均 502）；本地网络
  可播。默认源并不保证所有上游在所有出口地区可用。

### 备用线路回退修复与遥测

- 用户贴出的 token 解码为 `ci=7, li=1`：频道为 CCTV-7 国防军事，线路下标 1
  是第 2/3 条备用线路（`74.91.26.218:82`），该上游本机和 Cloudflare 均失败。
- 使用同一用户会话、无代理 Chrome 实测：CCTV-7 第 1 条线路可播放，
  `readyState=4`、1920×1080；第 2/3 条返回 502。因此失败的 token 不能代表
  主线路不可用，而是主线路瞬时失败后前端落入了已失效备用线路。
- `app.js` 现已在一轮内全部线路失败后（非 `unsupported`）自动等待 800ms
  从第 1 条线路再试一轮。本地 Pages + 真实 Pages 均用 Playwright 主动中断
  第 1 条线路验证：`/api/play` 的 lineIndex 顺序 `0 → 1 → 2 → 0`，最终
  `playing`；真实 Pages 的视频为 `1920x1080`、`readyState=4`。
- 最新 Pages 生产部署：`500f4a52-03c0-41c2-85ac-cd82d0e6825a`。

## PBKDF2 运行时回归

第一版使用 210,000 次 PBKDF2-SHA256；本地 Node/Miniflare 可跑，但真实
Workers WebCrypto 上限是 100,000 次，导致 `/setup` 写入用户前返回 500。
已修复：`password.ts` 使用 100,000 并拒绝超限存储哈希；`auth.ts` 的
`DUMMY_PASSWORD_HASH` 换成合法 100,000 次哈希；新增
`tests/unit/password.test.ts`。修复后 Worker 远程 smoke 的 setup/登录、
以及 Pages 环境的管理员登录均通过。现有管理员来自修复后的 Worker。

## 本地 smoke（Worker 阶段）

- 默认种子：`src_default`，431 频道 / 578 线路 / 22 分组。
- 首位管理员 setup、错误初始化码、重复 setup、错误密码、登录、`/api/me`。
- 未登录 401；普通用户访问管理 API 403。
- CSRF 缺失 403；篡改签名 token 403；无 cookie 访问签名代理 401。
- `/api/play` 返回 opaque 频道 ID + 签名同源 `/p/...` 地址；播放列表内 URI 全部
  重写为 `/p/...`；主清单/子清单/分片真实经过代理，最终拿到非空媒体字节。
- 本地频道实测：CCTV-1、CCTV-5、湖南卫视；海南卫视首条 HLS 线路当时 502，
  经第 3 条线路成功，验证了备用线路回退。
- 租约复用；`maxConcurrent=1` 时第二路 429 `concurrency_limit`；
  `dailyUserLimit=1` 时 429 `daily_limit`；预算恢复/停止租约正常。
- `proxyEnabled=false` 时 `/api/play` 403 `proxy_disabled`，恢复后可播。
- 用户禁用/重置密码撤销旧 session；管理员源预览→创建→默认→恢复→禁用；
  所有管理 DTO 均不含上游 URL；设置/用量/审计/登出。
- 真实 Cloudflare Worker smoke 经过系统代理运行，18 阶段通过；测试频道
  CCTV-1、CCTV-5、CCTV-13、CCTV-4 均到达媒体分片。

## 浏览器 UI 实测（本地，迁移前）

- `/setup` 首次初始化 → `/live`；`/login` 错误密码与账号禁用消息展示正常。
- `CCTV-1 综合`：`#player-status-row[data-state] = playing`；
  `<video>`：`readyState=4`, `paused=false`, `videoWidth=1920`,
  `videoHeight=1080`, `currentTime` 随播放前进。
- 静音切换；收藏后刷新仍存在（localStorage）。
- `/admin`：用户列表/新建用户、直播源列表、预览并保存自定义源、设置读取保存、
  审计、退出登录再登录。
- CSP 与安全响应头已启用，CSP 下 Hls.js 仍可播放。
- 截图：`docs/screenshots/live-playing.png`、`docs/screenshots/admin-settings.png`。

## 已知限制

- `*.workers.dev` 在当前网络被 DNS 污染，旧的 Worker URL 需代理/VPN；新的
  **`mytv-live.pages.dev` 已实测可不用代理直连**。
- `mytv-live` 页面预览 URL 带有随机子域（如 `e8b74cfa.mytv-live.pages.dev`）
  在本机 LibreSSL 环境可能握手失败；请使用生产别名 `mytv-live.pages.dev`。
- Cloudflare 出口可能被部分源站按地域/线路拒绝（本次 CCTV-5+、湖南卫视实测 502）；
  可换可用源或选择其他频道。
- 其余未实现项与交接文档一致：VOD、转码、公开注册、跨设备收藏同步、R2 快照。
