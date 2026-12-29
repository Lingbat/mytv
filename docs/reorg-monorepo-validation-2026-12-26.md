# MyTV Monorepo 重组本地验证记录（2026-12-26）

分支：`reorg/monorepo`
基线：`dev` `6e494be`
状态：本地导入、脱敏、路径适配和全部本地验证完成；后续已合入 `dev`、通过 CI 并按正确配置部署 B，详见 `docs/deploy-beta-runbook.md`。

## 1. 本轮操作范围

- 从本地 `mytv-hghub-service` 的干净工作树（HEAD `7b3454a`）提取当前快照；
- 迁入 `services/hghub/`，没有带入 `.git` 历史、真实 `registry.json`、插件、环境文件、二进制或真实 VPC service ID；
- 新增 `bridge/wrangler.beta.example.jsonc`，真实配置继续留在私有位置；
- 移除原始环境验证/评审文档，替换为脱敏的 `services/hghub/docs/validation-and-security.md`；
- 将真实测试媒体域名替换为 `media.example.com` 测试域名；
- 将旧相邻仓库路径 `../../tv-source-task` 改为 monorepo 根相对路径 `../../../dist/pages/_worker.js`；
- 脱敏部署模板中的 B 专用路径和 tunnel 名称，保留示例化 systemd/preflight 模板；
- 新增根 `AGENTS.md`，在根 `README.md` 加入当前架构入口；
- 在 `.github/workflows/deploy-production.yml` 增加 HGhub Go、Bridge Node、部署辅助脚本和 Pages→Bridge 集成检查。

## 2. 验证结果

| 检查 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm test -- --maxWorkers=3` | 142 个测试文件、2093 项通过（基于 `dev` 基线；`0.15.7.1` 测试在独立分支） |
| `npm run build:pages` | 通过，生成 `dist/pages/` |
| `node services/hghub/bridge/check-pages.mjs` | 通过：Pages → Bridge → mock VPC、私有授权锁定/撤销 |
| `npm run build:pages:beta` | 通过，未改动 `wrangler.jsonc` |
| `(cd services/hghub && go test ./...)` | 通过 |
| `(cd services/hghub && go vet ./...)` | 通过 |
| `(cd services/hghub && go test -race ./...)` | 通过 |
| Bridge Node tests | 15 项通过 |
| `python3 services/hghub/deploy/test_check_sources.py` | 9 项通过 |
| `python3 services/hghub/deploy/test-manifest.py` | 2 项通过 |
| `(cd services/hghub && sh deploy/test-preflight.sh)` | 全部 8 项通过 |
| `git diff --check` | 通过 |
| 敏感项扫描 | 无高风险 token/私钥/真实 VPC ID；旧部署路径、旧 tunnel 名称、真实测试媒体域名或隐藏密码残留 |

## 3. 未验证 / 按边界跳过

- `HGHUB_TEST_HOST` 未设置：依赖真实私有 `dev_host` 的 Go 集成测试由测试自身跳过，`bridge/check-managed.mjs` 未运行；不能把这些结果当作真实宿主/插件端到端证明。
- 未修改/未调用 A/B D1、ECS、Tunnel、VPC、生产 registry 或 Cloudflare 环境变量。
- 未推送任何分支，未触发任何部署。
- `0.15.7.1` 已隔离保存在 `fix/music-0.15.7.1`；本验证分支不包含该功能提交。

## 4. 结论

本地 monorepo 重组已达到“可审查、可构建、可测试、无高风险信息泄露”的状态。下一步只需用户确认是否推送 `reorg/monorepo` / 创建 PR、以及是否把 `fix/music-0.15.7.1` 作为独立发布提交处理。
