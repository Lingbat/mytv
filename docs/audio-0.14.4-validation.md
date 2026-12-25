# MyTV 0.14.4 电台稳定性、音乐导入与 A/B 同步增强本地验收

日期：2026-12-25（Asia/Shanghai）
范围：本地 `dev` 工作树，版本 `0.14.4`。在 0.14.3.2 已部署 B 的基础上完成 0.14.4 稳定性、音乐电台内置源与电台 A/B 同步保真增强；A 正式站和两套 D1 未直接修改，未跨库写入。

## 1. 交付内容

### 租约续租（未过期不断流，过期即重连）

- `POST /api/play` 响应新增 `leaseExpiresAt`（租约空闲 TTL，120 秒上限且不超过会话到期时间）；原有 `expiresAt` 仍是播放令牌 TTL。`/api/play/renew` 返回 `{ leaseId, leaseExpiresAt }`，不签发新播放 URL。
- `AudioSession` 按到期时间 60% 调度续租（上限 60 秒一次），拿到新 `leaseExpiresAt` 后重新调度；续租响应缺少到期时间时以 30 秒保守间隔继续续租，不会静默停止。
- 瞬时续租失败（网络/5xx）不打断正在播放的媒体，5 秒后重试；单次续租请求客户端 10 秒超时，超时按瞬时失败继续重试，避免挂起请求永久停掉续租链；401/403/`lease_invalid` 立即丢弃旧租约并进入有界重连，重新向 `/api/play` 申请新租约。
- 暂停、停止、销毁、影视互斥（`suspendForVideo`）均清理续租定时器；暂停超时释放租约后不后台续租。
- `/api/play/renew` 要求登录 + CSRF；只更新当前用户 + 当前会话持有且未过期的租约的 `last_seen_at`/`expires_at`，过期租约不会被复活，也不会超过会话到期时间。响应只含 leaseId 与到期时间。

### 有界自动重连与备用线路

- 当前线路保留原有最多 2 次重试（共 3 次尝试）；重试耗尽后从公开 `streams` 中选择尚未失败的下一条线路，复用同一租约（不新增并发槽），重置该线路的重试计数后继续。
- 所有线路均失败才进入 `error` 并释放租约；尝试次数上限为「线路数 × 3」，不会无限重试。
- 任一线路真正进入 `playing` 后清空本轮失败集合；用户手动 `retry()` / `selectStream()` / 新开台会重置失败集合，开始新的有界循环。
- `unsupported`（格式不支持）仍按原语义不重试、不切换，立即释放租约。

### 电台目录定时刷新

- 电台页每 5 分钟静默刷新一次 `/api/radio/catalog`（`autoRefreshMs` 可配置，默认 300000ms）：不进入加载态、不重建 `AudioSession`、不切台、不重置队列，筛选/滚动位置保留；成功后就地替换目录元数据并重新渲染。
- 静默刷新失败保留旧目录与当前播放，不显示“加载失败”或 0 个电台；返回空目录且已有目录时拒绝覆盖。目录刷新会同步更新 `knownEntries`，收藏/最近收听卡片随之使用最新公开线路，不会继续指向旧线路。
- 页面不可见（`document.hidden`）时暂停定时刷新，重新可见后按完整间隔恢复；销毁页面会清除定时器、中止在途刷新并移除 `visibilitychange` 监听。

### 按需健康检查

- 新增 `POST /api/radio/health`（登录 + CSRF），body `{ stationId, streamId }`；只检查当前 active 版本中的电台与线路（Radio Browser 在线结果走目录线路校验）。
- 探测规则：6 秒总超时；初始地址与每次重定向（最多 3 次）都执行 `assertSafeUrl`：URL/凭据/IP 字面量检查 + fail-closed DoH DNS 校验，公网域名解析到本机/内网/保留地址时拒绝访问且不发流请求；必须读到首个非空响应分片才记 `ok`；`200/204` 但空响应体记 `empty_body` 失败；非 2xx 响应体显式取消。
- 结果写入 `radio_health`（`ok`/`failed`、`checked_at`、`latency_ms`、`http_status`、`error_code`、`consecutive_failures`；`error_message` 始终为 NULL），并在 30 秒内复用缓存；同一 Worker isolate 内对同一 `stationId+streamId` 的并发探测合并为一次上游请求。
- 响应仅含 `stationId`、`streamId`、`status`、`checkedAt`、`latencyMs`、`httpStatus`、`errorCode`、`cached`；不返回上游地址、请求头、原始错误正文或上游响应头。错误码经白名单化清洗。
- 电台卡片新增“测”按钮（`aria-label="检查线路：<台名>"`）：有线路的台显示，无线路的台不显示；优先检查当前播放线路，否则检查第一条公开线路；展示「线路可用 · 延迟 ms」「线路暂不可用（HTTP xxx）」「线路检查超时」等文案。状态节点位于卡片按钮外部的 `role="status"` / `aria-live="polite"` 区域，避免被按钮的 presentational 语义吞掉；同一台在途去重，12 秒客户端超时，重新渲染保留同名线路的最近结果，页面销毁时 `abort` 在途检查。

