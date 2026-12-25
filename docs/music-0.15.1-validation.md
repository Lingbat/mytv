# MyTV 0.15.1 音乐模块集成验收记录

日期：2026-12-26（Asia/Shanghai）
工作树：`/Users/bigcat/Documents/DeepSeekDSH/tv-source-task`，分支 `dev`。
范围：本地 `dev` 开发与验收；**未执行 git commit/push、未部署 B、未触碰 A/main、未操作 ECS 或 Cloudflare/D1 远端**。

## 1. 结论

0.15.1 已在本地形成可审查的音乐模块闭环：

- ECS 独立解析服务：QuickJS 沙箱，支持 LX（`window.lx`）与 MusicFree（CommonJS）双协议、脚本注册表、健康排序、音质回退、直链探测、正/负缓存和日志脱敏。
- Worker 音乐后端：D1 全站共享曲库（`0015_music.sql`）、稳定曲目 ID、搜索 Cache API 10 分钟缓存、共享歌单、`/api/play` 音乐租约与 `/p/<token>` 代理播放。
- 浏览器端：`/music` 搜索/平台筛选/分页/收藏/最近/共享歌单，复用全局 `AudioSession`、`AudioLibrary`、`AudioDock`；音乐支持真实进度、seek、自动下一曲、循环/随机与队列恢复，电台不显示虚构进度。
- 部署模板：解析服务 systemd/env/registry、独立私有 Bridge Worker 模板、Cloudflare VPC 与 B 专用部署/回滚手册已统一；根 `wrangler.beta.jsonc` 暂未绑定 `LX_RESOLVER`，避免未部署 Bridge 时阻断 B 构建。

版本与 PWA：`package.json`/`package-lock.json` 为 `0.15.1`，`public/sw.js` 的 `PWA_VERSION=0.15.1`、`SHELL_CACHE` 修订为 `r23`，预缓存新增 `/assets/music.css` 与 `/assets/music.js`。

## 2. 并行子任务与主控集成

| 子任务 | 交付 | 主控验收/集成 |
|---|---|---|
| A 解析服务 | `services/lx-resolver/{server,lx-host,musicfree-host}.mjs`、README、`deploy/`、`music-resolver.test.ts` | 核对注册表校验、沙箱限制、缓存与健康统计；补手动重定向逐跳校验、DNS 公网校验、脚本首选回退、最终校验 URL 回传 |
| B Worker/D1 | `migrations/0015_music.sql`、`src/worker/lib/music-store.ts`、`routes/music.ts`、playback/proxy/env/index、后端单测 | 修正搜索协议路由：MusicFree 元数据优先、LX 兜底、`qishui↔qs` 映射；补齐 MusicFree 无平台聚合、qualities 透传、Bridge `/v1` + `x-mytv-user` 契约、流式响应上限、预算检查顺序、元数据保留与稀疏 upsert、实际音质回传 |
| C 音频层 | `public/assets/audio-{session,library,dock}.*`、音频单测 | 新增 AudioLibrary `types` 隔离，修复音乐与电台共用会话时的串库/队列覆盖；为音乐恢复队列；保留电台既有行为 |
| D `/music` 页面 | `public/assets/music.{js,css}`、`public/index.html`、`app.js`、浏览器脚本、`music-view.test.ts` | 接入全局音频架构；主控补齐 PWA 资源、版本、路由清理与音乐库类型限制；修复 `reportPlaybackStart` 对音乐误触发视频挂起 |
| 独立协议审查 | 只读审查解析服务/Worker/D1/代理 | 4 个 P1 均已在本地修复（SSRF/重定向、`scriptId` 回退、Bridge 502 语义、meta 原样 roundtrip）；P2 中预算顺序、元数据压缩/upsert、响应上限、音乐代理 MIME 与实际音质也已修复 |
| 部署模板 | `docs/music-0.15.1-deploy.md`、`deploy/README.md`、`deploy/mytv-lx-resolver.service`、`deploy/lx-bridge/**`、`lx-bridge.test.ts` | 统一服务名/路径/端口；增加私有 Bridge Worker 模板、VPC 占位配置、请求/响应限制与本地单测；文档与根 `wrangler.beta.jsonc` 的绑定顺序一致 |

## 3. 已确认的关键实现决定

