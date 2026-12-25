# MyTV 0.14.4.2 点播搜索聚合与播放源优化验收

日期：2026-12-25（Asia/Shanghai）
范围：`dev` 工作树，版本 `0.14.4.2`。仅本地开发与验证，未推送远端、未部署 A/B。

## 1. 交付内容

### 同名资源直达详情

- 聚合搜索中的同名、同年、同类型条目继续由聚合引擎合并为一个候选。
- 候选卡片点击后不再先弹“选择播放来源”对话框，直接进入对应资源详情页。
- 详情页的片源列表合并该候选下所有普通 VOD 片源的当前活动条目；HPP 插件也进入同一来源面板。
- 历史快照只保存条目和插件标识，不把 HPP 插件名称写入 `history.state`。

### 后台健康度驱动播放选择

- `GET /api/v1/sources` 为已启用的普通 VOD 来源返回 `health` 摘要：累计尝试、成功、失败、成功率、平均首帧、健康分 `score` 和最近记录时间。
- 服务端合并既有网页 `line_stats(kind='vod')` 与 v1 `line_stats(kind='vod-v1')` 两套统计；查询失败时来源目录仍可用，但 `health` 返回 `null`，不伪装成 0 次。
- 健康分按成功率与平均首帧计算：`round(successRate * 100 / (1 + avgFirstFrameMs / 4000))`，无样本为 `null`，全部失败为 `0`。
- 聚合候选项优先选择健康度最高的普通 VOD 来源；详情页按后台健康度排序，并以本地页面会话健康度作为补充回退。

### 统一播放来源/插件面板

- 移除视频上方的 `.vsubs` 片源横条。
- 移除折叠的“备用来源 · n”，将普通 VOD 来源与 HPP 插件合并到播放器下方统一的来源面板。
- 每个普通来源显示健康度或“暂无样本”，当前来源高亮；HPP 插件标注为插件并支持手工打开。
- “自动换源”默认勾选；取消后不自动探测/切换，故障时显示显式“重试本集”。

### 播放中卡顿恢复

- 自动换源开启时，播放中长时间卡顿先按健康度顺序探测备用来源；备份成功则预热并切换。
- 没有可用备用源或备用探测失败时，同源自动保留当前进度并重新申请播放授权，避免立刻出现“播放长时间卡顿，已保留 00:33 进度，请重试本集”。
- 同一集同源自动重连有 30 秒冷却，防止异常时无限重启；自动跨源最多两次，避免来回切换。
- 暂停清除卡顿计时，离开页面/切换来源时清理播放器、探测器和租约。

### 跳过片头片尾布局

- `.vstage .vactions label` 使用单行 flex 对齐与 `white-space: nowrap`，输入框前后文字不换行。

### 版本与缓存

- `package.json` / `package-lock.json`：`0.14.4.2`。
- `public/sw.js`：`PWA_VERSION = '0.14.4.2'`，`SHELL_CACHE` 修订 `r21`。

## 2. 验证结果

| 项目 | 结果 |
|---|---|
| 类型检查 | `npm run typecheck` 通过 |
| 全量单测 | `npm test -- --maxWorkers=3`：134 个文件、1,828 项全部通过 |
| Beta 构建 | `npm run build:pages:beta` 通过，wrangler 配置未被改写 |
| 差异检查 | `git diff --check` 通过 |
| 聚合点播 Chromium 回归 | `python3 scripts/check-aggregate-browser.py` 通过：混合分组、卡片直达详情、无 `.vsubs`、统一来源/插件面板、健康度展示、HPP 手工切换、返回不重放、部分重试、收藏撤销与隐私隔离 |
| 换源 Chromium 回归 | `python3 scripts/check-failover-browser.py` 通过：自动换源默认开启，失败时切到备用源；取消勾选后走显式重试 |
| 基础点播 Chromium 回归 | `python3 scripts/check-vod-browser.py` 通过：VOD/HPP 往返、媒体解码、移动端、隐私 PIN 与 BFCache |
| 慢启动 Chromium 回归 | `python3 scripts/check-vod-slow-start.py` 通过：慢清单/慢分片，以及 390px 宽度下跳过片头片尾单行布局 |
| 隐私隔离 Chromium 回归 | `python3 scripts/check-private-space-browser.py` 通过 |

说明：在最后的历史快照 ID 化与健康摘要归一化微调之前，上述 Chromium 脚本已跑通；之后的最终复跑因本机 macOS 自动审批配额耗尽未能再次启动 Chromium。最后这些改动已由新增的 `aggregate-settings`、`v1-sources`、`vod-recovery`、`private-vod` 单测及全量测试覆盖。

## 3. 未部署与边界

- 仅本地 `dev` 提交，未推送、未部署 B，也未触碰 A/main。
- HPP 插件在聚合来源面板中可见并可手工打开；其自身播放仍由 HPP 隔离运行环境执行，自动换源以带持久化健康数据的普通 VOD 来源为主。
- 真实上游的长时间连续播放需部署到测试环境后由用户实测；本次本地验证不代表具体外部片源不会发生网络故障。
