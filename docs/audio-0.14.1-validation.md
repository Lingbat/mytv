# MyTV 0.14.1 电台来源管理本地验收

日期：2026-12-25（Asia/Shanghai）
范围：本地 `dev` 工作树；未提交、未推送、未部署，未触碰 `main`、B/A D1 或线上环境。

## 1. 交付范围

- `POST /api/admin/radio/preview`：M3U/TXT 解析预览，只返回格式、台数、线路数、重复数、
  警告与脱敏样例行。
- `POST /api/admin/radio/sources`：文本或 HTTPS 远程 URL 导入，验证完成后才写快照并生效。
- `PATCH /api/admin/radio/sources/:id`：启停、名称与优先级。
- `POST /api/admin/radio/sources/:id/refresh`：URL 来源抓取解析后生成新版本；失败不改旧
  `active_version_id`，只记录脱敏错误。
- 管理后台新增独立「电台来源」标签与响应式视图；内置来源不可刷新但可启停。
- 电台数据仍独立存于 `radio_*` 表，不修改现有 `sources` 的 `live/vod` 语义，也不混入
  直播列表或点播收藏。

## 2. 解析与安全边界

- M3U 支持 `#EXTINF`、`tvg-id`、`tvg-logo`、`group-title`、`#EXTVLCOPT` 的
  user-agent/referrer；TXT 支持 `Name,URL`、`URL,Name`、单独 URL 与 `#genre#` 分组。
- 单输入最多 1 MiB、2000 台、5000 线路；只接受 http/https 公网地址，拒绝凭据、私网/
  保留地址与非法协议。
- 同一 `tvg-id` 的多 URL 合并为多线路；完全重复 URL 跳过；无 `tvg-id` 时不按名称强制合并。
- 预览、列表、错误、日志均不包含上游地址、请求头或临时令牌。
- 刷新先完整抓取、解析、写入新版本，最后单条 SQL 切换 active；写入失败会清理未激活快照。

## 3. 验收结果

| 项目 | 结果 |
|---|---|
| 后端真实内存 SQLite 测试 | 10/10 通过：M3U/TXT、多线路、去重、非法/私网/超限、预览脱敏、导入、刷新成功/失败回滚、启停、管理员/CSRF/审计 |
| 前端 Fake DOM 测试 | 8/8 通过：加载、预览、创建、启停、刷新成功/失败保留旧列表、内置不可刷新、错误脱敏、清理 |
| 本机 Chromium 后台验收 | 通过：后台标签、列表、内置不可刷新、预览脱敏、导入、启停、刷新成功/失败、390px 无横向溢出 |
| 路由接线/预缓存静态验收 | 通过：Worker 注册 `radioAdminRoutes`，后台标签挂载，PWA 预缓存 `radio-admin.js/css` |
| `npm run typecheck` | 通过 |
| `npm test -- --maxWorkers=3` | 当次检查 126 文件 / 1697 项全部通过 |
| `npm run build:pages:beta` | 本地构建通过，`wrangler.jsonc` 未改动，未执行部署 |
| 浏览器脚本 | `python3 scripts/check-radio-admin-browser.py` 通过（全部网络本地拦截） |

## 4. 状态

| 状态 | 结果 |
|---|---|
| 本地完成 | 0.14.0 与 0.14.1 |
| 已提交 | 否 |
| 已推送 | 否 |
| B 已部署 | 否 |
| A 线上实播 | 未做，本阶段未授权发布 |

未验证：0.14.2 Radio Browser 在线搜索/镜像切换/台标缓存、0.14.3 账号同步、0.14.4 续租
重连、0.14.5 真机媒体键/遥控、0.14.6 长播与发布验收。
