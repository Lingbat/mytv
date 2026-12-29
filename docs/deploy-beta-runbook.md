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
