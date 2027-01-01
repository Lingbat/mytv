# B 站（mytv-beta）手动部署 Runbook

## 重要前提

`wrangler pages deploy` **不支持自定义 Wrangler 配置文件路径**（`--config` 会报错），它会从当前工作目录自动查找 `wrangler.jsonc`。本仓库根目录的 `wrangler.jsonc` 是 A 站配置，**不能直接在仓库根目录执行 B 站 Pages 上传**。

当前 B 站的自动生产部署、自动预览部署仍关闭。Cloudflare Pages 项目的构建配置已核对为 `build_command=npm run build:pages:beta`、`destination_dir=dist/pages`、`root_dir=/`；旧的本地绝对路径已修正，并已用 `CF_PAGES=1 CF_PAGES_BRANCH=dev npm run build:pages:beta` 模拟 Cloudflare Git 构建，确认生成 `dist/pages/_worker.js` 且使用 beta D1/服务绑定。恢复自动部署仍需单独授权并做一次真实构建验收。

## 正确部署步骤

先在目标提交上完成验证并构建 beta 产物：

```sh
cd /Users/bigcat/Documents/DeepSeekDSH/tv-source-task
git status --short --branch
npm run typecheck
npm test -- --maxWorkers=3
npm run build:pages:beta
```

创建一个只包含 B 配置的临时工作目录：

```sh
REPO=$(pwd)
TMP=$(mktemp -d /private/tmp/mytv-beta-upload.XXXXXX)
mkdir -p "$TMP/dist"
cp wrangler.beta.jsonc "$TMP/wrangler.jsonc"
cp -R dist/pages "$TMP/dist/pages"
```

确认临时配置是 B 站：

```sh
python3 - "$TMP/wrangler.jsonc" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))
print(p["name"])
print(p["d1_databases"][0]["database_id"])
print(sorted(x["binding"] for x in p.get("services", [])))
PY
```

预期为：

```text
mytv-beta
4b6473f2-7b24-43cd-8604-6ebf3e114d13
['HGHUB_BRIDGE', 'LX_RESOLVER']
```

从临时目录执行部署，显式附加当前提交：

```sh
(
  cd "$TMP"
  CLOUDFLARE_ACCOUNT_ID=<CLOUDFLARE_ACCOUNT_ID> \
  "$REPO/node_modules/.bin/wrangler" pages deploy \
    --project-name mytv-beta \
    --branch dev \
    --commit-hash "$(git -C "$REPO" rev-parse HEAD)" \
    --commit-message "Deploy $(git -C "$REPO" rev-parse --short HEAD) to mytv-beta"
)
rm -rf "$TMP"
```

## 部署后必须核对

1. Cloudflare Pages 项目 `mytv-beta` 的部署配置：
   - `d1_databases.DB.id` 必须是 `4b6473f2-7b24-43cd-8604-6ebf3e114d13`（`mytv-cloudflare-beta`）。
   - 服务绑定必须包含：
     - `HGHUB_BRIDGE -> mytv-hghub-bridge-beta`
     - `LX_RESOLVER -> mytv-lx-bridge-beta`
   - 自动部署应保持 `deployments_enabled=false`、`production_deployments_enabled=false`、`preview_deployment_setting=none`，除非另行决定恢复。
2. 最新部署：
   - 状态为 `deploy:success`；
   - `branch=dev`；
   - `commit_hash` 与预期 dev 提交一致。
3. 线上页面：
   - `https://mytv-beta.pages.dev/sw.js` 的 `PWA_VERSION` / `SHELL_CACHE` 正确；
   - `/music`、`/vod`、`/radio`、`/api/auth/setup-status` 返回正常状态；
   - 页面登录后实际调用 `/api/music/charts?platform=tx` 与 HGhub 接口，确认绑定可用。
4. 不要用 `npm run deploy` 部署 B；该命令是 A/main 的发布链路。

## 2026-12-31 第二轮：beta D1 0022、每日刷新 Worker 与自动主机发现部署记录

第一轮 `b3d150c` 已部署 beta（`ced44a3e`），beta D1 已应用 `0019`–`0021`。本轮提交 `3b674bdc67b0c811a1b9b8d36e0eb1507dd51fe9` 已推送 `origin/dev` 并部署 beta（功能部署）；随后 `1deac675ec9481ccf00bc673304b2d5acf3ab9d3` 将 `public/sw.js` 的 `SHELL_CACHE` 由 r45 bump 到 r46 并同步 PWA 测试，重新部署 beta Pages 为该轮最终版本 `e751b96f-78d6-47fd-82e2-8c1d87965262`。A/main、A 站与 A D1 未触碰，Pages 自动部署保持关闭。以下命令保留为同环境复核/重放步骤。

