# MyTV 音频业务开发交接｜0.14 电台 · 0.15 音乐

> 从这里开始。当前开发基线已推进到 0.14.4.1（见 `docs/audio-0.14.4.1-validation.md`；0.14.0–0.14.4 的抽样与分阶段验收见 `docs/audio-source-sampling.md`、`docs/audio-0.14.*-validation.md`）。用户已确定电台采用轻量在线音乐应用体验，后续加入音乐；0.15 音乐仍不开放入口，由用户在后续新会话单独开发。以下保留原始交接任务书和历史环境边界，具体提交与部署状态以最新 `git status`、线上核对和当轮验收文档为准。

> **0.14.4.1 最新状态（2026-12-25，B 数据侧整理后）**：
> - 电台页左侧目录改为唯一主筛选的两级树：推荐 / 内容分类（实际有频道的类型按数量排序，空分类隐藏；音乐下挂流行/经典/爵士/电子/放克/舞曲/90年代/老歌/氛围/放松/华语/精选风格）/ 地区（国内 → 来自 `station.region` 的省市 + 全国/其他；海外 → 国家/地区）/ 收藏 / 最近收听。
> - 主内容区移除分类卡片网格与地区/分类/城市下拉，仅保留顶部搜索框与语言下拉；当前筛选以可移除标签/面包屑和清除筛选呈现；`normalizeCatalog` 已把 `station.region` 合并进地区选项与 `regionKeys`。
> - 移动端 ≤1020px 折叠为“目录筛选”抽屉按钮，选中节点或 Escape 收起；节点/展开按钮均为原生按钮，带 `aria-current` / `aria-expanded`；快照 v2 兼容旧 v1 scope（domestic/global/city/category/region）。
> - B 站数据由侧会话通过管理 API 整理：38 个来源（3 内置 + 35 hacks.tools FM）、264 台（内置 21 + 导入 243），已剔除 125 条失效流；本仓库改动不重复导入、不覆盖 B D1；A 未触碰。详情见 `docs/audio-0.14.4.1-validation.md`。

> **0.14.4 状态（2026-12-25）**：
> - 已实现并本地验收：租约续租（`POST /api/play/renew`、`leaseExpiresAt`）、有界自动重连与公共线路备用切换、电台目录每 5 分钟静默定时刷新（隐藏页暂停、销毁清理）、按需健康检查（`POST /api/radio/health` + 电台卡片“测”按钮，6 秒超时/重定向安全校验/首个非空分片/30 秒缓存/响应脱敏）。
> - 已导入 15 个经 30 秒 ffmpeg PCM 实测通过的音乐电台：`builtin:radio-music-cn:0.14.4`（7 台）与 `builtin:radio-music-global:0.14.4`（8 台）；目录合计 21 台。39 候选 / 15 通过 / 24 失败，明细见 `docs/audio-source-sampling.md` 的 0.14.4 章节。
> - 电台 A/B 配置同步增强：重建 M3U 补齐完整公开元数据，并让 `user-agent/referer/origin/accept/accept-language` 五个允许列表请求头跨环境往返；仍不做跨库直写，导入响应与 DOM 不泄露地址/请求头。
> - 用户决定：0.14.5 同意但不强制，遥控定位为未来电视端配合手机端控制，优先级低、暂缓；0.14.6（UI 打磨、全量回归、长播与 B/A 验收）待 0.14.4 在 B 实测确认后推进；0.15 音乐另开会话开发。

## 1. 可以直接粘贴到新会话的任务书

> 接手 /Users/bigcat/Documents/DeepSeekDSH/tv-source-task 的音频业务。先读 docs/audio-handoff.md，核对 dev 和未提交改动，保护现有工作。先完成 0.14.0，按本文件抽样验证来源、实现原生 /radio 导航、跨页音频控制器和一条可听的选台播放路径。首轮用本地可控样片和允许接入的真实电台验证，记录结果。为音乐预留接口，暂不开放音乐入口。主控负责架构、分工、集成和验证。先本地开发，不把此前版本的发布授权沿用到新版本。遇到来源不可用时继续独立开发，明确记录证据和缺口。

## 2. 项目现状和环境边界

下表来自本次交接时的本地 Git 核对和上一轮发布记录。本轮没有重新访问生产控制台。接手时如有后续提交，以现场核对为准。

