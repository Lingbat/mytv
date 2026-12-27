# MyTV 仓库重组计划（2026-12-26）

状态：**已完成并合入 `dev`；B 站已按正确配置手动部署；A/main 未动，B 自动部署仍关闭。部署与错绑事件见 `docs/deploy-beta-runbook.md`。**
工作分支：`reorg/monorepo`（已合入 `dev`，基线 `6e494be`）
目标仓库：`git@github-dayedaqing:Lingbat/mytv.git`（GitHub 仓库为 **public**）

## 1. 冻结状态核实

### 1.1 B 站（Cloudflare Pages）

只读核对 `mytv-beta` 项目当前配置：

- production branch：`dev`
- `source.config.deployments_enabled = false`
- `source.config.production_deployments_enabled = false`
- `preview_deployment_setting = none`
- 冻结时最新生产部署：`624fea59-202a-488d-b5d9-59a4011012a2`，源提交 `0ef867d`，状态 `deploy/success`（最终部署见 runbook）
- 没有修改 D1、绑定、Tunnel、VPC、环境变量或当前生产部署。

结论：**B 的自动生产/预览部署当前已冻结，线上版本保持不变。** 发布时如需更新 B，必须显式人工部署；恢复自动部署另行确认。

### 1.2 A 站（GitHub Actions → Direct Upload）

- `mytv-live` 是 Direct Upload Pages 项目，没有 Cloudflare Git 自动部署配置。
- GitHub Actions workflow：`.github/workflows/deploy-production.yml`，workflow id `461946875`，当前状态 active。
- 只读检查最近 8 次运行均为 `completed/success`，没有进行中的运行。
- workflow 仅在 `main` 的 push/manual dispatch 上执行 A 部署；`dev` 推送只跑检查、不部署。
- **本次不修改 `main`、不推送 `main`、不手动触发 workflow。** 本地冻结策略：重组完成前不合并任何分支到 `main`。
- 备注：当前工具/凭据未对 GitHub Actions 做远端禁用写入；若需要“即使误推 main 也不部署”的硬冻结，需要用户在 GitHub 仓库 Actions 页面手动 Disable workflow，或提供具备 Actions 管理权限的凭据后再执行。

## 2. 已完成：隔离 0.15.7.1

`0.15.7.1` 修复没有与仓库重组混在同一个提交中：

- 本地分支：`fix/music-0.15.7.1`
- 提交：`cd26cf2 Fix music discovery cold start concurrency`
- 内容：Worker discovery wait/lease、前端 503 自动重试、PWA `r32`、测试与 `docs/music-0.15.7.1-validation.md`
- `dev` 仍停在 `origin/dev` 对应提交 `6e494be`，没有把该提交混入重组分支
- `reorg/monorepo` 从 `dev`/`6e494be` 独立创建

后续如需上线，单独合并 `fix/music-0.15.7.1`，不要与 HGhub 目录迁移混为一个变更集。

## 3. 重组目标与非目标

### 目标

1. 把活跃运行时代码放进一个可被本地/云端 Agent 共同读取的仓库。
2. 保持 `main`/`dev` 双分支和 A/B 部署边界。
3. 让 Worker、Bridge、Go HGhub 服务、部署模板与契约在同一仓库中可审计。
4. 为后续 TVBox Spider 网关、LX Resolver 演进提供统一 `services/` 结构。

### 非目标

- 不把 `mytv-main-live` 作为文件目录导入仓库；它是同一仓库 `main` 的 Git worktree。
- 不把 `MyTV-Archive` 导入公开仓库；其中有 D1 备份、历史源与线上信息。
- 不在本次重组中改变 A/B D1、ECS 服务、Tunnel、VPC、生产配置或用户数据。
- 不把真实第三方插件、registry、service.env、token、Cookie、签名 URL 放入仓库。
- 不先移动现有 `public/`、`src/`、`services/lx-resolver/`、`deploy/lx-bridge/` 路径，避免影响现有构建与发布。

## 4. 目标目录结构

```text
mytv/
├── public/
├── src/worker/
├── migrations/
├── tests/
├── docs/
├── deploy/
│   └── lx-bridge/
├── services/
│   ├── lx-resolver/
│   └── hghub/                    # 下一步从本地服务仓库导入
│       ├── *.go / go.mod
│       ├── CONTRACT.md
│       ├── bridge/               # Worker bridge + Node tests
│       ├── deploy/               # systemd/preflight 示例
│       └── docs/                 # 脱敏后的验证说明
└── .github/workflows/
```

路径迁移原则：

- 先原地保留 `services/lx-resolver/` 与 `deploy/lx-bridge/`，本轮不改名。
- HGhub 作为 `services/hghub/` 一棵子树迁入，内部保持 Go module 与 bridge 结构。
- `mytv-main-live` 不做目录导入，继续作为本地 worktree 或云端 clone 的 `main` checkout。

## 5. 分包实施步骤

### Phase A：冻结与隔离（本轮已完成）

1. 核实 B 自动部署关闭、最新部署成功且保持不动。
2. 核实 A 没有进行中的 GitHub Actions 运行；不触碰 `main`。
3. 将 `0.15.7.1` 隔离到本地 `fix/music-0.15.7.1` 分支并提交 `cd26cf2`。
4. 从 `dev` 创建 `reorg/monorepo`，把项目总览与重组方案/审计放在独立文档提交中。

