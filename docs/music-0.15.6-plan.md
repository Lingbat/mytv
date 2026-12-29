# MyTV 0.15.6 音乐可靠性、统一播放器与长播计划

日期：2026-12-26（Asia/Shanghai）
基线：`dev` `e3af8c1`（0.15.5，已推送到 `origin/dev`；B 站已部署，A/main 不动）
目标：修复本轮真实反馈中的歌词乱码与格式误判，升级电台/音乐共用的 AudioDock，重整音乐页信息架构，并为 0.15.6 建立可验证的长播能力。继续采用“一项任务 → 子智能体完成 → 主控验收 → 再派下一项”的串行模式。

## 1. 架构边界与已定决策

- 播放仍只有一个 `AudioSession` 和一个媒体出口；`AudioDock` 只负责展示和调用 `AudioSession`，不创建第二个 `<audio>`。
- 电台继续走 Radio 的线路/音源语义，音乐走音质/队列语义；两者的播放/暂停、收藏、音量、歌词控件共用一套 Dock 结构。
- 音乐“喜欢”与“收藏”分开：
  - 喜欢：轻量、单一状态，用于歌曲/歌手/专辑/歌单；列表行使用 ❤️/♡，不再使用黄色 ⭐。
  - 收藏：用户可创建多个收藏夹，可把歌曲/歌手/专辑/歌单加入某个收藏夹；“收藏”Tab 是收藏夹管理入口。
  - 旧 `musicFav` 曲目收藏记录继续读取并映射为“喜欢的歌曲”，不破坏已有同步数据；新增实体喜欢使用独立、受控的 sync kind，收藏夹成员允许 `entityType + entityId`。
- 搜索不保留独立左侧 Tab：全局搜索框是唯一入口；提交后进入搜索结果视图，带面包屑/清除筛选，旧 `tab=search` 快照自动映射，不破坏 capture/restore。
- 首页只展示真实数据：继续使用已有 `forYou/discover/共享歌单/最近/喜欢`；新增“新歌/最近入库”“编辑精选歌单/共享歌单”“随机播放”入口。榜单不伪造播放量；一期只做可解释的规则榜单（如全站最近入库、最近热门播放记录），没有可靠数据时显示空状态或隐藏，不写死假榜单。
- 实体详情继续使用 `music_entities` + 插件能力返回的公开字段；未知的歌手/专辑/歌单字段显示“暂无”，不能伪造。曲目深度音频信息沿用 0.15.5 `/api/music/audio-info/:trackId`。
- “格式不支持”优先区分协议误判、浏览器不支持编码、音源失效和网络重试；不得把可播放 MP3/M4A/AAC/OGG/HLS 误报为格式不支持。
- 长播模式是 Dock 的显式音频模式：开启后增强租约续期、断流恢复、页面恢复重连与可选屏幕常亮；不把小窗、队列循环与长播混为一谈。65–75 分钟真实时长必须在部署验收单独记录，本地只能用可控时间/租约边界验证。

## 2. 串行任务

### Task 0.15.6a：故障修复（歌词乱码 + 格式误判）

状态：已完成并通过主控验收（相关 4 个测试文件 78 项、`typecheck`、`node --check` 通过；真实公网/B 站联调留待 0.15.6e）。

允许修改：`services/lx-resolver/server.mjs`、`services/lx-resolver/musicfree-host.mjs`、`public/assets/audio-session.js`、`public/assets/music.js`（仅 lyrics 数据路径）、`public/assets/music-lyrics.js`、`src/worker/lib/music-store.ts`、`src/worker/routes/playback.ts`、相关单测。
禁止：UI 视觉改版、版本/PWA、迁移、部署、A/main。