| 项目 | A 正式 | B 测试 |
|---|---|---|
| 应用 | [mytv-live](https://mytv-live.pages.dev/) | [mytv-beta](https://mytv-beta.pages.dev/) |
| 工作树 | /Users/bigcat/Documents/DeepSeekDSH/mytv-main-live | /Users/bigcat/Documents/DeepSeekDSH/tv-source-task |
| 分支与提交 | main · ddb50b3 | dev · 8670cf1 |
| 发布路径 | main 推送触发 GitHub Actions | dev 推送触发 Cloudflare Pages |
| D1 | mytv-cloudflare-live | mytv-cloudflare-beta |
| 配置 | wrangler.jsonc | wrangler.beta.jsonc |
| 私有 Bridge | mytv-hghub-bridge-live | mytv-hghub-bridge-beta |
| ECS 回环端口 | 17897 | 17896 |
| ECS 状态目录 | /var/lib/mytv-hghub-live | /var/lib/mytv-hghub-beta |

- 应用仓库为 [Lingbat/mytv](https://github.com/Lingbat/mytv)。main 已包含本轮 dev 基线。两者差异只有 wrangler.jsonc 和仅在 main 的 docs/live-hghub.md。后续合并保留 A 的专属绑定。两个分支推送都会引发部署，禁止将测试提交直接推上去当备份。
- 独立 Go 服务位于 /Users/bigcat/Documents/DeepSeekDSH/mytv-hghub-service，dev · 7b3454a。ECS 别名 aliyun-ecs。A、B 共用物理机，各自有进程、凭据、插件、缓存、收藏与授权。初次上线 A 只导入 18 个普通插件，启用 7 个。这是历史快照，不能覆盖当前目录。A 曾验证 ECS 来源和首页，登录后的完整实播未验收。
- 当前应用为原生 JS 模块及 CSS、TypeScript Worker、D1、PWA。已有直播、普通点播、HPP、HGhub、PIN 隐私空间、同步、遥控和操作日志。0.13.4 引入普通元数据及封面缓存，0.13.5 统一 HLS 缓冲、直播软追帧、预取调度与普通点播起播重试。上次发布前 1,633 项应用测试通过。不要把旧结果当新版本验收。
- 前期曾有 A/B 同时慢请求、静态脚本超时。排查时记录网络路径、授权耗时、清单、首个有效音频数据、持续进度，避免仅凭 200 或 playing 断言长播成功。没有确认 iKun 的特定故障根因。
- 其他项目状态与缓存见 [0.12.4 整理](0.12.4-local.md)、[0.13.4 缓存](0.13.4-cache.md)、[路线图](ROADMAP.md)。早期文档中“A 不接 ECS”的说法已过期。

## 3. 产品决定与范围

**已确认**：0.14 先交付电台，导航为「直播｜点播｜电台｜遥控」。0.15 再加入「音乐」，放在电台与遥控之间。两个模块使用一套全局音频播放器和队列，保留 MyTV 原生深色风格、账号、媒体授权和遥控方式。电台页面可以独立浏览，在其他页面仍可继续听。

**建议方案，允许根据验证调整**：新增独立电台表，第一阶段优先用 Worker + D1，不默认再部署 Node、Docker 或 ECS 音频服务。只有复杂解析、定时检测或脚本隔离需求得到验证后，才评估独立服务。没有决定直接采用第三方项目源码或长期依赖任意公开源。

**本阶段不做**：音乐占位菜单、第三方脚本浏览器执行、全量导入全球电台、全站批量探活、持久保存音频分片、改造已有影视目录、让每种来源拥有一个独立播放器。不得把电台放入直播默认列表或点播收藏。

### 页面与交互

- 桌面使用轻量音乐应用布局。侧边栏组织推荐、国内、全球、城市、分类、收藏和最近收听。主区顶部统一搜索，下面展示最近收听、分类卡片和热门电台。小屏改横向标签和底部迷你播放条，展开后显示完整控制。
- 一张卡片对应一个台。优先显示台标、名称、地区和内容标签，缺图用文字占位。展示频率、语言、编码、码率和当前线路时必须有真实数据。节目单和当前歌曲按来源能力展示。
- 单击选台直接播放，固定条提供播放、暂停、切台、音量、收藏、队列、睡眠定时。直播电台不显示虚构的总时长或拖动条。空状态、缓冲、重连、换线、格式不支持、权限错误分别提示。保留键盘焦点、列表位置和浏览器返回。
- 只浏览直播或点播时音频继续。主动播放影视时暂停音频并释放冲突租约，随后由用户主动恢复。先处理媒体互斥再申请新租约。退出登录、账号切换、授权失效和锁定时清理对应实例、请求、媒体元数据、遥控目标。不能泄露私密信息。

## 4. 相关代码入口

| 位置 | 接手时重点核查 |
|---|---|
| public/assets/app.js | renderTopbar、renderRoute、cleanupView、登录退出、createPlaybackController、createHppVodPlayer、reportPlaybackStart。切页会销毁页面实例，全局 audio 不能挂在被替换的页面根下 |
| public/assets/navigation.js、public/index.html、public/sw.js | 路由、历史恢复、直接访问 /radio、新模块预缓存和版本更新。API 与媒体仍排除在应用壳缓存之外 |
| public/assets/vod.js、hghub-panel.js、player.js、hls-policy.js | 所有播放器开播与销毁路径、倍速与追帧。音频流需要独立验证，借用 HLS 策略时避免视频尺寸限制干扰音频选轨 |
| public/assets/sync.js、src/worker/routes/sync.ts | 校验允许的 kind、数据形状、账号边界和冲突解决。仅新增表或前端常量不足以完成同步 |
| public/assets/remote.js、src/worker/routes/remote.ts | 命令白名单、目标设备、权限、过期和回执。检查旧客户端兼容 |
| src/worker/index.ts、routes/sources.ts、routes/live.ts | Worker 路由注册、来源预览、版本与启停。此行及以下 routes、lib 均相对 src/worker |
| routes/playback.ts、routes/proxy.ts | POST /api/play、/api/play/stop、/api/play/started、/p/<token>。当前对来源类型有固定判断，上报只接受已有播放类型 |
| lib/token.ts、lib/playback-limits.ts、lib/upstream.ts | 媒体令牌、并发租约、每日额度、重定向与网络访问控制 |
| migrations/0001_init.sql、0002_sync.sql | sources.type 仅允许 live、vod。account_items 按 user_id、kind、item_id 唯一。当前最后迁移是 0012，新增前确认 0013 仍空闲 |

### 建议接口边界

统一 AudioItem 至少包含 id、type（radio 或 music）、title、sourceId、sourceItemId、isLive、capabilities。artwork、artist、album、duration 可选。能力包括 seekable、hasLyrics、hasQualityOptions、hasAlternativeStreams。身份使用稳定 ID，播放地址仅在开播时解析，不写入收藏、历史、遥控消息、浏览器地址栏或日志。

建议用 AudioSession 管理唯一音频元素、HLS 实例、音量、队列、暂停与停止、重连、取消、定时器、Media Session。页面只订阅状态和发送控制指令。每次切台换代并取消旧请求，迟到的响应不能覆盖新台。队列项保存稳定标识，电台按台切换，未来音乐增加上一曲、下一曲、循环、随机与进度恢复。

建议新增 radio_sources、radio_stations、radio_streams、radio_health。源配置和线路仅在服务端保存。版本刷新先解析校验再切换，保留上一版可用数据。以来源和原生 ID 建立映射，结合名称、地区、频率、官网和线路交叉去重，不按名称强制合并。收藏、历史和偏好建议使用 radio_favorites、radio_history、radio_preferences 三种独立同步记录。日志仅记必要的普通起播事件，不采集完整地址、凭据和搜索词。

### 播放与长连接

- 浏览器只提交台标识和线路标识。Worker 复核用户、来源启用状态和版本后签发短时播放地址。优先复用现有同源代理、HLS 清单重写、Range 和流式传输。禁止开放任意 URL 代理。所有来源及跳转继续执行公网地址、协议和响应大小校验。HTTP、特殊端口或特殊请求头不获允许时明确标记不支持。
- 优先测试 MP3、AAC、HLS，验证 ICY 元数据、无 Content-Length 的持续流、浏览器解码和断线恢复。PLS、ASX、XSPF 属后续兼容项。直接长连接不能用整段读取或无限增长的内存缓存。
- 当前空闲租约 120 秒、顶层令牌 1 小时、子资源默认 5 分钟，具体 HLS 分支会调整期限。MP3/AAC 长连接可能只发一个请求，不能依赖连续分片续租。需设计与当前账号、会话、设备及活动播放绑定的续期，验证后台节流、过期重连、长暂停释放、禁用账号和退出后终止。禁止用无条件延长令牌解决。
- 线路优先最近成功与用户音质偏好。网络错误有限退避后换线，权限、配额和限流按明确状态处理。暂停或切台取消旧重试。避免后台持续重连。128 kbps 每小时约 57.6 MB，按真实播放链路评估 Worker 请求、流量和长连接资源。

## 5. 来源研究与首轮抽样

| 参考 | 已有证据及下一步 |
|---|---|
| [Radio Browser](https://www.radio-browser.info/) · [API 文档](https://docs.radio-browser.info/) | 上轮读到 stations/search、stationuuid、url_resolved 等字段。按需搜索、地区语言筛选和分页；核对镜像、访问规范及线路可用性，不全量导入 |
| [jiexiang-radio](https://github.com/haonanren118/jiexiang-radio) | 上轮读取 README，提到多镜像和 HLS。研究来源整理、播放列表解析、故障回退；引用代码前核实具体版本、许可及数据使用条件 |
| [IPTV Hacks](https://iptv.hacks.tools/) · [IPTV Free](https://www.iptv-free.com/) | 上轮首页均返回 403。没有确认可用订阅文件和台数，不能当成已接通。优先核实公开允许使用的 M3U/TXT 及广播分组，失败时另选可用样本 |
| [lx-music-source](https://github.com/pdone/lx-music-source) | 0.15 研究参考。README 显示可导入 JS 音源。没有验证其脚本协议、版权授权、稳定性或与 HGhub 兼容性 |

**建议首轮样本**：大陆、香港、台湾、海外各取 2–3 个允许测试的台，尽量覆盖音乐、新闻、交通及 MP3、AAC、HLS。使用本地连续音频和可控 HLS 样片作为对照。先在本地或 B 的实际代理链路测，记录浏览器、地区、来源、编码、状态、首音耗时、30 秒进度、卡顿、切台释放和失败阶段。只记录脱敏标识。未测与失败分列，分母写清，不把解析成功算成可听。

**缓存初值建议**：台标和介绍 7 天，地区分类 24 小时，搜索 3 小时，热门 6 小时，订阅每 12 小时检查，健康状态 30 分钟，曲目信息 30–60 秒。台标受控代理、限制体积和 MIME。先验证命中和成本，再决定是否需要 ECS。以上参数尚未实施。

## 6. 分阶段交付

| 版本 | 交付与验收 |
|---|---|
| 0.14.0 | 先抽样再接通 /radio。可从列表选台，至少一个真实允许使用的台有持续音频，另有可重复本地测试。跨页不中断，影视开播互斥，切台和退出释放连接 |
| 0.14.1 | 管理后台增加电台来源。预览、导入 M3U/TXT、刷新、启停、多线路和去重。验证失败不覆盖旧版，普通直播列表不混入电台 |
| 0.14.2 | Radio Browser 搜索、地区语言分类、台标代理、目录缓存及镜像切换。测试空结果、超时和不支持的格式 |
| 0.14.3 | 账号收藏、最近收听、队列、跨设备同步。验证账号切换、浏览器返回、跨页播放和小屏操作 |
| 0.14.4 | 续租、自动重连、备用线路、定时刷新、按需健康检查、音乐电台导入与 A/B 同步保真增强——已本地验收，见 `docs/audio-0.14.4-validation.md` |
| 0.14.5 | 睡眠定时、锁屏与蓝牙媒体键、遥控选台。能力检测及降级，分别记录桌面、iOS、Android 和 PWA 实测边界 |
| 0.14.6 | UI 打磨、全量回归、长播、B 发布与验收。通过后再决定合并 main 发布 A |

**0.15 音乐路线**：0.15.0 分析音源协议与授权 → .1 独立适配与管理 → .2 搜索、艺术家、专辑 → .3 队列、音质与连续播放 → .4 歌词、封面与沉浸页 → .5 收藏、歌单、跨设备同步 → .6 兼容、性能和发布验收。可并行评估自有曲库、WebDAV、Navidrome。第三方 JS 先静态审查、固定版本及摘要，评估独立受限运行环境、网络白名单、超时、内存、撤销和升级回滚。不要直接在浏览器、主 Worker 或现有 HGhub 宿主执行未知脚本。

## 7. 接手操作与发布门槛

```sh
cd /Users/bigcat/Documents/DeepSeekDSH/tv-source-task
git status -sb
git worktree list
git log -3 --oneline
git diff --name-status main dev
npm run typecheck
npm test -- --maxWorkers=3
npm run build:pages:beta
```

- 可参考 scripts/check-vod-browser.py、scripts/check-vod-slow-start.py 和 scripts/check-hghub-managed-player.py 的本地浏览器验收方式。为电台新增独立测试，覆盖真实音频推进、错误重连、竞态、路由互斥和同步隔离。全量用例数以当次输出为准。
- 长播至少跨过 120 秒和 1 小时两道边界，建议持续 65–75 分钟。分别验证渐进流和 HLS，记录租约、重连、切台释放及用户可感知中断。锁屏真机未测时不要声称已通过。
- 新版本先本地验收，按当轮授权在 B 迁移与发布。发布前核对 D1、分支和工作树，保护已有数据，准备旧版回滚。发布后核对提交、绑定、Service Worker、线上文件和登录实播。A 另行确认，不复制 B 个人数据。
- 用户偏好主控负责拆分、接口、验收及防止偏离目标。先查当轮模型可用性。此前开发主力为 ccs-muses/openai/gpt-6-luna，分析可用 gpt-6.1-terra、gpt-6.2-sol 对应 Muses 路由。独立派发使用 fork_context=false，每份任务只给工作树、目标、文件边界、已有决定、禁止项、验收标准。按工作区约定核对上下文隔离，不复制主会话。建议分为来源抽样、播放控制器、Worker 与数据、页面与可访问性，主控持有 app.js、导航及最终接线。
- 每次交接写清本地完成、已提交、已推送、已部署、已实播五种状态。不要把单测、模拟样片或子任务自报当成真实来源上线证据。