### Phase B：脱敏与导入前确认（已完成）

1. 对 `mytv-hghub-service` 当前树和全部 15 个历史提交做审计。
2. 确认公开/私有文件边界，决定采用：
   - **推荐：干净快照导入**（不带旧 Git 历史）；
   - 仅当完整历史审计确认无运维/环境敏感信息时，才考虑 `git subtree` 保留 15 个提交。
3. 用户确认审计结果和拟迁入白名单后，才实际创建 `services/hghub/`。

### Phase C：在 `reorg/monorepo` 执行导入与适配（已在工作树完成）

1. 从清洁的本地 `mytv-hghub-service` 当前树复制 allowlist 文件到 `services/hghub/`，不复制 `.git`。
2. 生成脱敏配置：
   - `bridge/wrangler.beta.jsonc`：不迁入真实 service ID；改成占位符示例或 `wrangler.beta.example.jsonc`；
   - 真实回环端口/服务名保持通用示例，不写真实 ECS 主机、完整地址、token；
   - `VALIDATION.md` / `DEPLOY_REVIEW.md`：迁入脱敏摘要或放入私有运维仓库，不复制原始环境观察。
3. 修正引用路径：
   - `services/hghub/bridge/check-pages.mjs` 与 `check-managed.mjs` 的 `../../tv-source-task/dist/pages/_worker.js` 改为 monorepo 根相对路径或可配置环境变量；
   - `deploy/README.md`、`deploy/managed.md` 中“相邻 tv-source-task”改为仓库根目录。
4. 增加/调整仓库文档：
   - 根 `AGENTS.md`：分支、发布冻结、敏感边界、测试命令；
   - `README.md` 或 `docs/ARCHITECTURE.md`：链接到 Project Handbook；
   - `services/hghub/README.md`：与主仓库 CI/部署关系。
5. 保留原 `mytv-hghub-service` 仓库作为本地对照，验证完成并确认无回滚需求前不删除。

### Phase D：CI 与全量本地验证（本地通过）

建议 CI 拆成两个 job：

1. `web-and-worker`（现有）：`npm ci`、typecheck、Vitest、Pages build。
2. `hghub`（新增）：`go vet ./...`（或 `go test ./...`）、`go test -race ./...`、bridge Node 测试。

本地验收命令：

```sh
cd /Users/bigcat/Documents/DeepSeekDSH/tv-source-task

npm run typecheck
npm test -- --maxWorkers=3
npm run build:pages:beta
(cd services/hghub && go test ./...)
(cd services/hghub && go test -race ./...)
node --test services/hghub/bridge/worker.test.mjs
node --test services/hghub/bridge/worker.refresh.test.mjs
node services/hghub/bridge/check-pages.mjs
node services/hghub/bridge/check-managed.mjs

git diff --check
git status --short --branch
```

另加一次**敏感信息静态检查**：

- 禁止 `ghp_`/`gho_`/`sk-`/AKIA 类真实 token、私钥、`Bearer <长值>`、真实 `service_id`/account ID；
- 禁止真实 `service.env`、D1 SQL、插件源码、Media URL/Cookie；
- 检查所有新增文档不包含真实 ECS 主机名、私网地址、管理员凭据。

### Phase E：一次性落地（用户确认后）

1. 在本地 `reorg/monorepo` 完成并复核 diff。
2. 单独把 `fix/music-0.15.7.1` 与 `reorg/monorepo` 的提交合入 `dev`（可拆成两个 PR/提交，便于回滚）。
3. 推送到 `dev` 或开 PR；B 自动部署仍保持关闭（若仍关闭），A/main 不动。
4. 检查 GitHub Actions 检查结果。
5. 确认后再人工决定：
   - 恢复 B 自动部署或使用已验证的 Direct Upload；
   - 是否将 0.15.x 带到 `main` / A。
6. 部署后核验：Pages 源提交、`_worker.js`、`HGHUB_BRIDGE`/`LX_RESOLVER` 绑定、`/sw.js`、`/api/auth/setup-status` 与关键页面。

## 6. 回滚预案

- 本地：`git switch dev` 即回到 `6e494be`；`reorg/monorepo` 与 `fix/music-0.15.7.1` 都是独立本地分支。
- 远端：尚未推送新分支/提交；线上 B/A 部署未改变。
- 导入后若发现敏感内容：从 `dev` revert 对应提交；不要重写已公开历史，先移除文件、轮换任何暴露凭据，再评估历史清理。
- HGhub 原目录和原 Git 历史在确认前保留，不删除。

## 7. 用户确认与下一步

用户已确认：

1. 接受 **HGhub 仅导入当前脱敏快照、不带 15 个旧提交历史**。
2. 接受在公开仓库放入**脱敏后的 systemd/部署模板**；真实 VPC/service ID 与生产运维信息仍只留在私有运维位置。

已按确认完成 Phase C/D；下一步等待用户确认后再执行 Phase E（本地 commit 推送/分支合并/是否人工部署 B），在此之前不触碰远程或线上。
