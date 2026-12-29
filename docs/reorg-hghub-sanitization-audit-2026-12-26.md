# HGhub 服务迁入公开仓库脱敏审计（2026-12-26）

对象：`/Users/bigcat/Documents/DeepSeekDSH/mytv-hghub-service`
目标：`Lingbat/mytv`（**public** 仓库）的 `services/hghub/`
状态：**审计完成，已按快照导入方案迁移到 `services/hghub/` 并合入 `dev`；B 最终部署见 `docs/deploy-beta-runbook.md`。**

## 1. 仓库事实

- 独立本地 Git 仓库，当前分支 `dev`，HEAD `7b3454a`，工作树干净。
- `remote -v` 为空：没有配置远端仓库。
- 历史提交数：15；Git 对象体积约 884 KiB；当前跟踪文件约 79 个。
- 语言：Go 服务（模块 `mytv/hghub`，`go 1.27.1`）+ Node ESM Bridge/测试 + Python/Shell 部署辅助脚本。
- 未发现第三方二进制、插件源码、`node_modules`、`go.sum` 或构建产物被跟踪。

## 2. 自动化检查结果

| 检查 | 结果 |
|---|---|
| 私钥块（`BEGIN ... PRIVATE KEY`） | 未发现 |
| GitHub token 形态（`ghp_` 等） | 未发现 |
| OpenAI/SK 形态与 AWS key 形态 | 未发现真实值；命中项已人工核对 |
| 长 `Bearer` 值 | 只有测试 fixture / 代码校验，不是生产 token |
| 真实 `service.env` / `.env` | 未跟踪；`.gitignore` 已排除 `*.env`、`registry.json`、`plugins/`、`hghub`、`dist/`、`.wrangler/` |
| D1 SQL / 用户数据 | 未发现 |
| 当前文件中的高风险环境标识 | 发现 1 个真实 Cloudflare VPC service ID，位于 `bridge/wrangler.beta.jsonc`；需迁出或替换占位符 |
| Git 历史中的高风险环境标识 | 同样存在真实 VPC service ID、服务器路径与历史验证记录；**不建议直接带旧历史进入公开仓库** |

结论：**未发现可直接认定的生产密钥泄漏，但存在环境/部署标识与历史运维信息，不能无脱敏地把整个仓库连同历史推到公开仓库。**

## 3. 需要脱敏或拆分的文件

### 高优先级：禁止原样公开

| 文件/范围 | 风险 | 迁移处理 |
|---|---|---|
| `bridge/wrangler.beta.jsonc` | 含真实 Cloudflare VPC service ID、beta 绑定名 | 不放入公开树；改为 `wrangler.beta.example.jsonc`，用 `<VPC_SERVICE_ID>` 占位；真实配置留在私有运维目录 |
| Git 历史（15 commits） | 历史中包含同一环境标识、部署路径、历史验证内容 | **不导入历史**；从当前干净树生成初始提交迁入 `services/hghub/` |
| `VALIDATION.md` | 含实际测试过的第三方源名称、时长、站点观察与环境过程 | 脱敏为不含真实环境/地址的验证摘要，或移到私有运维仓库；不原样公开 |
| `DEPLOY_REVIEW.md` | 含真实部署布局、运行路径、历史服务观察 | 同上去敏/私有化；公开树只保留通用安全设计与评审结论 |
| `deploy/README.md`、`deploy/managed.md` | 含 ECS 运行路径、B/A 服务目录、Tunnel 过程、真实源名称 | 改成通用 self-hosted 模板；真实运维状态留私有 |
| `deploy/managed.conf`、`deploy/mytv-*.service` | 含当前 B/A 的实例名、路径、端口约定 | 可保留为**示例模板**，但明确不是生产配置；如有域名/凭据必须移除 |
| `registry.json`、`plugins/`、`*.env`、`*.tar*` | 真实生产状态/第三方脚本/凭据 | 本来已被 `.gitignore` 排除；导入时同样不得复制 |