验收：
- Resolver/MusicFree host 能识别并归一化 LRC、KRC/QRC、Base64/压缩/非 UTF-8 常见歌词返回；非歌词数据不显示成歌词，正常 LRC 时间戳仍可解析。
- 前端时间轴高亮和滚动对带时间戳歌词有效；空歌词/错误/纯文本有明确状态。
- 音频解析优先依据真实 MIME/Content-Type/清单/文件头与协议，避免协议层误判；错误文案区分格式不支持、编码不支持、音源不可用和网络失败。
- 合成 fixture 单测覆盖；相关 vitest、`node --check` 通过；不改无关代码。

### Task 0.15.6b1：统一 AudioDock 控制层（播放/收藏/音量/模式/队列）

状态：已完成并通过主控验收（相关 3 个测试文件 112 项、`typecheck`、`node --check`、脚本语法检查通过；浏览器实跑留待 0.15.6e）。

允许修改：`public/assets/audio-dock.js`、`public/assets/audio-dock.css`、`public/assets/audio-session.js`（仅在必要时补公开控制能力）、`public/assets/app.js`（注入电台/音乐 library 与回调）、`tests/unit/audio-dock.test.ts`、相关浏览器脚本。
禁止：改音乐页 IA、改 Resolver/Worker、部署。

验收：
- 播放/暂停合并为单一按钮，图标、aria-label、aria-pressed 和空格快捷键随状态更新；电台和音乐一致。
- 电台模式显示并接入收藏按钮（`radioFav`），音乐模式显示喜欢按钮；登录/同步不可用时禁用并给出说明。
- 音量改为经典播放器样式：静音按钮 + 短滑杆/可展开控件，键盘/触屏可操作；保留 aria-valuetext 与静音状态。
- 音乐模式新增播放模式循环：顺序/列表循环/单曲循环/随机（与 AudioSession `repeat`/`shuffle` 对齐），按钮可键盘操作并更新 aria；队列抽屉列出当前播放列表、当前项高亮、可点击切歌、关闭后恢复焦点。
- 电台保留线路切换，音乐保留音质切换；不改变已验收的折叠小窗和停止后的悬浮按钮。
- 测试覆盖模式切换、队列、电台/音乐收藏、音量；更新浏览器脚本，现有播放/暂停选择器断言同步改造。

### Task 0.15.6b2：播放器歌词入口与画中画歌词条

状态：已完成并通过主控验收（相关 3 个测试文件 98 项、`typecheck`、`node --check`、脚本语法检查通过；浏览器实跑留待 0.15.6e）。

允许修改：`public/assets/audio-dock.js`、`public/assets/audio-dock.css`、`public/assets/music.js`、`public/assets/music.css`、`public/assets/music-lyrics.js`（如抽共享缓存）、`public/assets/app.js`（歌词打开回调）、相关单测/浏览器脚本。
禁止：改 Resolver/Worker、迁移、部署。

验收：
- Dock 音乐模式增加歌词按钮；点击打开/关闭音乐页歌词窗口；非音乐页点击时进入 `/music` 并打开歌词窗口；旧 hero 的 `music-lyrics-entry` 移除，键盘/焦点/aria 正常。
- Document Picture-in-Picture 和页面内小窗增加半透明单行当前歌词横条，随 `currentTime` 更新；无歌词时隐藏横条；小窗仍可控制/关闭。
- 歌词入口与 0.15.6a 的 LRC/KRC/QRC 归一化结果兼容，不重复创建播放器，不把歌词写入账号同步或敏感存储。
- 测试覆盖歌词按钮、页面切换/openLyrics、时间轴更新、小窗横条显隐；浏览器脚本更新。

### Task 0.15.6c1a：喜欢/收藏的实体数据层

状态：已完成并通过主控验收（相关 2 个测试文件 70 项、`typecheck`、`node --check` 通过；UI 接线留给 0.15.6c1b）。

允许修改：`public/assets/music-collections.js`、`public/assets/app.js`（仅注入 singleton）、`tests/unit/music-collections.test.ts`、必要时 `tests/unit/music-view.test.ts` 的接线断言。
禁止：改 `music.js` 页面 UI、Dock、Resolver/Worker、迁移、部署。