### 已部署事实（只读核对）

- **beta D1：** 已应用 `migrations/0022_vod_source_links_and_refresh.sql`；`vod_source_links` 与 `subscription_refresh_runs` 两表存在，`d1_migrations` 最新三条为 `0022`/`0021`/`0020`，迁移后提示 `No migrations to apply!`。
- **beta Pages（`mytv-beta`）：** 该轮最终部署 `e751b96f-78d6-47fd-82e2-8c1d87965262`，commit `1deac67`、`branch=dev`、production，URL `https://e751b96f.mytv-beta.pages.dev` / 正式域名 `https://mytv-beta.pages.dev`（含 `public/sw.js` r46 壳缓存 bump 与 PWA 测试同步）；此前功能部署为 `3e0797fb-5917-4e84-acd6-c4ae259c3131`，commit `3b674bd`。D1 仍为 `4b6473f2-7b24-43cd-8604-6ebf3e114d13`，服务绑定 `HGHUB_BRIDGE`/`LX_RESOLVER`，自动部署保持关闭。
- **cron Worker：** `mytv-beta-cron` 已部署（version `67bba4da-b887-4e77-b909-123998436216`，100% 流量），绑定 beta D1，cron `23 3 * * *` UTC，Observability 开启、handlers=`["scheduled"]`；未手动触发真实刷新。
- **线上只读核对：** `GET /vod` 返回 200 `text/html` 且 HTTP CSP 含 `media-src`/`connect-src`；`/assets/subscriptions.js` 含“正在解析媒体主机并导入”且不含 `data-import-media-host`；`/api/auth/setup-status` 返回 200 `{"setupRequired":false}`；匿名 `POST /api/admin/subscriptions/refresh-due` 返回 401；`/sw.js` 返回 200。

### 1. 复核 beta D1 0022

先确认目标仍是 beta 配置与 beta D1，再只读查看；不要对 A 站或 main 执行：

```sh
npx wrangler d1 migrations list DB --remote --config wrangler.beta.jsonc
```

如需在另一环境重放迁移，等价命令为 `wrangler d1 migrations apply DB --remote --config wrangler.beta.jsonc`。执行前确认 `wrangler.beta.jsonc` 的 `d1_databases[0].database_id` 为 `4b6473f2-7b24-43cd-8604-6ebf3e114d13`（`mytv-cloudflare-beta`）；`0022_vod_source_links_and_refresh.sql` 仅新增 `vod_source_links`、`subscription_refresh_runs` 及索引，不回填订阅正文或媒体地址。迁移完成后再次 `migrations list`，确认 `0022` 已应用且无待应用项。

### 2. cron Worker 复核

```sh
npm run deploy:cron:beta
# 等价于：wrangler deploy --config wrangler.beta-cron.jsonc
```

核对 `wrangler.beta-cron.jsonc` 与服务状态：

- Worker 名为 `mytv-beta-cron`，入口为 `src/worker/cron.ts`；
- D1 绑定 `DB` 与 beta Pages 相同，均为 `4b6473f2-7b24-43cd-8604-6ebf3e114d13`；
- cron 触发器为 `23 3 * * *`（每天 03:23 UTC）；
- 不使用根 `wrangler.jsonc`，不运行 `npm run deploy`，不触碰 A/main 或 A D1；
- 查看 Worker 部署记录、触发器与 Observability 日志，确认首次调度或手动触发能写入 `subscription_refresh_runs` 及审计。

### 3. 已核对范围与待验收边界

