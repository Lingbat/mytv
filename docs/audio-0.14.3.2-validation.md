# MyTV 0.14.3.2 电台管理增强与电台 A/B 同步本地验收

日期：2026-12-25（Asia/Shanghai）
范围：本地 `dev` 工作树，版本 `0.14.3.2`。在 0.14.3.1 已部署 B 的基础上补齐电台管理的编辑、内容更新、删除与电台范围 A/B 同步；A 正式站和两套 D1 未直接修改。

## 1. 交付内容

### 电台管理编辑、内容更新与删除

- 来源卡片新增“编辑”：可修改名称、优先级和启停状态，走现有 `PATCH /api/admin/radio/sources/:id`，保留版本快照、用户收藏和历史。
- 来源卡片新增“更新内容”（非内置、非 URL 来源）：粘贴新的 M3U/TXT，先走 `/api/admin/radio/preview` 脱敏预览，再调用 `POST /api/admin/radio/sources/:id/content` 生成新版本；校验或写入失败时旧 active version 继续生效。
- 来源卡片新增“删除”（非内置）：`DELETE /api/admin/radio/sources/:id`，按依赖顺序清理健康记录、线路、电台、版本和来源行；用户账号的收藏/历史记录不在这里删除，只会因目录下线而无法继续播放该来源。
- URL 来源新增“更换地址”：`POST /api/admin/radio/sources/:id/url`，服务端先对新 HTTPS 地址执行安全抓取和完整解析，成功后才切换版本、`remote_url` 与 `input_kind`；抓取/校验/激活失败时旧版本和旧地址继续生效。页面不回显当前上游地址。
- 内置种子来源保护：可以启停和编辑显示信息，但不可更新内容、更换地址或删除；后端返回 `409 radio_builtin_readonly`，前端不提供内容/地址/删除按钮。
- URL 来源的“刷新”仍用于从已保存地址重新生成版本；直接文本内容更新只适用于非 URL 来源，避免旧 remoteUrl 与新文本不一致（后端返回 `409 radio_url_content_update_unsupported`）。

### 电台范围 A/B 配置同步

- 电台管理页直接挂载“电台 A/B 配置同步”卡片，复用统一的导出/预览/确认导入流程；该入口只接受 `type: "radio"` 配置包，混合直播项会被前端拒绝。
- `GET /api/admin/source-config/export?type=radio` 只导出电台源；全量入口仍保留在“视频源”页。
- 预览/导入增加内置源冲突保护：与内置种子同名的导入项返回 `conflict` + `existing_builtin_source`，不会覆盖内置内容或默认源。
- 配置包导出、预览、导入、审计仍不返回远程 URL、正文、请求头或令牌；导出文件本身包含管理员明确导出的来源配置，需由管理员保管。

### 接口与安全边界

- 新增/调整路由：
  - `DELETE /api/admin/radio/sources/:id`
  - `POST /api/admin/radio/sources/:id/content`
  - `POST /api/admin/radio/sources/:id/url`
  - `GET /api/admin/source-config/export?type=live|radio`
- 全部要求管理员会话；修改/删除/导入要求 CSRF；响应和审计不包含原始 URL、内容或请求头。
- 删除及内容更新会对当前 D1 生效；A/B 另一环境不会自动变化，仍需通过配置包显式导入。

## 2. 验收结果

| 项目 | 结果 |
|---|---|
| 类型检查 | `npm run typecheck` 通过 |
| 全量应用单测 | `npm test -- --maxWorkers=3`：133 个文件、1,785 项全部通过 |
| 本地 beta 构建 | `npm run build:pages:beta` 通过，`wrangler.jsonc` 未改动 |
| 电台管理浏览器回归 | `python3 scripts/check-radio-admin-browser.py` 通过：内置保护、编辑、内容预览/更新、更换远程地址、删除、刷新、电台范围 A/B 导出/预览/导入、移动端 |
| 全量配置同步浏览器回归 | `python3 scripts/check-source-config-sync-browser.py` 通过：全量导出下载、预览脱敏、确认导入、冲突禁用、CSRF、移动端 |
| 原有电台播放/库/直播治理回归 | `check-radio-browser.py`、`check-radio-library-browser.py`、`check-live-source-governance-browser.py` 在 0.14.3.1 已通过；本阶段只改管理页与导出过滤，未改动 AudioSession/播放协议 |
| 差异检查 | `git diff --check` 通过 |

## 3. 未验证与边界

- 真实登录态 B 上的电台编辑/删除/内容更新和 A/B 导入需要用户在 `mytv-beta.pages.dev/admin?tab=radio` 实测；本阶段浏览器回归使用拦截接口。
- 电台删除不会级联删除账号同步的收藏/最近收听记录；这是有意的用户数据隔离，用户以后重新导入同名来源时记录仍可显示。
- 电台导出仍从 active `radio_stations`/`radio_streams` 重建 M3U，M3U/EXTVLCOPT 不可表达的请求头不会跨环境保留。
- 0.14.4 的续租、自动重连、备用线路、定时刷新与按需健康检查仍未实现；0.14.5 的睡眠定时、锁屏/蓝牙真机能力矩阵与遥控选台仍待专项验收；A 正式发布未做。

## 4. 状态

| 状态 | 结果 |
|---|---|
| 本地完成 | 0.14.3.2 电台管理增强与电台 A/B 同步本地实现与验收 |
| 已提交 | 见 `git log` 本次交付提交 |
| 已推送 | 仅 `dev` 测试分支，不触碰 `main` |
| B 已部署 | 由 `dev` 推送触发 Cloudflare Pages，交付时核对 |
| A 已部署 | 否 |
| 线上实播验收 | 待用户在 B 测试 |
