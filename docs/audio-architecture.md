# MyTV 统一音频架构（0.14 电台 / 0.15 音乐）

> 状态：0.14.0–0.14.4.1 本地实现基线。本文固定模块边界与数据契约；来源抽样证据见
> `docs/audio-source-sampling.md`，阶段验收见 `docs/audio-handoff.md` 与
> `docs/audio-0.14.*-validation.md`。

## 1. 目标与边界

- 电台（0.14）与音乐（0.15）共用一个全局音频会话和队列，不为每种来源创建独立播放器。
- 页面只负责浏览、筛选和发送控制指令；音频元素、HLS 实例、租约、重连、定时器与
  Media Session 都归 `AudioSession` 所有，生命周期独立于页面路由。
- 收藏、最近收听、队列、遥控消息和地址栏只保存稳定标识，不保存播放地址、请求头或
  临时令牌。播放地址仅在开播时由 Worker 解析。
- 0.14 不开放音乐入口，也不创建音乐占位菜单；但数据形状和控制器方法为音乐保留。
- 电台与直播、点播目录隔离；普通直播列表与点播收藏不得混入电台。
- 电台页左侧目录是唯一主筛选：推荐 / 内容分类（一级按实际有频道的类型按数量排序，空分类
  隐藏；`音乐` 下挂二级风格 流行/经典/爵士/电子/放克/舞曲/90年代/老歌/氛围/放松/华语/精选）/
  地区（国内 → 省市，来自 `station.region`，无省市归入 `全国/其他`；海外 → 国家/地区）/
  收藏 / 最近收听。主内容区不再渲染分类卡片网格；顶部保留搜索，筛选区只保留语言下拉；
  当前目录节点、语言与搜索词以可移除的标签/面包屑 + 清除筛选展示。`normalizeCatalog` 把
  `station.region` 合并进地区选项与 `entry.regionKeys`，并保留 `countryName`/`regionName`
  供目录树与匹配使用。
- 电台目录树在桌面常驻侧栏（超高时侧栏内滚动）；≤1020px 折叠为顶部“目录筛选”抽屉按钮
  （`aria-expanded`/`aria-controls`，选中节点或 Escape 自动收起）。所有节点与分支展开按钮
  都是原生按钮，当前节点用 `aria-current="true"`，可展开分支用 `aria-expanded` 且子列表
  `hidden` 切换。`capture()` 返回 v2 节点快照（scope/category/subcategory/regionGroup/
  regionKey/language/query/scroll），`restore()` 兼容旧 v1 快照：`domestic`/`global` →
  地区节点，`city` → 国内地区节点，`category`（含旧风格名）→ 内容分类/音乐风格节点，
  旧 `region`（国家代码/名称）与 `city` 会在目录加载后解析到对应树节点。

## 2. 前端统一模型

`AudioItem` 是页面与会话之间唯一的数据契约：

```js
{
  id: "rst_...",             // 全局稳定标识
  type: "radio",             // radio | music
  title: "电台名称",
  sourceId: "builtin:...",   // 来源标识
  sourceItemId: "...",       // 来源内原生 ID
  isLive: true,
  capabilities: {
    seekable: false,
    hasLyrics: false,
    hasQualityOptions: false,
    hasAlternativeStreams: true
  },
  artwork: "",               // 可选，受控地址或空
  artist: "",                // 音乐预留
  album: "",                 // 音乐预留
  duration: null,            // 音乐预留
  streams: [                 // 仅公开元数据，不含 URL/请求头
    { id: "str_...", codec: "mp3", bitrateKbps: 128, protocol: "progressive", hls: false }
  ]
}
```

### AudioSession

`public/assets/audio-session.js` 导出 `createAudioSession(options)`，只持有一个音频元素
（需要 HLS 时再持有一个 Hls 实例）和当前队列。对外方法与状态：

```js
session.subscribe(listener)              // 返回取消订阅函数
session.getState()                       // { status, current, queue, index, volume, muted, ... }
session.setQueue(items, index, options)  // 队列统一用于电台切台与未来音乐
session.playItem(item, options)          // 单台直接播放
session.play() / session.pause() / session.stop()
session.next() / session.previous()
session.selectStream(streamId)           // 手动换线
session.retry()
session.suspendForVideo()                // 影视开播前先暂停音频并释放冲突租约
session.destroy()                        // 退出登录、账号切换、页面卸载时清理
```

