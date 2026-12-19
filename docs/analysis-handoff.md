# 分析交接（2026-12-20）

本文件面向接手分析/审查本项目的另一个 Agent。代码与文档是同一份快照；
`README.md` 是项目总入口。

## 当前状态

- 生产地址：<https://mytv-live.pages.dev>（Cloudflare Pages 项目 `mytv-live`）
- 当前生产部署：`500f4a52-03c0-41c2-85ac-cd82d0e6825a`
- 共享 D1：`mytv-cloudflare-live`（APAC），已有真实管理员和默认源；仓库不含
  管理员密码、`SETUP_CODE`、OAuth 凭据或线上 secrets。
- 运行形态：`npm run build:pages` 用 esbuild 将 `src/worker/index.ts` 打包为
  `dist/pages/_worker.js`；静态资源复制到 `dist/pages/`；Pages 高级模式执行
  `_worker.js`，其他 URL 回退到 `env.ASSETS`。D1 绑定名 `DB`。
- 旧 Workers 入口仍保留在 `wrangler.worker.jsonc`（`*.workers.dev` 当前网络
  被 DNS 污染，需代理；新的 Pages 域名已实测可不用代理直连）。
- 代码基线：`5f19b7f`（本文件与 README 的快照提交紧随其后）。

## 已实现 / 已修复（按时间）

1. `df687e7`：v1 全量功能（认证与管理、431 频道默认源、签名 HLS 代理、
   D1 会话/限额、Pages/Worker UI）。
2. `e3eee1e`：PBKDF2-SHA256 从 210,000 降到 100,000 次（Workers WebCrypto
   上限）；dummy hash 同步；新增回归测试。
3. `37b8a3f`：从 Workers Static Assets 迁移到 Cloudflare Pages `_worker.js`；
   加入 `scripts/build-pages.mjs`、Pages 配置、README/部署/QA 文档。
4. `bc67caf`：前端线路回退：一轮所有线路失败且存在网络/媒体错误时，回到主
   线路再试一轮；避免一次瞬时失败后停留在已失效的备用线路。
5. `5f19b7f`：修正 token 篡改测试的 base64url padding 随机 flake（只翻最后
   一个字符可能解出相同字节）；smoke 同步修正。

## 验收信息

- `npm run typecheck`：通过。
- `npm test`：6 个测试文件、17 个测试通过；PBKDF2 与 token 篡改回归测试在列。
- `scripts/smoke-test.mjs`：本地与旧 Worker 线上均曾跑通 18 个阶段（本地
  Wrangler + 实际上游播放；云端 smoke 覆盖 setup、登录、用户、源、预算、
  代理播放等，详见 `docs/qa-acceptance.md`）。
- 真实 Pages 无代理验证：
  - 直接访问 `mytv-live.pages.dev`、`/assets/app.js`、`/api/auth/setup-status`
    均 200，带 CSP。
  - 无代理 Chrome 登录后 431 频道；CCTV-1、CCTV-5、CCTV-7 第 1 条线路实测
    可播放（视频 1920×1080）；临时诊断管理员已清理。
  - 模拟主线路瞬时失败后，`/api/play` 的 `lineIndex` 顺序为
    `0 → 1 → 2 → 0`，最终 `playing`（本地 Pages 与真实部署均验证）。

## 已知问题 / 值得分析的点

- **源可用性**：默认源是快照，很多上游并非在 Cloudflare 出口可达。实测
  `CCTV-5+` 唯一线路、`湖南卫视` 3 条线路、CCTV-7 第 2/3 条备用线路在
  Cloudflare 返回 502。用户曾贴出的失败 token 是 `ci=7, li=1`（CCTV-7 第 2
  条备用线路），不是主线路；主线路在无代理 Chrome 可播。需要可访问的备用源
  或按出口筛选源。
- **代理路径**：`src/worker/routes/proxy.ts` 对已签发 token 的上游使用
  `fetch(..., redirect: "follow")`；来源是管理员导入的源，SSRF 风险与信任
  边界请结合威胁模型评估（源导入时 `safe-fetch.ts` 有 SSRF/重定向校验）。
- **无完整自动化路由/前端测试**：现有覆盖为单元测试、
  `scripts/smoke-test.mjs`（需要空库/手动启动）和 Playwright 实测记录；
  路由级回归/浏览器自动化尚未纳入 CI。
- **D1 每请求计数/续租**：适合私人小规模；每分片有 D1 写入。高并发/多观看
  者需要评估预算和延迟（当前默认个人 50,000 / 全局 90,000 请求/日）。
- **部署绑定**：`wrangler.jsonc` 指向该账号的 D1；分析时不要直接部署覆盖。
  本地 `npm install && npm run dev` 需要先复制 `.dev.vars.example` 为
  `.dev.vars` 并填三个随机 secret；Pages 本地默认端口 8787。

## 建议阅读顺序

1. `README.md`
2. `docs/architecture.md`（API/状态机/安全契约）
3. `docs/deployment.md`、`docs/qa-acceptance.md`（真实部署与验收边界）
4. `src/worker/index.ts` → `routes/*` → `lib/*`；前端为 `public/assets/app.js`
   的 `createPlaybackController`（线路回退在 `failCurrentLine` 附近）。
5. `scripts/smoke-test.mjs`、`tests/unit/*`。

压缩包不包含 `node_modules/`、`.git/`、`.dev.vars`、`.wrangler*`、`.cache/`、
`dist/` 或 `.DS_Store`；这些不是分析源码所必需，或包含本机状态/凭据。
运行前执行 `npm ci`（或 `npm install`）即可。
