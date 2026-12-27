# MyTV Repository Agent Guide

默认使用中文交流。仓库为公开仓库，任何 Agent 在修改、提交或部署前都要先确认当前分支、工作和未提交改动。

## 目录与职责

- `public/`、`src/worker/`、`migrations/`：Web/PWA、Cloudflare Pages Worker 与 D1 结构。
- `services/lx-resolver/`：LX/MusicFree 音乐解析服务与 Bridge 适配。
- `services/hghub/`：HGhub Go 服务、Bridge Worker、部署模板和测试。
- `deploy/lx-bridge/`：LX Bridge 发布源码与示例配置。
- `docs/`：架构、交接、验收、迁移与运维说明。

## 分支与发布边界

- `dev` 用于日常开发和 B 站验证；`main` 用于 A 正式站。
- 未经用户明确授权，不推送或合并 `main`，不改 A 站/A D1，不部署 B 站。
- 发布前核对实际部署源、`/sw.js`、`_worker.js`、Pages 绑定和 ECS 服务状态；不要把 `git push` 成功当成上线成功。
- B 的 Pages 自动部署当前仍关闭；`destination_dir` 已修正为 `dist/pages`，但恢复自动部署前必须明确确认并核对生产构建结果。
- **不要从仓库根目录直接执行 `wrangler pages deploy` 部署 B**：Wrangler Pages 会读取根目录 `wrangler.jsonc`（A 配置）。B 必须使用 [docs/deploy-beta-runbook.md](docs/deploy-beta-runbook.md) 的临时目录流程，并在部署后核对 D1 绑定为 beta、服务绑定为 `HGHUB_BRIDGE`/`LX_RESOLVER`。

## 验证

```sh
npm run typecheck
npm test -- --maxWorkers=3
npm run build:pages:beta
(cd services/hghub && go test ./...)
(cd services/hghub && go vet ./...)
node --test services/hghub/bridge/worker.test.mjs services/hghub/bridge/worker.refresh.test.mjs
git diff --check
```

需要浏览器或真实上游时，明确列出未验证项，不能把模拟/stub 结果当成真实插件或线上播放验收。

## 公开仓库与敏感信息

- 不提交 token、密码、Cookie、私钥、真实 `service.env`、D1 SQL 导出、真实用户数据或签名媒体 URL。
- 不提交真实第三方插件包、实际 `registry.json`、真实 VPC/服务 ID 或单个环境的私有部署配置。
- `services/hghub` 中只保留脱敏示例；实际部署标识留在私有运维位置。
- 发现疑似泄漏时先停止写入、移除文件并评估凭据轮换，不要只删当前分支而忽略历史。