状态使用 `idle | buffering | playing | paused | reconnecting | error | unsupported`。
每次开播、切台、换线或重试都会递增内部代号；迟到响应、事件和定时器在代号不一致时丢弃。
暂停不会持续重连；后台不启动定时恢复；切台、停止和销毁都会中止请求、销毁 HLS、清理
音频源并释放旧租约。`AudioSession` 同步系统 `MediaMetadata`，播放/暂停由音频元素与浏览器
默认媒体会话承载；用户已在 B 测试中确认蓝牙耳机播放/暂停控制通过。

0.14.4 起 `AudioSession` 还负责以下稳定性边界：

- **租约续租**：`/api/play` 返回 `leaseExpiresAt`（租约空闲 TTL，短于令牌 TTL）；按到期时间的
  60% 调度 `POST /api/play/renew`，最长 60 秒一次。续租响应返回新的 `leaseExpiresAt` 并重新
  调度；单次续租 10 秒客户端超时、瞬时失败不打断播放并 5 秒后重试；401/403/`lease_invalid`
  立即换新租约重连；暂停、停止、销毁与影视互斥都会清理续租定时器，不后台续租。
- **有界重连与备用线路**：当前线路最多重试 2 次；耗尽后按公开 `streams` 顺序尝试尚未失败
  的下一条线路（复用同一租约，不新增并发槽），全部线路失败才进入 `error` 并释放租约。
  任一线路真正进入 `playing` 后清空本轮失败集合，`retry()`/手动选线重置整个集合。
- 页面层定时刷新只静默替换目录元数据，不切台、不重置 `AudioSession`、不打断播放。

### 全局 AudioDock

`public/assets/audio-dock.js` 挂在应用壳内、页面根节点之外，随路由切换保持存活。
它只订阅 `AudioSession` 并发送播放/暂停/停止/切台/换线等命令，不直接持有网络或媒体
实例。电台页面和未来音乐页面复用这一个固定条；小屏展开为完整控制，直播流不展示时长
或可拖动进度条。

- 队列超过一项时，上一台/下一台同时出现在折叠操作栏和展开控制中，不要求先展开播放器。
- 空格键播放/暂停绑定在文档级；输入框、可编辑区域、弹窗和已聚焦的按钮/链接不会抢占。
- “浮动小窗”优先使用 Document Picture-in-Picture 创建桌面小窗；浏览器不支持或用户拒绝
  时，降级为页内浮动小窗。两种小窗都只控制同一个 `AudioSession`，提供上一台、播放、
  暂停、停止、下一台和关闭；Document PiP 独立文档内也支持空格键。
- 小窗只展示公开标题、状态、台标和稳定元数据，不持有媒体、租约或网络请求；销毁全局
  Dock、停止播放或路由销毁时释放对应窗口和监听器。

### AudioLibrary（0.14.3）

`public/assets/audio-library.js` 复用 `openSync` 保存账号级 `radioFav`、`radioRecent`、
`radioQueue` 三类记录。它只持久化 `normalizeAudioItem` 后的稳定公开元数据、受控展示
字段和排序信息，URL、请求头、令牌、租约和临时播放地址不进入同步记录；每条记录满足
`value.id === id` 且不超过 8192 字节。

- 收藏按添加时间倒序，最近收听只在实际进入 `playing` 时写入。
- `AudioSession` 队列变化时保存当前项窗口；登录后恢复队列使用
  `setQueue(items, index, { autoplay: false })`，不自动开播。
- `app.js` 在账号同步建立后创建同一个库实例并注入电台页；退出登录或账号切换时销毁
  库订阅和音频会话，避免旧账号数据泄漏。
- 将来音乐沿用同一库和队列，只需扩展公开元数据与 `type: "music"` 页面。

## 3. Worker 与数据模型

新增独立电台表，不改写现有 `sources` 的 `live/vod` 语义。