验收：
- 在 `music-collections.js` 内增加可复用的实体喜欢服务（sync kind `musicEntityLike`）或等价清晰导出，支持 artist/album/playlist 的 `list/isLiked/toggleLike/subscribe/destroy/available`；记录含 `entityType + entityId + 标题/作者/封面/平台/协议/简介/曲目数/addedAt`，不存 URL、headers、token 或私有 meta。
- 收藏夹 `musicCollectionItem` 向后兼容旧 `trackId` 记录，新增实体成员 `{collectionId, entityType, entityId, ...snapshot}`；`list/get/addEntity/removeEntity/aggregate` 保留旧 API 语义并能按类型汇总，删除收藏夹级联清理。
- 所有记录受 8 KiB 上限、控制字符/URL/实体类型校验保护，继续使用 `/api/sync` 账号隔离与 tombstone 语义；不新增后端迁移。
- app.js 提供并注入实体喜欢 singleton，旧 `musicFav`/旧收藏夹记录可读。
- 单测覆盖实体喜欢增删/重复/同步限制、旧记录兼容、实体收藏夹增删/级联/聚合、8 KiB 边界、账号隔离/可用性降级。

### Task 0.15.6c1b：音乐页信息架构、喜欢/收藏与紧凑 hero

状态：已完成并通过主控验收（相关 3 个测试文件 84 项、`check-music-browser.py` 23 组 PASS、`typecheck`、`node --check` 通过）。

允许修改：`public/assets/music.js`、`public/assets/music.css`、`public/assets/app.js`（必要时接线）、相关单测/浏览器脚本。
禁止：改 Dock 主结构、Resolver/Worker、迁移、部署。

验收：
- Tab 命名：`favorites` 显示“喜欢”，`collections` 显示“收藏”；音乐列表的收藏动作改为 `♥/♡`（红/粉色喜欢样式），不再用 ⭐/★/黄色星；保留“加入收藏夹”的＋按钮。
- 搜索不保留独立左侧 Tab：全局搜索框提交即进入结果视图，结果页顶部有搜索类型横向 Tab（歌曲/歌手/专辑/歌单）、平台/排序、面包屑/清除/返回；旧快照/URL `search` 可恢复，旧 `search` 无 query 时回首页或空搜索提示。
- `music-hero` 在搜索/歌单/喜欢/收藏/最近 Tab 下改为紧凑 toolbar（不出现大块空行）；搜索类型/排序控件不常驻占用非搜索页高度。
- “喜欢”Tab 有横向二级 Tab：歌曲/歌手/专辑/歌单；“收藏”Tab 有横向二级 Tab：收藏夹/歌曲/歌手/专辑/歌单（收藏夹显示多收藏夹，其余按类型汇总）。键盘左右切换、aria-selected/aria-current 正确。
- 歌手/专辑/歌单卡片和详情均支持喜欢与加入收藏夹；实体卡片避免按钮嵌套，键盘焦点和 aria 清晰；未知实体来源/元信息显示“未知/暂无”，不伪造。
- 旧 `musicFav`、旧收藏夹记录、旧快照兼容；移动端无横向溢出。更新单测与浏览器脚本覆盖命名、搜索视图、二级 Tab、爱心、实体喜欢/收藏、快照兼容、紧凑 hero。

### Task 0.15.6c2：首页空状态、真实规则榜单与实体元信息

状态：已完成并通过主控验收（相关 3 个测试文件 114 项、`check-music-browser.py` 25 组 PASS、`typecheck`、`node --check` 通过；真实 B D1 计数留待部署后只读复核）。

允许修改：`public/assets/music.js`、`public/assets/music.css`、`src/worker/lib/music-store.ts`、`src/worker/routes/music.ts`（可新增无迁移的规则榜单/推荐字段）、相关单测/浏览器脚本。
禁止：改 Dock、Resolver/迁移、部署；不伪造播放量/榜单。

