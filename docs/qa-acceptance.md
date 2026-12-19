# v1 QA / 验收记录

测试日期：2026-12-19。测试环境：macOS + Node 26 + Wrangler 4.176
（本地 workerd/Miniflare D1）+ Google Chrome 158（Playwright）。

## 自动化检查（全部通过）

| 检查 | 结果 |
| --- | --- |
| `tsc --noEmit` | exit 0 |
| `vitest run` | 5 个测试文件 / 15 个测试全部通过 |
| 本地 `npm run smoke` | 18 个阶段全部通过 |
| Playwright UI（第一轮） | 431 频道加载、CCTV-1 起播、静音、收藏刷新持久化、admin 页；0 console/page error |
| Playwright UI（第二轮） | 增加 CSP 下起播、管理员新建用户、源预览→保存、设置保存、审计、登出再登录；0 console/page error，0 failed request |

## 本地 smoke（实际 HTTP / Worker / D1 / 上游流）

- 默认种子：`src_default`，**431 频道 / 578 条线路 / 22 分组**；`channelCount` 与
  `urlCount` 和 D1 一致。
- 首位管理员 setup、错误初始化码、重复 setup、错误密码、登录、`/api/me`。
- 未登录 API 401；普通用户访问 `/api/admin/users` 403。
- CSRF 缺失 403；篡改签名 token 403；无 cookie 访问签名代理 401。
- `/api/play` 返回 opaque 频道 ID + 签名同源 `/p/...` 地址；播放列表内 URI 全部
  被重写为 `/p/...`；播放列表/子清单/分片真实经过代理，最终拿到非空媒体字节。
- 频道实测：CCTV-1 综合（节目源首选线路）、CCTV-5 体育、湖南卫视；
  海南卫视首条 HLS 线路当前 502，经第 3 条线路成功，验证了备用线路回退。
- 租约复用；`maxConcurrent=1` 时第二路 429 `concurrency_limit`；
  `dailyUserLimit=1` 时 429 `daily_limit`；预算恢复/停止租约正常。
- `proxyEnabled=false` 时 `/api/play` 403 `proxy_disabled`，恢复后可播。
- 管理员新建/禁用普通用户；禁用后旧 session `/api/me` 立即 401；
  重置密码后旧 session 401、旧密码 401、新密码可登录。
- 直播源 preview（文本 1 频道）→ 创建 → 设默认 → 恢复默认 → 禁用；
  所有管理 DTO 均不含上游 URL。
- 设置、usage（全局/按用户/租约数）、审计日志、登出。

## 浏览器 UI 实测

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
| 部署后 URL 打开真实页面 | 已部署；**当前网络的 `workers.dev` DNS 污染 / Turnstile 阻止线上浏览器验收**，需 claim + 自定义域名或换网络后确认 |
| 首位管理员登录 / 错密码 / 未登录拒绝 | 本地通过；线上待域名/网络可用后复测 |
| 新建/禁用用户、撤销会话、角色校验 | 本地 API + UI 通过 |
| 初始 431 频道、源状态 | 本地 seed 通过；线上首次请求会 seed（D1 初始为空，未收到请求） |
| 管理员添加/切换/更新源 | 本地通过（文本预览/创建/默认/禁用；远程 fetch 与内容替换有单测/实现） |
| 普通用户分组/搜索/点击播放、至少 3 频道经 Worker | 本地 API 实测 4 频道，UI 实测 CCTV-1 起播 |
| 未登录/过期/篡改不能开放代理 | 本地 401/403、单测过期/篡改；实现使用加密目标 + HMAC + session 校验 |
| 收藏刷新后仍存在 | UI 通过 |
| 并发限制 + 日预算 + 关闭开关 | 本地通过 |
| Wrangler 可复现部署、secrets 不入库 | 通过；`.gitignore` 排除 `.dev.vars` / `.cache` |
| 汇报 URL、测试结果、限制、管理员初始化 | `docs/deployment.md` + 交付消息 |

## 已知未完成/限制

- 真实 Cloudflare 部署的网络可达性/浏览器端到端：受当前网络对
  `workers.dev` 的 DNS 污染与 Cloudflare 人机验证影响，未能在本机完成。
- 其余未实现项与交接文档一致：VOD、转码、公开注册、跨设备收藏同步、R2 快照。
- 源站地域/出口限制：Cloudflare 出口可能被部分源站 403/限速；需在可用网络
  中进一步实测。
