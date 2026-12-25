# MyTV 直播源治理与增量分析设计

日期：2026-12-25（Asia/Shanghai）
范围：dev 本地实现设计；保持 A/B 数据库独立，不做线上修改或自动跨环境同步。

## 1. 已知基线

线上只读核查显示：

- A：5 个启用直播源；B：7 个启用、2 个停用直播源。两侧数据库、账号、收藏、HLS/HGhub 插件目录与缓存独立。
- `ZBDS-IPV4` 在 A/B 均成功导入：318 频道 / 422 线路，但按当前合并键只新增 6 个频道。
- 该来源内部去重后 417 条 URL；A 中 393 条与现有来源重复，真正新增 24 条；B 中 394 条重复，新增 23 条。
- 现有 `live-merge.js` 只做频道级合并并直接相加线路数，缺少跨来源播放线路去重，导致展示条数和故障切换都会重复使用同一地址。

## 2. 线路身份与去重原则

播放线路身份由服务端计算，不能把 URL、请求头或临时令牌写到公开响应：

```text
lineKey = opaqueHash(normalizedUrl, sortedRequiredHeaders, kind)
```

- 规范化 URL 去掉 fragment，保留真实路径/查询参数；动态签名不同会形成不同 key，不能误合并。
- 请求头只用服务端实际放行的必要头；同 URL 但请求头不同视为不同线路。
- `kind` 纳入身份，避免 HLS 与 progressive 误并。
- 公开目录只返回不透明 `lineKeys` 与统计数，不返回 URL、headers。

## 3. 合并与播放行为

`public/assets/live-merge.js` 继续按现有频道名称规则合并频道，但每个 variant 保留：

- 原始 `lineCount` 与 `lineKeys`：服务器仍按原始 `lineIndex` 解析播放，不改变媒体授权边界。
- 合并后的频道 `lineCount` = 跨来源唯一 lineKey 数。
- `rawLineCount`、`uniqueLineCount`、`duplicateLineCount` 分开展示，不能把原始条数伪装成独立线路数。
- 播放器跳过已尝试过的重复 lineKey；每个 key 只以首次出现的 variant/line 作为 canonical 位置，自动换源和有限重试轮次都不会换到另一来源再次等待同一地址。手动线路选择器也只列一次同一 lineKey，但选项值仍保存 `<variant>:<原始 lineIndex>`，播放请求不改变服务端授权边界。
- `loadMerged` 返回 `loadedSources`、`failedSources`、`unloadedSourceCount` 与全局线路统计，页面明确提示未加载来源，不把部分成功显示成全部成功。刷新单个来源失败时用该来源上一次成功目录作为 stale fallback 参与合并，并仍标记为“未加载”，避免把请求失败误判为频道删除。
- `failedSources.error` 在进入页面状态前统一脱敏（隐藏 URL、带引号 JSON 键和 `access_token` 等下划线/连字符敏感字段），摘要只展示来源名称。

## 4. 增量和贡献度

新增来源预览在保存前计算：

- `channelCount` / `urlCount` / `uniqueUrlCount`
- `matchedChannelCount` / `newChannelCount`
- `internalDuplicateUrlCount` / `existingDuplicateUrlCount` / `newUniqueUrlCount`
- `resourceDuplicateRate` 与 `highDuplication`
- 最多 8 个脱敏重复频道样例

实际新增频道按唯一合并键计算；同键多条目不重复算新增。基线仅统计当前启用的 `type=live` active version，包含 `extraLiveLines`；刷新预览可传 `excludeSourceId` 排除自身。

管理后台贡献度表列出全部有 active version 的直播源（含停用行），汇总与“独有频道/独有地址/重复率”统一以**当前启用来源**为比较基线：启用行的独有数表示该来源对当前直播目录的不可替代贡献，停用行的独有数表示重新启用后的潜在增量；内部重复仍计入原始线路重复率。汇总中的频道数为启用目录合并后的频道数，原始/独立/重复线路数只在管理后台的来源分析与增量预览中展示，用于治理和去重，不进入普通直播页。这样与新增来源预览使用同一口径，不因停用源压低启用源贡献。所有统计只依据配置指纹，不代表线路已实播可用，不能把“独有”写成“已验证可用”。

## 5. 直播页刷新与未加载提示

