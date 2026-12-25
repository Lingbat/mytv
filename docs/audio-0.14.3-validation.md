# MyTV 0.14.3 账号收藏、最近收听与统一队列本地验收

日期：2026-12-25（Asia/Shanghai）
范围：本地 `dev` 工作树，版本 `0.14.3`；未提交、未推送、未部署，未触碰 A/B D1、ECS 或线上环境。

## 1. 交付范围

- 新增 `public/assets/audio-library.js`：账号级音频库，复用 `openSync` 的
  `radioFav`、`radioRecent`、`radioQueue` 三类记录；只保存 `normalizeAudioItem` 后的
  稳定公开元数据和有界展示字段，单条记录不超过 8192 字节，不保存 URL、请求头、令牌、
  租约或临时播放地址。
- 收藏按添加时间倒序，最近收听只在 `AudioSession` 真正进入 `playing` 时记录；队列随
  `AudioSession` 变化保存当前项窗口，登录后恢复使用
  `session.setQueue(items, index, { autoplay: false })`，不自动开播。
- `public/assets/app.js` 在账号同步建立后创建音频库并注入电台页；退出登录、账号切换或
  会话销毁时清理库订阅与音频会话，避免跨账号数据残留。
- `public/assets/radio.js` 增加收藏星标、收藏视图、最近收听区块和可见列表队列；在线目录
  结果也进入同一队列。
- `public/assets/audio-dock.js` 在队列超过一项时于展开控制中提供上一台/下一台，复用
  `AudioSession.previous()/next()`。
- `public/sw.js` 预缓存 `audio-library.js`；package、lockfile 与 PWA 版本升至 `0.14.3`。

## 2. 同步与安全边界

- `radioFav`：`{ id, title, type, sourceId, sourceItemId, isLive, capabilities, streams, ...有界展示字段, addedAt }`。
- `radioRecent`：同样的公开元数据加 `playedAt`。
- `radioQueue`：每条队列项含 `position`、`active`，队列窗口默认最多 50 项；恢复时按账号
  同步数据重建，不保存播放凭据。
- `artwork` 不写入同步记录，目录可用时按稳定 ID 回填同源展示信息；音乐字段
  `artist/album/duration/capabilities` 已预留。
- 无同步客户端、同步失败或记录超限时安全降级，播放本身不依赖音频库。

## 3. 验收结果

| 项目 | 结果 |
|---|---|
| 新增音频库单测 | `tests/unit/audio-library.test.ts`：8/8 通过（收藏/最近/队列、字节上限、脱敏、降级、订阅清理） |
| 电台视图单测 | `tests/unit/radio-view.test.ts`：17/17 通过（含收藏视图、最近收听、统一队列） |
| 全局音频条单测 | `tests/unit/audio-dock.test.ts`：10/10 通过（含队列上一台/下一台） |
| 完整应用单测 | `npm test -- --maxWorkers=3`：131 个文件、1,763 项全部通过 |
| 类型检查 | `npm run typecheck` 通过 |
| 本地 beta 构建 | `npm run build:pages:beta` 通过，`wrangler.jsonc` 未改动，未部署 |
| 电台库浏览器回归 | `python3 scripts/check-radio-library-browser.py` 通过：收藏写入、最近/队列同步、无 URL/令牌、上一台/下一台、跨页/返回、第二浏览器上下文恢复、390px 布局、账号切换隔离 |
| 原有电台浏览器回归 | `python3 scripts/check-radio-browser.py` 通过：HLS 持续 30 秒以上、跨路由、音视频互斥、在线搜索、移动端 |
| 电台后台浏览器回归 | `python3 scripts/check-radio-admin-browser.py` 通过 |

## 4. 未验证与后续

- 0.14.4：续租、自动重连、备用线路、定时刷新与按需健康检查仍需专项实现和断流模拟验收。
- 0.14.5：睡眠定时、锁屏/蓝牙媒体键与遥控选台仍需真机能力矩阵；本脚本只验证浏览器。
- 0.14.6：长播跨 120 秒/1 小时、B 发布与 A/B 线上验收未做。
- 浏览器回归使用本地拦截的同账号双上下文模拟跨设备同步，没有连接真实 Cloudflare 账号同步
  服务；未进行真实跨设备网络时延和离线冲突验收。

## 5. 状态

| 状态 | 结果 |
|---|---|
| 本地完成 | 0.14.0、0.14.1、0.14.2、0.14.3 |
| 已提交 | 否 |
| 已推送 | 否 |
| B/A 已部署 | 否 |
| 线上实播验收 | 未做，本阶段未授权发布 |