验收：
- 无播放历史的新用户首页不空白：展示搜索入口、新人引导、真实的“最近入库/新歌速递”、共享歌单推荐、规则喜欢榜/随机播放入口；无数据时显示诚实空态，不显示假数据。
- 规则榜单只用真实数据且可解释：新歌/最近入库按 `music_tracks.updated_at`；全站喜欢榜按现有 `account_items` 中 `musicFav` 的真实计数聚合（不暴露用户信息、不把私有数据回传）；数据不足/为空时隐藏或空态。
- 首页有数据时显示 personalized 推荐、新歌/最近入库、规则喜欢榜（有数据时）、共享歌单；提供“随机播放”入口（基于现有真实候选队列，使用 AudioSession shuffle/repeat 能力，不新增播放器）。
- 歌手/专辑/歌单详情展示已知公开元信息（类型、来源/平台、创作者/歌手、曲目数、简介/描述、封面），未知字段明确占位；曲目仍可打开 0.15.5 音频信息对话框。
- 若新增 Worker 字段/接口，补齐鉴权、limit 校验、no-store、缓存/降级测试与隐私边界；不新增迁移。
- 更新单测与浏览器脚本，确认首页空/有数据两种状态、榜单真实计数、随机播放队列、实体元信息展示。

### Task 0.15.6d：长播放模式与恢复

状态：已完成并通过主控验收（相关 3 个测试文件 145 项、`check-music-browser.py` 26 组 PASS、`typecheck`、`node --check` 通过；`check-radio-library-browser.py` 浏览器实跑受沙箱 Chromium 启动限制，脚本语法与单测已覆盖）。

允许修改：`public/assets/audio-session.js`、`public/assets/audio-dock.js`、`public/assets/audio-dock.css`、相关测试/浏览器脚本、文档。
禁止：改 Resolver/Worker 协议（除非 proven bug）、迁移、部署。

验收：
- 明确“长播模式”开关（Dock 详情/设置），状态可见且 aria 正确；开关与音乐队列循环/随机独立。
- 长播开启时：租约可靠续期；错误/网络中断按上限退避重试并保持当前进度；页面恢复/网络恢复自动重连；支持 Screen Wake Lock 时播放期间保持亮屏，不支持时静默降级。
- 队列结束行为与播放模式一致：顺序不循环、列表循环/随机按设置继续；电台持续重连不自动停止。
- 测试覆盖 120 秒租约边界、跨 TTL 续租、多次网络失败/恢复、切台释放、暂停/停止、单曲/列表/随机结束行为；不能用短测冒充 65–75 分钟真实长播。
- 浏览器脚本验证长播开关和恢复路径；文档记录真实时长待 B 验收。

### Task 0.15.6e：主控集成与验收

状态：已完成本地集成验收；详见 `docs/music-0.15.6-validation.md`。未提交、未推送、未部署。

允许修改：版本/PWA cache、`docs/music-0.15.6-validation.md`、必要集成测试与构建脚本。
禁止：自动部署 B/A；不触碰 main。

验收：
- 汇总 a–d 实际差异，`npm run typecheck`、`npm test -- --maxWorkers=3`、`npm run build:pages:beta`、`git diff --check` 通过。
- 浏览器脚本全通过，记录未验证项（尤其真实 65–75 分钟长播、B 站真实音源、锁屏/蓝牙）。
- 版本递增与 PWA `SHELL_CACHE` 修订一致；本地提交/推送/部署严格分开，待用户明确指令后再执行。

## 3. 依赖与风险

- 歌词/格式问题必须先用真实插件返回或可重复 fixture 锁定，再改解析；不要在前端做“去乱码”掩盖源问题。
- 实体喜欢/收藏会触碰账号同步协议，必须保留旧 kind 兼容和删除 tombstone；任何单条记录不得超过 8 KiB。
- 榜单需真实可计算指标；没有数据时宁可空状态/隐藏，不造假。
- 长播不能只依赖本地短测；正式验收需 B 站跨 120 秒、1 小时边界并记录租约/重连/用户可感知中断。
- 全程不触碰 A 站、A D1、`main`；不把凭据写入仓库、日志或测试输出。