1. **搜索与取链分离**：MusicFree 插件承担默认元数据搜索；LX 脚本主要承担 `musicUrl` 取链。无平台查询使用 MusicFree 聚合；MusicFree 空结果或失败时按协议回退 LX；显式 `protocol=lx|musicfree` 不做跨协议回退，便于诊断。
2. **脚本健康回退**：LX 解析不再固定单一脚本，Worker 不发送 LX `scriptId`；解析服务按连续失败、priority、成功率、延迟排序并逐脚本/逐音质回退。MusicFree 保留搜索时的 `scriptId` 作为首选，解析服务仍允许失败后回退其它匹配脚本。
3. **安全边界**：第三方脚本只在 ECS 运行时目录加载；Worker/浏览器不接收上游直链或 token；解析服务的上游请求与直链探测均手动逐跳校验协议、私网/保留地址与 `allowHosts`；生产服务额外做 DNS 公网解析校验；Bridge 使用私有 VPC service、`LX_TOKEN` 和 `x-mytv-user`，不暴露公网入口。
4. **播放租约**：音乐继续复用既有 `claimPlaybackLease`、续租、停止、配额和 `/p/<token>`；音乐 token 使用 `music:` prefix，`ci/li=0`，不改变 radio/vod/hpp 的既有分支。
5. **账号隔离**：`radioFav/radioRecent/radioQueue` 与 `musicFav/musicRecent/musicQueue` 分命名空间；AudioLibrary 按 `item.type` 过滤，广播只镜像同类型队列的最近/队列。
6. **缓存**：搜索 Cache API 10 分钟；解析正缓存 10 分钟、负缓存 30 秒；D1 保存曲目与歌单元数据；PWA SW 不缓存 `/api/`、`/p/` 或音频流。

## 4. 本地验证证据

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm test -- --maxWorkers=3` | 140 个测试文件、1910 项测试全部通过 |
| `npm run build:pages:beta` | 通过；生成 `dist/pages/_worker.js`，音乐静态资源进入 Pages 产物 |
| `python3 scripts/check-music-browser.py` | 8/8 PASS（本地 Playwright + Chromium，所有网络请求由脚本拦截；路由/搜索分页/播放/收藏/歌单/跨路由快照/390px 移动端） |
| `node --check services/lx-resolver/{lx-host,musicfree-host,server}.mjs` | 通过 |
| `node --check deploy/lx-bridge/src/index.mjs` | 通过 |
| `npx wrangler deploy --dry-run --config deploy/lx-bridge/wrangler.beta.example.jsonc` | 通过；识别 `LX_VPC` VPC Service 占位绑定 |
| `python3 -m json.tool deploy/registry.example.json` | 通过 |
| `git diff --check` | 通过 |

补充：首次在沙箱内启动 Chromium 被 macOS 权限拒绝；经用户授权后以本地提升权限运行 `scripts/check-music-browser.py` 完成上述 8 项 PASS。该脚本不访问公网。

## 5. 未验证项与已知限制

- **未做 ECS 真实部署**：未安装 `mytv-lx-resolver`、未创建 Cloudflare Tunnel/VPC service、未部署 `mytv-lx-bridge-beta`、未执行远程 `0015` 迁移；B 线上音乐搜索/播放尚未实测。
- **未做 B/A 发布**：未 commit、未 push、未部署 B；A/main 完全未动。
- **真实音源抽样待上线后完成**：需要按 `docs/music-0.15.1-deploy.md` 安装审核后的 LX/MusicFree 脚本，验证 `/health`、`/scripts`、真实搜索、`/api/play` 206/可听、30 秒推进、续租/停止与日志脱敏。
- **MusicFree 插件兼容层边界**：当前未提供 `cheerio`、`crypto-js`、`dayjs`、`he` 等第三方 npm 模块；依赖这些模块的插件会返回 `module_not_supported`。
- **搜索延迟取舍**：无平台搜索当前采用“MusicFree 聚合优先、LX 兜底”，不做两个协议的并行全量合并，以控制 ECS 单次搜索延迟；后续若需要完整跨协议聚合，可在 0.15.2+ 增加并发预算与去重策略。
- **Bridge 运行态契约**：Bridge Worker 已通过本地单测与 `wrangler deploy --dry-run`；真实 Cloudflare VPC service 的目标地址/账号权限仍需在 B 部署时按手册确认。
- **浏览器回归范围**：`check-music-browser.py` 使用本地 mock，不替代 B 真实登录、后端接口与音频播放长播验收。

## 6. 建议的交付顺序

1. 用户先本地复核 diff 并提交 `dev`（不执行 A 部署）：
   ```sh
   cd /Users/bigcat/Documents/DeepSeekDSH/tv-source-task
   git status --short
   git diff --check
   git add -A
   git commit -m "Release 0.15.1: integrate music module"
   git push origin dev
   ```
   推送前按用户既有 SSH 配置核对 remote（GitHub Host 为 `github-dayedaqing`）。
2. 按 `docs/music-0.15.1-deploy.md` 的顺序部署 B 的 ECS 解析服务 → 私有 Tunnel/VPC → Bridge Worker → 设置 `LX_TOKEN` Secret → 应用 B D1 `0015` → 将 `LX_RESOLVER` 服务绑定加入 B `wrangler.beta.jsonc` → 触发 B Pages 构建。
3. 完成 B 线上验收后再评估 A；A 使用独立用户、状态目录、端口 17894、token 与 VPC service，不复用 B 凭据。