1. **待验收：管理员刷新。** 以 beta 管理员会话和 CSRF 调用 `POST /api/admin/subscriptions/refresh-due`（仅管理员；GET 返回 405），确认同一 UTC 日重复调用会跳过已完成订阅；检查 `subscription_refresh_runs` 与 `audit_log` 中的 `subscription.daily_refresh` / `vod_source.sync`（日志不得含媒体 URL、token、Cookie 或订阅正文）。
2. **待验收：真实导入与播放。** 在 beta 管理端真实导入老刘备或小马“百度”，不填写媒体主机；确认自动解析并保存公开主机，`/vod` 来源可见且不重复显示内置 `bd`，再验证搜索→详情→选集→直接播放及 45 秒续租。
3. **待验收：主机变更。** 验证一次主机变更刷新：重新发现并原子更新来源白名单，下一次完整加载 `/vod` 时运行时 CSP 注入新主机；若订阅抓取/解析失败，旧快照和旧主机保留；若快照成功但清单发现或写入失败，旧主机保留并记失败，不自动放宽白名单或回退 `/p/`。
4. **待验收：每日调度。** 确认每日 cron 实际调度执行并产生幂等、失败保旧与可查询审计；本地单元测试、mock 与本次只读核对均不能替代线上验收。
5. **本地真实上游探测口径。** 2026-12-31 本地公开百度 CMS 探测在将读取上限提高到 3 MiB 后曾成功解析出 `b3.bdzybf22.com`、`tsb3.bdzybf22.com` 及元数据中的 `b2.bdzybf22.com`、`vod6.bdzybf11.com`，但本地 DoH 不稳定，后续复跑返回 502 `vod_media_host_unresolved`（错误已脱敏）；这是**本地真实上游探测有成功与失败两种记录，beta 真实链路待验收**。

以上真实管理员导入、自动解析/保存、`/vod` 选择、搜索→详情→选集→播放、主机变更后的白名单/CSP 自动更新与每日 cron 实际调度仍是待验收项。迁移未应用时，新代码中的关联导入与每日刷新会 fail-closed 返回 503；本次 beta 已应用 `0022` 并核对无待应用迁移。

## 2027-01-01 补强：主机发现 DoH 回退、诊断与已知主机兜底部署记录

2027-01-01 补强提交 `b2e17c085f2e3aa531e96ece741abc31ea1c524e` 已推送 `origin/dev` 并仅部署 beta（A/main、A 站与 A D1 未触碰，Pages 自动部署保持关闭；无新 D1 迁移）。针对用户在 beta 导入老刘备/小马“百度”时报“读取该来源 CMS 元数据失败”及担心 4 主机上限把 `tsb3` 挤出的反馈，曾使用临时 beta 诊断路由（随后已还原/删除，未留 D1 数据）在 Cloudflare 边缘实测：`cloudflare-dns.com` DoH 5 ms、`dns.google` 45 ms、`1.1.1.1` DoH 5 ms、直接 CMS 122 ms / 167,932 字节、`safeFetchText` 4 s 与 12 s 均 179–193 ms 成功——**当时未能复现失败，判断更可能是瞬时上游/网络波动**，仍按反馈完成确定性加固。

### 已部署事实（只读核对）

- **beta Pages（`mytv-beta`）：** 最终部署 `f70f1d15-ee49-4f56-a483-6a7e5c897898`，commit `b2e17c0`、`branch=dev`、production，URL `https://f70f1d15.mytv-beta.pages.dev` / 正式域名 `https://mytv-beta.pages.dev`；D1 仍为 `4b6473f2-7b24-43cd-8604-6ebf3e114d13`，服务绑定 `HGHUB_BRIDGE`/`LX_RESOLVER`，无新迁移，自动部署保持关闭。诊断期间临时探测部署为 `2076abfd-4e7c-416a-ab3c-d568a1bbf059`，随后还原部署 `c437a77c-cc4b-4f0e-ba59-f5ce5f0f4a21`，最终为 `f70f1d15`；临时路由已删除。
- **cron Worker：** `mytv-beta-cron` 重新部署，新 version `13d2d899-199f-4ea6-9075-c72067cf5708`（100% 流量），绑定 beta D1，cron `23 3 * * *` UTC，Observability 开启、handlers=`["scheduled"]`；未手动触发刷新。
- **线上只读核对：** `GET /vod` 返回 200 且 HTTP CSP 含 `media-src`/`connect-src`；`/assets/subscriptions.js` 含“正在解析媒体主机并导入”且不含 `data-import-media-host`；`/sw.js` 的 `SHELL_CACHE` 含 `-r46`；`/api/auth/setup-status` 返回 200；匿名 `POST /api/admin/subscriptions/refresh-due` 返回 401；匿名 `GET /api/vod/sources` 返回 401。

### 1. 本轮代码加固口径

