# v1 QA / 验收记录

测试日期：2026-12-19。测试环境：macOS + Node 26 + Wrangler 4.176
（本地 workerd/Miniflare D1）+ Google Chrome 158（Playwright）。
线上部署位于 `Animated Cover` 的 Cloudflare 账号。

## 自动化检查（全部通过）

| 检查 | 结果 |
| --- | --- |
| `tsc --noEmit` | exit 0 |
| `vitest run` | 6 个测试文件 / 17 个测试全部通过（含 PBKDF2 回归测试） |
| 本地 `npm run smoke` | 18 个阶段全部通过 |
| **真实 Cloudflare `npm run smoke`**（经系统代理） | **18 个阶段全部通过** |
| Playwright UI（第一轮，本地） | 431 频道加载、CCTV-1 起播、静音、收藏刷新持久化、admin 页；0 console/page error |
| Playwright UI（第二轮，本地） | CSP 下起播、管理员新建用户、源预览→保存、设置保存、审计、登出再登录；0 console/page error，0 failed request |
| Playwright 线上 `/setup` 检查 | HTTP 200，标题 `MyTV · 私人云直播`，自动跳 `/setup`，表单可见；0 console/page error |

## PBKDF2 运行时回归

第一版把 `PASSWORD_HASH_ITERATIONS` 设为 210,000；本地 Node/Miniflare 测试通过，
但真实 Workers WebCrypto 的 PBKDF2 上限是 100,000，导致真实 `/setup` 在写入用户
前抛出异常并返回 500。已修复：

- `src/worker/lib/password.ts` 使用 `100_000`，校验也只接受 ≤100,000 的哈希；
- `src/worker/routes/auth.ts` 的 `DUMMY_PASSWORD_HASH` 换成合法的 100,000 次哈希；
- 新增 `tests/unit/password.test.ts`，断言迭代数并拒绝旧 210,000 次哈希；
- 重新部署后，真实 Cloudflare 环境中首位管理员 setup、登录、未知用户登录等
  相关 smoke 全部通过。

## 本地 smoke（实际 HTTP / Worker / D1 / 上游流）

- 默认种子：`src_default`，**431 频道 / 578 条线路 / 22 分组**；`channelCount` 与
  `urlCount` 和 D1 一致。
- 首位管理员 setup、错误初始化码、重复 setup、错误密码、登录、`/api/me`。
- 未登录 API 401；普通用户访问 `/api/admin/users` 403。
- CSRF 缺失 403；篡改签名 token 403；无 cookie 访问签名代理 401。
- `/api/play` 返回 opaque 频道 ID + 签名同源 `/p/...` 地址；播放列表内 URI 全部
  被重写为 `/p/...`；播放列表/子清单/分片真实经过代理，最终拿到非空媒体字节。
- 本地频道实测：CCTV-1 综合、CCTV-5 体育、湖南卫视；
  海南卫视首条 HLS 线路当时 502，经第 3 条线路成功，验证了备用线路回退。
- 租约复用；`maxConcurrent=1` 时第二路 429 `concurrency_limit`；
  `dailyUserLimit=1` 时 429 `daily_limit`；预算恢复/停止租约正常。
- `proxyEnabled=false` 时 `/api/play` 403 `proxy_disabled`，恢复后可播。
- 管理员新建/禁用普通用户；禁用后旧 session `/api/me` 立即 401；
  重置密码后旧 session 401、旧密码 401、新密码可登录。
- 直播源 preview（文本 1 频道）→ 创建 → 设默认 → 恢复默认 → 禁用；
  所有管理 DTO 均不含上游 URL。
- 设置、usage（全局/按用户/租约数）、审计日志、登出。

## 真实 Cloudflare 环境 smoke（2026-12-19 修复后）

通过系统 HTTP 代理访问已部署 Worker：