### 音乐电台抽样与内置导入

- 读取 `haonanren118/jiexiang-radio` 公开 README / presets（qtfm、hacks.tools 线索）与 radio-browser `tag=music` 小分页，共 39 个候选。
- 以 ffmpeg 9.0.1 真实解码 30 秒 16 kHz/mono/s16le PCM（`-readrate 1`，并发 8，单台 50 秒超时）判定：**15 个通过、24 个失败**（`no_audio` 11、`http_error` 6、`discontinuous` 4、`timeout` 3）。
- 15 个通过台写入两个新内置源：
  - `builtin:radio-music-cn:0.14.4`「国内音乐广播」：7 台（北京音乐广播、CRI HIT FM (广州)、山东音乐广播、山东经典音乐广播、云南音乐广播、内蒙古音乐之声、安徽音乐广播）。
  - `builtin:radio-music-global:0.14.4`「RadioDroid 音乐台」：8 台（Radio Meuh、EuroDance 90 radio、Classic Vinyl HD、Ambient Modern、CAPITAL UK、Bridge Radio 华语 HITS、Radio ICRT、台北健康電台）。
- 原 `builtin:radio-browser:0.14.0`（6 台）保持不变；目录合计 21 台。公开目录与响应不包含上游地址/请求头/令牌。
- 抽样口径、39 台完整分母与失败明细见 `docs/audio-source-sampling.md` 的「0.14.4 音乐电台扩展抽样」章节；`src/worker/lib/radio-builtin.ts` 注明 RadioDroid（AGPL-3.0）、radio-browser.info、jiexiang-radio（MIT）、hacks.tools、fanmingming/live 致谢；不嵌入第三方应用代码或额外运行时。

### 电台 A/B 配置同步增强

- 保持 A/B D1 独立，不新增跨库写入；仍由管理员显式导出 → 预览 → 确认导入。
- 电台源重建 M3U 现回填完整公开元数据：`tvg-country-name`、`tvg-city`、`tvg-frequency`、`tvg-homepage`、`tvg-description` 等（原有 id/name/logo/group/country/region/language/genre/codec/bitrate 保留）。M3U 属性内嵌双引号规范化为单引号，这是文本格式的已知归一化。
- `UPSTREAM_HEADER_ALLOWLIST` 的五个上游请求头全部可跨环境往返：`user-agent`、`referer`、`origin`、`accept`、`accept-language`（导出为 `#EXTVLCOPT:http-*`，导入仍经 `sanitizeUpstreamHeaders` 过滤）。允许列表之外的请求头不落库、不保留。
- 预览/导入响应、审计、页面 DOM 仍不包含远程 URL、正文、请求头或令牌；导出文件本身含来源地址，由管理员保管。

### 版本与 PWA

- `package.json` / `package-lock.json` 版本升至 `0.14.4`；`public/sw.js` `PWA_VERSION = '0.14.4'`，缓存修订 `r18 → r19`；相关 PWA 与 HPP 集成断言同步更新。
- 新增/更新单元测试：`tests/unit/radio-health.test.ts`（新增）、`tests/unit/audio-session.test.ts`、`tests/unit/radio-playback.test.ts`、`tests/unit/radio-view.test.ts`、`tests/unit/source-config-sync.test.ts`、`tests/unit/radio-builtin.test.ts`、`radio-admin.test.ts`、`radio-store.test.ts`。
- 更新浏览器回归脚本：`scripts/check-radio-browser.py` 覆盖健康检查按钮与 `/api/play/renew`；`scripts/check-radio-library-browser.py` 覆盖续租响应/接口。

## 2. 验收结果