- **CMS 超时（4 s→12 s）与备用 DoH：** 导入/刷新主机发现 CMS 元数据读取超时由 4 s 调整为 12 s；CMS 每次 3 MiB 上限、无重定向与 HLS 64 KiB / 3.5 s / 最多 3 次 / 最多一级变体预算均不变。`safe-fetch` 主 DoH 仍为 `cloudflare-dns.com/dns-query`，新增备用 `dns.google/resolve`，仅在主返回不可用/网络失败/非 2xx 时按 A/AAAA family 串行回退；主成功不调用备用，单次 1200 ms，fail-closed、缓存行为不变。
- **失败诊断原因：** CMS 两次读取均失败且无已知映射时返回 502 `vod_media_host_unresolved`，错误消息给出脱敏原因（域名安全预检暂不可用 / 请求超时 / 源站请求失败 / 响应超过大小上限 / 源站重定向已拒绝 / 地址未通过安全校验 / 响应解析失败），不含 URL、签名或上游原文；`console.error("vod_host_discovery_cms_failed")` 只记录 code 数组。
- **已知映射兜底与主机优先级：** 仅一条经真实证据验证的映射：百度 C09（老刘备/小马共用 CMS `https://api.apibdzy.com/api.php/provide/vod/`）→ `b3.bdzybf22.com`、`tsb3.bdzybf22.com`、`b2.bdzybf22.com`、`vod6.bdzybf11.com`；逐项经 `normalizeMediaHost` 校验、去重且 ≤4。仅在 CMS 两次读取失败或清单确认失败时启用（CMS 成功但无合规候选仍 422 不兜底），导入审计额外记录 `fallback: true`，不添加未验证映射。主机顺序为 `metadataHosts[0]` → `manifestHosts` → 已知失败兜底 → 其余 `metadataHosts`，确保 `tsb3` 不被 `b2`/`vod6` 等次要元数据主机挤出前 4；仍保持精确主机白名单、不放宽 `https:`/`*`、不自动静默回退 `/p/`。

### 2. 复核命令与范围

沿用上方“正确部署步骤”的临时 B 配置目录流程；仅复核现状时不要重新部署、不要手动触发刷新：

```sh
CLOUDFLARE_ACCOUNT_ID=<CLOUDFLARE_ACCOUNT_ID> ./node_modules/.bin/wrangler pages deployment list --project-name mytv-beta | head -14
CLOUDFLARE_ACCOUNT_ID=<CLOUDFLARE_ACCOUNT_ID> ./node_modules/.bin/wrangler deployments list --name mytv-beta-cron
```

确认 `mytv-beta` 最新部署为 `f70f1d15-ee49-4f56-a483-6a7e5c897898`（commit `b2e17c0`、`branch=dev`），`mytv-beta-cron` 为 version `13d2d899-199f-4ea6-9075-c72067cf5708`（100%），且 D1/服务绑定仍为上述 beta 值。不要对 A 站或 `main` 执行。

### 3. 已核对范围与待验收边界

1. **待验收：真实导入与播放。** 在 beta 管理端真实导入老刘备或小马“百度”，不填写媒体主机；确认自动解析并保存公开主机（包含 `b3.bdzybf22.com`、`tsb3.bdzybf22.com`），`/vod` 来源可见且不重复显示内置 `bd`，再验证搜索→详情→选集→直接播放及 45 秒续租。
2. **待验收：失败诊断与已知兜底。** 在上游失败场景确认错误消息为脱敏原因、日志仅含 code 数组；对百度 C09 复核 CMS 两次读取失败或清单确认失败时使用已知映射并记录审计 `fallback: true`；CMS 成功但无合规候选仍返回 422，不启用兜底。
3. **待验收：主机变更与每日调度。** 验证一次主机变更刷新：重新发现并原子更新来源白名单，下一次完整加载 `/vod` 时运行时 CSP 注入新主机；若订阅抓取/解析失败，旧快照和旧主机保留；若快照成功但清单发现或写入失败，旧主机保留并记失败，不自动放宽白名单或回退 `/p/`。确认每日 cron 实际调度执行并产生幂等、失败保旧与可查询审计。
4. **本地验证。** `npm run typecheck`、`npm test -- --maxWorkers=3`（199 个测试文件 / 2876 项全通过）、`npm run build:pages:beta` 均通过；本地测试与只读核对不能替代 beta 真实验收。
5. **边界。** 2027-01-01 边缘诊断未能复现失败（DoH 5/45/5 ms，CMS 122 ms/167,932 字节，`safeFetchText` 4 s 与 12 s 均 179–193 ms 成功，倾向瞬时上游/网络波动）；真实管理员导入、自动解析保存、`/vod` 选择、搜索→详情→选集→直连播放、45 秒续租、主机变更后 CSP 自动更新与每日 cron 实际调度仍**待用户在 beta 重试验收**。运行时 CSP 仍是启用来源的全局精确主机并集，不是逐来源隔离；TVBox Spider 仍不可运行。