- `GET /api/auth/setup-status` → 200 `{"setupRequired":true}`（测试前）。
- 首位管理员 setup 成功（验证了 PBKDF2 100,000 次修复在真实 Worker 生效）。
- 默认 431 频道 / 578 线路 seed 成功；管理员源列表字段正确且不含上游 URL。
- CSRF、防篡改、无 cookie 代理、token 会话匹配均通过。
- **经 Cloudflare Worker 代理实际到达媒体分片的频道：**
  CCTV-1 综合、CCTV-5 体育、CCTV-13 新闻、CCTV-4 中文国际。
- 用户新建/禁用/重置密码/会话撤销、源预览/添加/默认切换/禁用、设置、
  并发限制、日预算、关闭代理、审计、登出全部通过。
- 地缘限制实测：`湖南卫视` 在 Cloudflare 出口尝试 3 条线路均返回 502
  （家庭网络下可播放）；这类频道需要备用源或不同出口，不是 PBKDF2/前端问题。
- 测试完成后已清理远程测试用户、会话、租约、用量、审计和测试源；最终
  `users=0, sources=1, source_channels=431, proxy_enabled=1`，
  `/api/auth/setup-status` 返回 `setupRequired=true`。

## 浏览器 UI 实测（本地）

- `/setup` 首次初始化 → `/live`；`/login` 错误密码与账号禁用消息展示正常。
- `CCTV-1 综合`：`#player-status-row[data-state] = playing`；
  `<video>`：`readyState=4`, `paused=false`, `videoWidth=1920`,
  `videoHeight=1080`, `currentTime` 随播放前进；HLS 同源代理正常。
- 静音按钮 `aria-pressed` 切换；收藏后刷新页面仍存在（localStorage）。
- `/admin`：用户列表/新建用户、直播源列表、预览并保存自定义源、设置读取与保存
  （保存后显示“设置已保存并立即生效”）、审计包含 `user.create`、
  `source.create`、`settings.update`、退出登录并重新登录。
- CSP 与安全响应头已启用（`public/_headers` 被 Wrangler 解析为 1 条规则），
  在 CSP 下 Hls.js 仍可播放。
- 截图：`docs/screenshots/live-playing.png`、`docs/screenshots/admin-settings.png`。

## 与交接验收清单的对应

| 验收项 | 状态 |
| --- | --- |
| 部署后 URL 打开真实页面 | 线上通过（经本机系统代理）：真实页面、`/setup` 表单、0 console/page error |
| 首位管理员登录 / 错密码 / 未登录拒绝 | 真实 Cloudflare smoke 通过（测试后已清理用户，留待用户自行 setup） |
| 新建/禁用用户、撤销会话、角色校验 | 真实 smoke + 本地 UI 通过 |
| 初始 431 频道、源状态 | 真实 D1 已 seed 431 频道 / 578 线路，并验证管理员可见 |
| 管理员添加/切换/更新源 | 真实 smoke 通过（文本预览/创建/默认/禁用）；源远程抓取与替换已有实现与单测 |
| 普通用户分组/搜索/点击播放、至少 3 频道经 Worker | 真实 smoke 验证 4 个频道经 Worker 到媒体分片；本地 UI 验证 CCTV-1 起播 |
| 未登录/过期/篡改不能开放代理 | 本地 + 真实 smoke 401/403，单测过期/篡改；目标 URL 经 AES-GCM 加密 + HMAC |
| 收藏刷新后仍存在 | 本地 UI 通过 |
| 并发限制 + 日预算 + 关闭开关 | 本地 + 真实 smoke 通过 |
| Wrangler 可复现部署、secrets 不入库 | 通过；`.gitignore` 排除 `.dev.vars` / `.cache` / `.wrangler*`；远程版本已部署 |
| 汇报 URL、测试结果、限制、管理员初始化 | `docs/deployment.md` + 交付消息 |

## 已知限制

- 当前网络直接解析 `*.workers.dev` 仍被 DNS 污染，直接访问需 VPN/代理或绑定
  自定义域名；通过系统代理和已 claim 的账号访问正常。
- Cloudflare 出口可能被部分源站按地域/线路拒绝；本次实测湖南卫视 502，
  海南卫视等地理敏感频道不保证所有出口可用。换源或自定义线路可缓解。
- 其余未实现项与交接文档一致：VOD、转码、公开注册、跨设备收藏同步、R2 快照。