| 项目 | 结果 |
|---|---|
| 类型检查 | `npm run typecheck` 通过 |
| 全量应用单测 | `npm test -- --maxWorkers=3`：134 个文件、1,816 项全部通过 |
| 本地 beta 构建 | `npm run build:pages:beta` 通过，`wrangler.jsonc` 未改动 |
| 差异检查 | `git diff --check` 通过 |
| 电台播放浏览器回归 | `python3 scripts/check-radio-browser.py` 通过（新增健康检查按钮断言）：按需健康检查脱敏延迟、HLS 连续 30 秒、跨路由不断播、影视互斥与租约顺序、在线搜索、移动端、无敏感浏览器状态 |
| 电台库与队列浏览器回归 | `python3 scripts/check-radio-library-browser.py` 通过：收藏/最近/队列同步、折叠态换台、空格播放/暂停、浮动小窗、跨上下文恢复、账号隔离、移动端 |
| 电台管理后台回归 | `python3 scripts/check-radio-admin-browser.py` 通过：内置保护、预览脱敏、导入、启停、编辑、内容更新、删除、刷新、电台 A/B 导出/预览/确认导入、移动端 |
| A/B 配置同步浏览器回归 | `python3 scripts/check-source-config-sync-browser.py` 通过：导出下载、预览脱敏与确认、CSRF、冲突禁用、移动端 |
| 直播源治理浏览器回归 | `python3 scripts/check-live-source-governance-browser.py` 通过：11 项全过（未改动直播播放逻辑） |
| 音乐台抽样 | 39 候选 → 15 通过（30 秒 PCM 持续推进）→ 写入 2 个内置源；24 失败未导入；详见 `docs/audio-source-sampling.md` |
| 单元验证覆盖 | 续租成功/瞬时失败/续租挂起 10 秒超时/租约失效重连/暂停·停止·销毁清理/无到期时间；单线路 2 次重试后 error；多线路逐条回退、全部失败与尝试上限、手动重试重置；健康检查成功首字节、HTTP 503、空体 204/0 字节、6 秒超时、3 次重定向上限与不安全重定向、DoH 解析到私网地址拒绝、并发探测合并、30 秒缓存、连续失败计数、响应脱敏、路由鉴权/CSRF/参数/归属；目录静默刷新不闪烁不切台、失败保留旧目录、隐藏页跳过、销毁清理、收藏/最近线路随刷新更新、健康检查 UI 成功/失败/当前线路/在途去重/销毁中止/状态节点位于按钮外；A/B 电台元数据与五请求头完整往返 |

## 3. 未验证与边界

- B 测试站真实登录态的续租、断流重连、备用线路、定时刷新、健康检查与音乐内置台实播需在部署后由用户实测；本地浏览器回归使用拦截的本地 HLS 样片与模拟 `/api/play/renew`、`/api/radio/health` 响应，不等同真实上游或真实租约过期。
- 1 小时长播（跨过租约 TTL 与 1 小时令牌 TTL 边界）未在本地完成真实时长验证；0.14.6 的长播与 UI 打磨待 B 实测确认后推进。
- 健康检查只验证上游可达并读到首个非空分片，不验证完整解码/可听性；6 秒超时与 30 秒缓存为固定值，未做高并发压测。
- 静默刷新仅覆盖当前已加载的电台目录；不自动刷新 Radio Browser 在线搜索结果，也不在 Worker 侧定时刷新 URL 来源（Pages 无定时触发器，URL 来源仍由管理员手动刷新）。
- 0.14.5 的睡眠定时、锁屏/蓝牙能力矩阵与遥控选台未在本轮实现：用户已确认“同意但不强制”，遥控定位为未来电视端配合手机端控制，优先级较低。
- `parseVlcOption` 新增的 `http-origin` / `http-accept` / `http-accept-language` 是本项目 `#EXTVLCOPT` 的往返扩展，外部播放器可能忽略未知选项；不影响 MyTV 自身导出/导入。
- 0.15 音乐模块未开放入口、未创建占位菜单；用户将在后续新会话开发。
- A 正式站未合并、未发布、未触碰。

## 4. 状态

| 状态 | 结果 |
|---|---|
| 本地完成 | 0.14.4 续租/自动重连/备用线路/定时刷新/按需健康检查、15 个音乐电台内置源、电台 A/B 同步增强 |
| 已提交 | 本次交付提交（见 `git log`） |
| 已推送 | 仅 `dev` 测试分支 |
| B 已部署 | 由 `dev` 推送触发 Cloudflare Pages，交付后核对 `/sw.js` 与静态资源版本 |
| A 已部署 | 否 |
| 线上实播验收 | 待用户在 `mytv-beta.pages.dev` 实测 |
