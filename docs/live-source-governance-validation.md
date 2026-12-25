# MyTV 直播源治理与增量分析本地验收

日期：2026-12-25（Asia/Shanghai）
范围：本地 `dev` 工作树；未提交、未推送、未部署，未修改 A/B D1、ECS、线上直播源或 `mytv-main-live`。

## 1. 已实现

- 新增服务端不透明线路指纹：规范化 URL（去 fragment、保留真实 query）、排序后的允许请求头与
  `kind` 计算 128-bit key；公开目录只返回 `lineKeys` 和统计，不返回 URL/headers。
- 新增来源增量分析：原始/唯一 URL、匹配频道、实际新增频道、内部重复、与现有启用来源重复、
  实际新增独立地址、重复率、高重复警告和最多 8 个脱敏频道样例；支持 `excludeSourceId`。
- 合并目录按跨来源唯一 key 计算频道独立线路数，保留各 variant 的原始 `lineIndex` 与
  `lineCount`；新增全局 `rawLineCount`、`uniqueLineCount`、`duplicateLineCount`。
- 播放器只展示一次重复线路并保留原始 `lineIndex`；故障切换和有限重试按 canonical key 去重，
  不因换源重复等待同一线路。
- 新增后台贡献度接口与面板：列表包含启用/停用 active source，汇总与独有度以当前启用目录为
  基线；停用行的独有数表示重新启用后的潜在增量。
- 直播页新增“刷新目录”，刷新失败使用上次目录 fallback 并提示未加载来源；主画面和健康分屏
  按稳定 channelKey 重映射，异步授权响应带映射版本校验，不中断已建立播放。
- 来源错误、预览与贡献度展示统一脱敏，隐藏 URL、JSON/下划线敏感字段与令牌片段。
- `docs/live-source-governance.md` 已同步实现口径；A/B 配置包同步仍仅为设计，不包含跨库写入 API。

## 2. 验收结果

| 项目 | 结果 |
|---|---|
| 直播治理相关单测 | `tests/unit/live-source-analysis.test.ts`、`live-source-insights.test.ts`、`live-merge.test.ts`、`live-source-governance-integration.test.ts` 全部通过，覆盖增量口径、脱敏、贡献度、缓存 fallback、合并去重与接线 |
| 完整应用回归 | `npm test -- --maxWorkers=3`：131 个文件、1,763 项全部通过（包含本阶段新增用例） |
| 类型检查 | `npm run typecheck` 通过 |
| 本地 beta 构建 | `npm run build:pages:beta` 通过，未部署 |
| 浏览器回归 | `python3 scripts/check-live-source-governance-browser.py` 共 12 项 PASS：线路统计、重复线路跳过、picker 原始 lineIndex、刷新保持、重试去重、在途授权重映射、部分源失败缓存、分屏保持、贡献度、94.24% 高重复警告、刷新失败保留旧数据和 390px 布局 |

## 3. 口径与限制

- 增量/贡献度是**配置指纹统计**，不是实际播放可用性；“独立/独有”不得写成“已验证可用”。
- 浏览器回归使用本地拦截的目录、媒体样片与失败注入，不访问真实直播源；服务端分析测试使用
  内存 SQLite，不连接 A/B D1。
- A/B 配置同步只完成了设计与字段边界，没有实现导出/导入、跨库写入或线上变更。
- 未做实播探测、品牌/节目单/画质抽检、长时间负载和真实用户目录数量逐项核对。

## 4. 状态

| 状态 | 结果 |
|---|---|
| 本地完成 | 是 |
| 已提交 | 否 |
| 已推送 | 否 |
| 已部署 | 否 |
| 线上实播验收 | 未做 |