## 2027-01-01 播放所有权修复部署记录

2027-01-01 播放所有权修复提交 `0ae9f5856fe169c2affa5ed83ff8218b09718a1c`（`fix(playback): give video exclusive media ownership over audio dock`）已推送 `origin/dev` 并仅部署 beta；A/main、A 站与 A D1 未触碰，未新增 D1 迁移，Pages 自动部署保持关闭。

### 已部署事实（只读核对）

- **beta Pages（`mytv-beta`）：** 部署 `3fd0acdf-74ba-43f1-91eb-37a1e9a57357`，commit `0ae9f58`、`branch=dev`、production，URL `https://3fd0acdf.mytv-beta.pages.dev` / `https://mytv-beta.pages.dev`。D1 仍为 `4b6473f2-7b24-43cd-8604-6ebf3e114d13`，服务绑定仍为 `HGHUB_BRIDGE`/`LX_RESOLVER`。
- **壳缓存：** `public/sw.js` 与 `scripts/build-pages.mjs` 的 `SHELL_CACHE` 由 `-r46` 升至 `-r47`，`PWA_VERSION` 不变。
- **线上只读核对：** `/sw.js` 的 `SHELL_CACHE` 含 `-r47`；`/assets/audio-session.js` 含 `suspendForVideo` 新逻辑（`Video owns playback now`）；`/assets/audio-dock.js` 含 `hasActiveVideoPlayback`；`/assets/app.js` 含 `bindVideoPlaybackOwnership`；`/vod` 返回 200 且 CSP 正常；`/api/auth/setup-status` 返回 200。

### 本地验证

`npm run typecheck`、`npm test -- --maxWorkers=3`（199 个测试文件 / 2883 项全通过）、`npm run build:pages:beta` 均通过。

本地 Playwright 回归使用真实 `public/` 前端与拦截 mock（非 beta）：`python3 scripts/check-radio-library-browser.py` 12 项 PASS；`python3 scripts/check-music-browser.py` 33 项 PASS；一次性跨媒体脚本 7 项 PASS——视频 playing 后 Dock 隐藏并进入 idle、音频 `/api/play`/`stop` 释放租约、按空格不生成新 `audioType=/api/play` 且 `defaultPrevented=false`、存在视频时再点电台可恢复电台播放、移除视频后空格恢复电台暂停/播放、hidden 视频不影响音频空格。临时脚本已删除。

### 未验证边界

1. beta 线上真实浏览器跨媒体交互尚未验收；本地 Playwright 结果为拦截 mock 回归。
2. 未用真实 `/live`、`/vod` 控制器验证“音频开播主动停止视频”的完整链路，仅核对代码中存在 `onBeforePlay → activeVideoStop()`。
3. 未验证真实媒体设备、自动播放策略与 Safari/iOS。

## 2026-12-27 错绑事件记录与防止复发

本次操作中曾误在仓库根目录执行 `wrangler pages deploy`，Wrangler 读取了根 `wrangler.jsonc`（A 配置）而不是 `wrangler.beta.jsonc`，导致一次临时部署把 B 项目的 D1 绑定改成了 A D1，并移除了服务绑定。发现后已立即用只含 B 配置的临时目录重新部署，恢复：

- B D1：`mytv-cloudflare-beta`（`4b6473f2-7b24-43cd-8604-6ebf3e114d13`）
- 服务绑定：`HGHUB_BRIDGE`、`LX_RESOLVER`

错绑窗口内对 A D1 的只读检查：

- 新增 4 条 `auth.login` 审计和 4 个 session，涉及 1 个已有用户；
- `account_items` 非空同步项分组数量与此前快照一致（共 130 条）；
- `usage_daily` 代理请求总数未变（仍为 5,722）；
- 错绑窗口内没有新增播放租约；
- 无法仅凭聚合统计证明已有同步项的值绝对未被刷新；未删除新增 session/审计记录，保留为事实记录。

**防复发规则：不要在任何时候于仓库根目录直接对 `mytv-beta` 执行 `wrangler pages deploy`；必须使用本文件中的临时 B 配置目录流程。**
