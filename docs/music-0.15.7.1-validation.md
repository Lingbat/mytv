# MyTV 0.15.7.1 音乐发现冷启动并发修复验收

日期：2026-12-26（Asia/Shanghai）
范围：版本 `0.15.7.1`。修复首次每日发现快照刷新时的等待/并发策略及前端 503 重试，不改 QQ 插件、不改 ECS Resolver、不改 D1 schema。该版本后续已合入 `dev` 并部署 B；部署过程与错绑事件见 `docs/deploy-beta-runbook.md`。

## 1. 根因与修复

B 站实测 QQ 首次冷启动耗时约为：榜单 `2152ms`、推荐标签 `3187ms`。旧配置 `MUSIC_DISCOVERY_WAIT_MS=1500` 短于真实上游耗时；第二个并发请求等不到首个请求写入 D1，就返回 `503 music_discovery_refreshing`。同时旧 D1 lease 为 `15000ms`，小于 Bridge 的 `20000ms` 超时；慢请求期间 lease 可能先过期，形成重复刷新竞争。前端错误页“重试”此前也带 `refresh=1`，在 lease 尚未释放时无法抢到刷新权。

### Worker（`src/worker/lib/music-store.ts`）

- `MUSIC_DISCOVERY_WAIT_MS`：`1500 → 6000`；覆盖 QQ 已观测到的 2–3.2 秒冷启动，并给并发请求留出等待余量。
- `MUSIC_DISCOVERY_LEASE_MS`：`15000 → 25000`；高于 Bridge 20 秒超时，降低慢请求期间 lease 过期导致双刷新的风险。
- 保持原有 D1 原子 lease 与 `lease_until = claimedUntil` 条件写回，不改变缓存 TTL、失败 5 分钟退避或 schema。

### 前端（`public/assets/music.js`）

- 新增 discovery 专用重试：仅对错误码 `music_discovery_refreshing` 按 `1000ms / 2000ms / 4000ms` 最多自动重试 3 次。
- 首次请求若由显式强制刷新产生（`refresh=1`），后续自动重试会剥离 `refresh` 参数，改为等待正在进行的刷新结果；不会重复抢占 lease。
- 自动重试等待支持 `AbortController`；页面销毁或切换请求时取消等待，不发起后续请求。
- 错误页“重试”按钮改为普通重试路径，不再附带 `refresh=1`；仅显式 `refresh()` 路径继续使用 `refresh=1`。
- 榜单、推荐标签、推荐歌单、榜单详情和热搜请求均接入同一重试逻辑。

### 版本与 PWA

- `package.json` / `package-lock.json`：`0.15.7 → 0.15.7.1`。
- `public/sw.js`：`PWA_VERSION='0.15.7.1'`，`SHELL_CACHE` 修订 `r31 → r32`。
- 同步更新 `tests/unit/pwa.test.ts`、`tests/unit/hpp-app-integration.test.ts` 的缓存断言。

## 2. 新增回归覆盖

### Worker（`tests/unit/music-routes.test.ts`）

- 断言等待/租约预算：`WAIT >= 6000`、`LEASE > 20000`、`LEASE > WAIT`。
- 模拟首个冷请求耗时 2.5 秒，第二个并发无缓存请求持续等待并读取同一份新快照，Resolver 仅调用 1 次。
- 用 fake timer 验证无缓存刷新在等待窗口结束后才返回 `503 music_discovery_refreshing`，避免测试真实等待 6 秒。
- 模拟请求中断导致 lease 已过期，下一次请求能接管刷新并恢复 `last_status=ready`。

### 前端（`tests/unit/music-view.test.ts`）

- 模拟连续 3 次 `music_discovery_refreshing`，验证 1s/2s/4s 退避后第 4 次成功，且所有请求均不带 `refresh=1`。
- 页面销毁后取消自动重试定时器，不再发起新请求。
- 错误页“重试”按钮修复后不带 `refresh=1`；显式 `view.refresh()` 仍会发送 `refresh=1`。
- 既有发现页、榜单详情、推荐标签、热搜、移动端与恢复状态用例全部保留并通过。

### 浏览器（`scripts/check-music-browser.py`）

- 新增首次 `/api/music/charts?platform=tx` 返回一次 503 `music_discovery_refreshing` 的场景：浏览器自动重试成功、榜单渲染完成，且两次 charts 请求均未携带 `refresh=1`。

## 3. 验收结果

| 项目 | 结果 |
|---|---|
| 类型检查 | `npm run typecheck` 通过 |
| 全量单测 | `npm test -- --maxWorkers=3`：142 个文件、2,098 项全部通过 |
| 浏览器回归 | `python3 scripts/check-music-browser.py` 全部通过（含新增 503 自动重试场景） |
| 本地 beta 构建 | `npm run build:pages:beta` 通过，`wrangler.jsonc` 未改动 |
| 语法/差异检查 | `node --check public/assets/music.js`、`git diff --check` 通过 |

## 4. 边界与状态

- 初始验证阶段只在本地 `dev`；后续发布经过 CI 与 B 手动部署，没有修改 A/main、A/B D1、ECS Resolver 或 A 站。
- B 站数据现状（用户提供的核查结果）：QQ 榜单快照已 `ready`，`payload_bytes=8253`；本次修复针对下一次清空缓存、首次部署或平台冷启动时的并发路径。
- 尚未由用户完成真实 B 站部署后的登录态冷启动人工复测；需要继续观察首次/跨日发现快照行为。

| 状态 | 结果 |
|---|---|
| 本地代码 | 已完成并合入 `dev` |
| B 已部署 | 是（手动部署；待用户登录态实播复核） |
| A 已部署 | 否 |