- 直播页增加“刷新目录”操作，点击时携带完整页面/播放快照，重新读取 `/api/live/sources` 与各源 catalog。频道仍存在时按稳定 `channelKey` 保留已建立播放；源版本刷新导致真实 channel id 变化时，用当前 `lineKey` 在新目录中重映射 variant/lineIndex，不重置媒体，后续续期使用新 ID。主画面与健康分屏都按稳定 key 重映射，只有确认频道从新目录消失时才停止对应播放器并释放租约。
- 异步 `/api/play` 或续期响应带目录映射版本；刷新发生在请求在途时丢弃旧响应并按新映射重新解析，避免“新 variant + 旧 lineIndex”错配。
- 普通直播页摘要只显示已加载/总来源与频道数；频道卡片不再显示 `原始 / 独立 / 去重` 等技术线路统计。线路去重、有限重试和换源逻辑仍在播放器内部生效，当前线路与手动切换保留在播放器/频道详情控制区。刷新失败时保留当前播放与旧目录语义，不把加载失败显示成 0。
- 任一来源加载失败时列出未加载来源名称，并保留 401/403 的明确失败语义；不可把目录加载失败解释为 0 条线路。

## 6. A/B 配置同步（0.14.3.1 实现）

保持 A/B D1 独立，不直接跨库写入。管理后台“视频源”页提供显式、可预览、需确认的便携配置包：

- 接口：`GET /api/admin/source-config/export`（可带 `?type=live|radio`）、
  `POST /api/admin/source-config/preview`（`{ package }`）、
  `POST /api/admin/source-config/import`（`{ package, confirm: true }`）。
  全部要求管理员会话；POST 还要求同源与 CSRF 校验。电台管理页直接挂载 `type=radio`
  范围的同步入口；视频源页继续提供全量入口。
- 包格式：`format: "mytv-source-config"`、`version: 1`、`exportedAt`、`items[]`。单包最多
  50 项，正文总内容约 4.5 MiB，JSON 请求体上限 12 MiB。仅导出非内置且存在 active
  version 的直播源和电台源；内置种子、用户、收藏、历史、缓存、凭据与错误日志均不进入。
- 直播源导出原文 `source_contents`；电台源当前没有原文表，从 active
  `radio_stations`/`radio_streams` 重建可读 M3U。0.14.4 起回填完整公开元数据：
  `tvg-id`、`tvg-name`、`tvg-logo`、`group-title`、`tvg-country`、`tvg-country-name`、
  `tvg-region`、`tvg-city`、`tvg-frequency`、`tvg-homepage`、`tvg-description`、
  `tvg-language`、`tvg-genre`、`tvg-codec`、`tvg-bitrate`。M3U 属性内嵌双引号会规范化为
  单引号，这是文本格式的已知规范化。
- 电台线路的上游请求头在 `UPSTREAM_HEADER_ALLOWLIST`（`user-agent`、`referer`、`origin`、
  `accept`、`accept-language`）内全部以 `#EXTVLCOPT:http-*`（`http-user-agent`、
  `http-referrer`、`http-origin`、`http-accept`、`http-accept-language`）往返导出/导入，
  导入时仍经 `sanitizeUpstreamHeaders` 过滤；允许列表之外的请求头从不落库，也不会跨环境
  保留。预览/导入响应、审计与 DOM 仍不包含这些头或地址。
- 预览按目标环境返回 `create/update/unchanged/conflict`、增量频道/地址计数、重复率提示和
  脱敏错误原因；预览、导入响应、审计和页面 DOM 不返回或显示远程 URL、正文、请求头或
  令牌。导出是明确的管理员下载动作，导出文件内含上游地址/正文，必须由管理员保管。
- 导入前必须勾选确认；冲突项会禁用导入。内置种子来源不可被配置包覆盖（预览返回
  `existing_builtin_source`）。新建源固定 `isDefault=false`；同名同类型更新只追加内容版本，
  保留目标名称、优先级、启停、默认源、输入类型/remoteUrl 和用户数据。
  单个来源校验/写入失败时旧 active version 继续生效；跨来源逐项执行，若中途失败可重新
  预览并从剩余项继续。

## 7. 与电台/音乐模块的复用

电台来源管理已采用同类的“来源 + 不可变版本 + 线路”模型、精确 URL 去重和失败回滚；后续可把不透明线路指纹用于电台目录去重。音乐模块继续沿用统一音频会话，不复制直播播放器或来源逻辑。