### 中优先级：代码/测试需适配或审阅

| 文件 | 问题 | 处理建议 |
|---|---|---|
| `bridge/check-pages.mjs` | 硬编码 `../../tv-source-task/dist/pages/_worker.js`，只在旧目录布局有效 | 迁入后改为 monorepo 相对路径 `../../../dist/pages/_worker.js` 或环境变量 |
| `bridge/check-managed.mjs` | 同样引用旧相邻仓库路径 | 改为仓库根相对路径或参数 |
| `normalize.go` / `normalize_test.go` | 含 `pianku.source` 来源特例，非密钥但属于来源适配逻辑 | 保留功能，增加注释与测试；后续可抽象为 capability 配置 |
| `bridge/worker.mjs`、`bridge/render-live.mjs` | `localhost:17896/17897`、`hghub.internal` 是通用本地/Bridge 约定 | 可保留，但文档需说明不是公网地址 |
| `deploy/check-sources.py`、`deploy/test-preflight.sh`、`bridge/*.test.mjs` | 扫描命中 token/password 字样 | 人工复核均为测试变量/校验逻辑；确认后再保留 |
| `CONTRACT.md` | 协议与安全边界，主要是通用设计；但含 B/A 绑定与端口说明 | 脱敏环境标识后可公开，作为跨层契约 |

## 4. 可以迁入公开仓库的初步白名单

推荐迁入 `services/hghub/` 的当前快照：

```text
go.mod
*.go
*_test.go
README.md（脱敏后）
CONTRACT.md（脱敏后）
bridge/worker.mjs
bridge/render-live.mjs
bridge/worker.test.mjs
bridge/worker.refresh.test.mjs
bridge/check-managed.mjs（修路径）
bridge/check-pages.mjs（修路径）
deploy/*.service.example 或脱敏后的 *.service 模板
deploy/preflight.sh（脱敏后）
deploy/tunnel-check.sh（脱敏后）
deploy/check-sources.py（脱敏后）
deploy/managed.md（改写为通用部署说明）
```

不迁入公开仓库：

```text
.git/                      # 旧历史不带入
bridge/wrangler.beta.jsonc # 真实 VPC 配置
registry.json              # 实际注册表
plugins/                   # 第三方插件源码/构建
*.env / service.env        # 凭据
hghub / dev_host           # 二进制
dist/ .wrangler/ __pycache__/
任何 D1 SQL、Cookie、签名 URL、真实用户数据
```

## 5. 为什么推荐快照导入而不是 subtree

`git subtree` 能保留 15 个提交，但这些历史提交包含真实 VPC service ID、部署路径、源站/验证过程信息。把历史带进公开仓库后，即使当前文件脱敏，历史仍可被检索，清理成本更高。

推荐：

1. 保留原始本地 `mytv-hghub-service` 仓库，不删除；
2. 在 `reorg/monorepo` 中把**当前代码快照**复制到 `services/hghub/`；
3. 在同一提交中完成路径修复、配置占位符和文档脱敏；
4. 用新的 monorepo 提交记录“导入 HGhub 服务快照”，不携带旧 Git 历史；
5. 如果未来需要历史，可保留原仓库作为私有归档，或从原仓库生成补丁/审计记录。

## 6. 待办与待确认

- [ ] 用户确认采用快照导入（不迁移 15 个旧提交历史）。
- [ ] 用户确认公开仓库可以保留脱敏后的 systemd/部署示例。
- [ ] 确认后执行 Phase C：复制白名单文件、替换 VPC ID 为占位符、移动真实配置到私有位置、修 monorepo 相对路径、补 CI。
- [ ] 执行 Phase D 全量验证与敏感信息扫描。
- [ ] 验证通过后再讨论一次性合并/推送/恢复 B 部署。

在此之前不修改 `mytv-hghub-service`，不移动其文件，不触碰 `main`、A/B D1、ECS、Tunnel 或 VPC。