- `radio_sources`：来源配置、启停、优先级与当前生效版本。上游地址只存服务端。
- `radio_versions`：每次导入/刷新的不可变快照。新版本先完整校验，再原子切换
  `active_version_id`；校验失败时旧版本继续可用。
- `radio_stations`：版本快照中的台记录，带稳定 `station_id`、来源原生 ID、
  `channel_index` 和公开元数据。
- `radio_streams`：版本快照中的线路，包含服务端地址、允许请求头、编码、码率、协议、
  `line_index` 与启停状态。公开 API 不返回地址或请求头。
- `radio_health`：按需健康检查结果，不参与“解析成功即上线”的判断。

电台后台支持非内置来源编辑名称/优先级/启停、更新文本内容（生成新版本，失败保留旧版）、
更换 URL 来源的远程地址（先安全抓取和解析，再切换版本与地址，失败保留旧地址/旧版）、
删除来源及其版本/线路/健康记录；内置种子可启停和编辑显示信息，但不可删除、更新内容或
更换地址。
电台管理页直接挂载电台范围 A/B 配置同步，导出接口支持 `?type=radio`；所有配置包默认拒绝
覆盖内置来源（预览返回 `existing_builtin_source`）。0.14.4 起电台 M3U 重建回填完整公开
元数据（国家/地区/城市/频率/主页/简介等），并把 `UPSTREAM_HEADER_ALLOWLIST` 的
`user-agent`、`referer`、`origin`、`accept`、`accept-language` 全部以 `#EXTVLCOPT` 往返
导出/导入；预览/导入响应、审计与 DOM 仍不暴露地址或请求头。

稳定 ID 由来源与原生 ID 派生，不随版本刷新改变；线路 ID 由台 ID 与规范化地址派生。
去重时综合来源、原生 ID、名称、地区、频率与线路，不按名称强制合并。

### API

- `GET /api/radio/catalog`：认证后返回电台公开元数据、可选筛选面与线路摘要。
- `POST /api/play`：兼容既有 `{channelId, lineIndex}`；音频使用
  `{audioType: "radio", itemId: "rst_...", streamId: "str_...", leaseId?}`。
  Worker 每次复核来源启用状态、当前版本、台与线路归属，再复用统一租约和令牌签发。
- `POST /api/play/renew`：仅延长当前用户 + 当前会话持有的有效租约，返回
  `{ leaseId, leaseExpiresAt }`，不签发新播放地址；过期/他人/他会话租约返回 403
  `lease_invalid`，不复活过期租约，也不超过会话到期时间。
- `POST /api/play/stop`：释放当前账号的租约，幂等。
- `POST /api/play/started`：仅记录固定类型；0.14 允许 `radio`，不记录台名、搜索词或地址。
- `POST /api/radio/health`：登录 + CSRF 的按需线路检查，body
  `{ stationId, streamId }`；仅检查当前 active 线路，手动跟随最多 3 次重定向且每一跳用
  `assertSafeUrl` 做 URL + fail-closed DoH DNS 安全校验，6 秒总超时，必须读到首个非空响应
  分片才算 `ok`；结果写入 `radio_health` 并缓存 30 秒，同 isolate 内并发探测合并为一次。
  响应只含 `stationId/streamId/status/checkedAt/latencyMs/httpStatus/errorCode/cached`，
  不返回上游地址、请求头或原始错误正文。

令牌仍由现有 `/p/<token>` 同源代理消费，只包含加密后的上游资源；浏览器不接触上游地址。
沿用公网地址校验、协议限制、流式读取、Range 与 HLS 清单重写，不开放任意 URL 代理。

## 4. 互斥与生命周期

- 影视开播：`ensureAudioDock()` 一次性注册 document 捕获阶段 `playing` 监听
  （`audioVideoOwnershipBound` 防重复），任意 VIDEO 播放事件都会调用
  `audioSession?.suspendForVideo?.()`，覆盖直播、点播、HPP、HGhub 与兔小贝自建 video。
  `suspendForVideo()` 停止音频、释放租约并清空 `current`（`status='idle'`，重置
  `currentStreamId`/`pendingSeek`/`currentTime`/`positionItemId` 等），保留 `queue`/`index`
  供用户在电台/音乐页显式重播；不清空视频刚设置的 Media Session 元数据（不调用
  `updateMediaMetadata`）。原有 `reportPlaybackStart` 与 `/api/play` 预 suspend 保留。
