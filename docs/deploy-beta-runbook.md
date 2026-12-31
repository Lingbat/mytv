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

## 2026-12-31 第二轮：beta D1 0022 与每日刷新 Worker（本地实现，待部署验收）

第一轮 `b3d150c` 已部署 beta（`ced44a3e`），beta D1 已应用 `0019`–`0021`；本轮 `0022`、`mytv-beta-cron` 与自动主机发现/关联刷新代码目前按工作树核对为本地实现和测试，**beta 部署与验收待完成，A/main 未触碰**。建议顺序：先应用 `0022`，再部署 `mytv-beta-cron` 并按上文临时目录流程部署/核对 beta Pages。

### 1. 应用 beta D1 0022（需单独授权）

先确认目标仍是 beta 配置与 beta D1，再只读查看并应用迁移；不要对 A 站或 main 执行：

```sh
npx wrangler d1 migrations list DB --remote --config wrangler.beta.jsonc
npx wrangler d1 migrations apply DB --remote --config wrangler.beta.jsonc
```

等价命令为 `wrangler d1 migrations apply DB --remote --config wrangler.beta.jsonc`。执行前确认 `wrangler.beta.jsonc` 的 `d1_databases[0].database_id` 为 `4b6473f2-7b24-43cd-8604-6ebf3e114d13`（`mytv-cloudflare-beta`）；`0022_vod_source_links_and_refresh.sql` 仅新增 `vod_source_links`、`subscription_refresh_runs` 及索引，不回填订阅正文或媒体地址。迁移完成后再次 `migrations list`，确认 `0022` 已应用且无待应用项。

### 2. 部署并核对 cron Worker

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

### 3. 部署后核对与真实边界

1. 以 beta 管理员会话和 CSRF 调用 `POST /api/admin/subscriptions/refresh-due`（仅管理员；GET 返回 405），确认同一 UTC 日重复调用会跳过已完成订阅；检查 `subscription_refresh_runs` 与 `audit_log` 中的 `subscription.daily_refresh` / `vod_source.sync`（日志不得含媒体 URL、token、Cookie 或订阅正文）。
2. 在 beta 管理端真实导入老刘备或小马“百度”，不填写媒体主机；确认自动解析公开主机 `b3.bdzybf22.com`、`tsb3.bdzybf22.com`，`/vod` 来源可见且不重复显示内置 `bd`，再验证搜索→详情→选集→直连播放。
3. 验证一次主机变更刷新：重新发现并原子更新来源白名单，下一次完整加载 `/vod` 时运行时 CSP 注入新主机；若订阅抓取/解析失败，旧快照和旧主机保留；若快照成功但清单发现或写入失败，旧主机保留并记失败，不自动放宽白名单或回退 `/p/`。
4. 以上真实管理员导入、媒体播放、CSP 更新与每日 cron 调度均为 **beta 待验收项**，本地单元测试和 mock 结果不能替代线上验收。

> 若 beta D1 尚未应用 `0022`，新代码中的关联导入与每日刷新会 fail-closed 返回 503；应先完成迁移，再部署/验收新 Pages 与 cron。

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