- 全局空格与缩略播放器所有权：`audio-dock.js` 的 `hasActiveVideoPlayback(doc)` 在存在
  已连接、无 hidden 祖先且 `readyState > 0` 的视频时视为有活动视频；
  `handleSpaceShortcut` 遇到 `idle`/unsupported 或存在活动视频时直接返回且不
  `preventDefault`，把空格交给视频播放器；其余 `playing`/`buffering`/`reconnecting`/
  `paused` 行为不变。`current` 为 `null` 时 Dock 隐藏并关闭迷你窗。
- 电台/音乐开播：通过 `onBeforePlay → activeVideoStop()` 暂停并清理当前影视实例，再调用
  音频会话解析播放地址。
- 路由切换：只销毁页面视图；`AudioSession` 与全局 `AudioDock` 不属于 `viewCleanup`。
- 退出登录、401、账号切换、PIN 锁定：立即 `stop()` + 释放租约 + 清空队列与媒体元数据。
- `pagehide`：停止重连定时器，并用 keepalive 释放当前租约；不把令牌写入本地存储。

2027-01-01 播放所有权修复（`0ae9f58`，beta 已部署）：修复视频播放期间 AudioDock 仍保留
`current` 且其 document `keydown` 监听早于视频播放器注册的问题——此前按空格会先
`preventDefault` 并触发音频播放，经 `onBeforePlay → activeVideoStop()` 停掉视频；现由视频
独占媒体所有权，音频让位且空格不再被 Dock 抢占。

## 5. 0.14 分阶段落地

- `0.14.0`：抽样证据、迁移与内置已核验来源、`/radio` 最小浏览与选台、统一音频会话与固定条、
  跨页不断播、影视互斥、停止/切台释放以及本地可控样本测试。
- `0.14.1`：后台电台来源预览、M3U/TXT 导入、刷新、启停、多线路与去重。
- `0.14.2`：Radio Browser 搜索与分类、镜像切换、受控台标代理与目录缓存。
- `0.14.3`：账号收藏、最近收听、队列与跨设备同步（独立同步 kind）——已本地实现并验收。
- `0.14.3.1`：直播页技术统计降噪、空格播放/暂停、折叠态换台、Document PiP/内嵌浮动小窗，
  以及 A/B 便携配置同步初版。
- `0.14.3.2`：电台管理编辑/内容更新/删除（保护内置源）、电台范围 A/B 同步入口与导出类型过滤。
- `0.14.4`：续租、自动重连、备用线路、定时刷新、按需健康检查、15 个音乐电台内置源与
  电台 A/B 配置同步保真增强——已本地实现与验收（见 `docs/audio-0.14.4-validation.md`）。
- `0.14.4.1`：电台页左侧两级目录树（内容分类含音乐风格、地区含国内省市/海外国家）作为唯一
  主筛选；移除主区分类卡片与地区/分类/城市下拉；补 `station.region` 地区合并；移动端抽屉、
  可移除筛选标签与 v1 快照兼容——见 `docs/audio-0.14.4.1-validation.md`。
- `0.14.5`（可选，低优先级）：睡眠定时、锁屏/蓝牙媒体键能力矩阵补强与遥控选台（基础
  MediaMetadata 与蓝牙播放/暂停已随 0.14.3 系列工作；遥控用于未来电视端配合手机端控制，
  按用户决定不强制、暂缓）。
- `0.14.6`：UI 打磨、全量回归、长播与 B/A 发布验收（待 0.14.4 在 B 实测确认后推进）。

## 6. 0.15 音乐预留

音乐沿用 `AudioItem.type = "music"`、同一 `AudioSession` 队列以及同一全局 Dock；音乐页面
只增加搜索、艺术家/专辑、歌单与沉浸页。`capabilities` 预留可拖动、歌词、音质与备用线路，
不预埋空入口。第三方 JS 音源不得进入主 Worker、浏览器主页面或现有 HGhub 宿主；若后续
确有需要，必须固定版本、摘要、网络白名单、超时、内存上限与撤销回滚，并在独立受限环境
中评估。
