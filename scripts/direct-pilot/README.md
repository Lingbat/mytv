# MyTV 0.17.1 直连试点运行与独立验收说明

本目录只用于本地隔离验证，不接入生产入口、默认播放器、真实来源或真实账号数据。文档导航：[旧基线结果](RESULTS.md) · [四频道说明](CHANNELS.md) · [四频道联调结果](CHANNEL_RESULTS.md) · [真实来源隔离验证结果导航](#23-真实来源隔离验证结果导航) · [真实来源阶段验收](../../docs/architecture/real-source-review.md)。本文说明共用运行方式与边界。旧 `audio`/`video` 基线的结论只看 `RESULTS.md`，四频道 `live`/`vod`/`music`/`radio` 的条目、开关、交互和限制看 `CHANNELS.md`，四频道机器结论与缺口只看 `CHANNEL_RESULTS.md`。

## 1. 固定范围、旧基线与四频道扩展

固定来源为 `providerId=pilot`、`providerRevision=r1`、`scope=general`。客户端只提交条目句柄与能力，`mediaOrigin` 由服务端注入，不读取真实来源配置。

| 范围 | `itemId` | 固定路径 | 引擎与格式 | 合成内容 |
| --- | --- | --- | --- | --- |
| 旧基线 | `audio` | `/tone.wav` | `html-media` / `progressive` | 12 秒单声道 PCM WAV，支持 HEAD、Range 206/416 与匿名 CORS |
| 旧基线 | `video` | `/master.m3u8` | `mse` / `hls` | 两级码率 HLS，含 master、variant、AES-128 密钥与 TS 分片 |
| 四频道 `live` | `live-1`、`live-2` | `/live-1.m3u8`、`/live-2.m3u8` | `mse` / `hls` | 两级码率加密 HLS，4 段滑动窗口，非无限真实直播 |
| 四频道 `vod` | `vod-1`、`vod-2` | `/vod-1.m3u8`、`/vod-2.m3u8` | `mse` / `hls` | 复用完整 20 秒两级码率 AES-128 HLS |
| 四频道 `music` | `music-1`、`music-2` | `/music-1.wav`、`/music-2.wav` | `html-media` / `progressive` | 复用 12 秒合成 PCM WAV |
| 四频道 `radio` | `radio-1`、`radio-2` | `/radio-1.wav`、`/radio-2.wav` | `html-media` / `progressive` | 复用有限 12 秒合成 PCM WAV，非无限广播流 |

旧 `audio`、`video` 始终保留，不依赖四频道开关。`live`、`vod`、`music`、`radio` 是独立开关，组件 `mountChannelPilot` 未传 `enabledChannels` 或传入空数组时全部关闭，Node 控制面未设置 `MYTV_PILOT_CHANNELS` 时同样全部关闭。显式启用列表固定为 `live,vod,music,radio` 的子集，并按其顺序规范化去重。`demo.py` 作为本地演示入口默认显式启用全部四频道，可用 `--channels` 改为子集，这不改变组件与控制面的默认关闭行为。

控制面只提供三个同源 POST 路由，要求会话、CSRF、同源校验和 `Cache-Control: no-store`。成功计划为 `strict-direct` / `web-direct`，默认同一账号只持有一个活跃租约，四频道演示进程通过 `MYTV_PILOT_MAX_CONCURRENT=2` 显式提供两个名额以验证直播副屏。不支持的终端、格式、引擎、未启用频道或匿名 CORS 返回明确拒绝，不分配租约、不携带媒体地址，也不回落到 `/p/` 或任何代理。客户端提交 URL、Header、Cookie、凭据、私密作用域或 `streamId` 会被 schema 拒绝，`replaces` 必须沿用原租约 ID 并原子递增代次。

## 2. 运行入口

### 2.1 旧基线（仅 `audio` / `video`）

在仓库根目录执行旧基线隔离联调，默认更新 `scripts/direct-pilot/RESULTS.md`：

```sh
python3 scripts/direct-pilot/qa.py
```

只看标准输出而不覆盖旧结果文件时：

```sh
python3 scripts/direct-pilot/qa.py --no-results
python3 scripts/direct-pilot/qa.py --wait-deps 30 --node-timeout 45
```

`qa.py` 退出码 `0` 为报告通过、`1` 为场景或断言失败、`2` 为缺少并行依赖。存在失败、未知计数或违例时不得视为通过。`--keep-temp` 保留临时夹具供排查，`PILOT_DEBUG=1` 输出控制面清理提示。

只验证 TLS、旧合成 WAV、Range/CORS、两级 HLS、AES-128 与匿名请求时，可单独运行：

```sh
python3 scripts/direct-pilot/media.py
```

### 2.2 四频道扩展（`live` / `vod` / `music` / `radio`）

四频道本地命令如下。完整条目、交互按钮和 `--smoke` 验收范围见 `CHANNELS.md`，实际结果与缺口见 `CHANNEL_RESULTS.md`。

```sh
# 媒体夹具与别名自检，不启动浏览器
python3 scripts/direct-pilot/channel_media_test.py

# 可选：额外验证无头 Chrome 中的合成播放
python3 scripts/direct-pilot/channel_media_test.py --browser

# 无头冒烟：只验收面板挂载、显式开关、隔离与未自动播放
python3 scripts/direct-pilot/demo.py --smoke
python3 scripts/direct-pilot/demo.py --channels live vod --smoke

# 交互演示：启动本机隔离 HTTPS 与浏览器，关闭窗口或 Ctrl+C 后清理
python3 scripts/direct-pilot/demo.py --channels live,music

# 无头 Chrome 面板 UI 交互验收：点击 data-pilot-* 控制并检查窄屏、副屏、预取与暂停恢复
python3 scripts/direct-pilot/panel_test.py

# 四频道完整无头浏览器联调，默认更新 CHANNEL_RESULTS.md
python3 scripts/direct-pilot/channel_qa.py
python3 scripts/direct-pilot/channel_qa.py --no-results
```

`demo.py`、`panel_test.py`、`channel_qa.py` 与 `channel_media_test.py --browser` 会启动本机 Chrome/Chromium。若只需无浏览器回归，使用 `channel_media_test.py`（不带 `--browser`）和项目单元测试。`channel_qa.py` 退出码 `0` 为通过、`1` 为失败、`2` 为缺少并行依赖，失败、未知或违例不得视为通过。四频道命令同样只绑定本机回环地址，不联网下载来源或浏览器。

手工诊断控制面时使用：

```sh
node scripts/direct-pilot/server.mjs https://127.0.0.1:<port>
MYTV_PILOT_CHANNELS=live,vod,music,radio MYTV_PILOT_MAX_CONCURRENT=2 \
  node scripts/direct-pilot/server.mjs https://127.0.0.1:<port>
```

参数必须是规范化的回环 HTTPS 精确 Origin。虽然 `server.mjs` 命令行解析暂时接受 `http:`，handler 会以 `pilot_config_invalid` 拒绝。stdout 仅输出本次进程的随机 `port`、临时 `cookie` 和 `csrf`，不得写入日志、Issue 或长期环境变量。正常使用直接依赖 `qa.py`、`channel_qa.py` 或 `demo.py` 启动的夹具与测试页。

### 2.3 真实来源隔离验证结果导航

真实来源验证、本地 v2 隔离链路与上面的 v2 合成实验分开记账。独立 Chrome 来源验证由隔离真实 Chrome 直连获准的公开匿名 HTTPS 来源，不经过 v2 `pilot` 控制面。v2 合成实验只用 `127.0.0.1` 合成站点/媒体验证契约与播放器。`REAL_CHAIN.md` 则将固定预登记样本、v2 控制面和隔离真实 Chrome 组合在本地隔离环境，第三轮最终复验为 5/5。所有本地结果都不等于生产环境零媒体流量验收，当前状态与未测分母见[真实来源阶段验收](../../docs/architecture/real-source-review.md)。

| 结果文档 | 范围与用途 |
| --- | --- |
| [SOURCE_INVENTORY.md](SOURCE_INVENTORY.md) | 离线静态盘点，覆盖四频道条目、线路形态、静态硬排除和未知分母 |
| [REAL_LIVE.md](REAL_LIVE.md) | 隔离真实 Chrome 直播 HLS 验证及缺口 |
| [REAL_VOD.md](REAL_VOD.md) | 普通 MacCMS 元数据采集、独立授权门禁与官方 HLS 对照 |
| [REAL_AUDIO.md](REAL_AUDIO.md) | 音乐 Resolver 出站审查、电台预登记与 30 秒隔离浏览器实测 |
| [RESTRICTED_SOURCES.md](RESTRICTED_SOURCES.md) | HPP、HGhub 和私密来源的匿名直连准入评审与阻断理由 |
| [REAL_CHAIN.md](REAL_CHAIN.md) | 固定 `pilot/r1/general`、`live`、`mse/hls` 的本地 v2 隔离链路。第三轮最终复验 5/5，完整停播观测窗口无新增，Node `fetch` 前后均为 0，离线测试 36/36 |
| [VOD_DIAGNOSIS.md](VOD_DIAGNOSIS.md) | 固定 4 个点播目录的单次本地元数据分层诊断。0 份有效载荷、0 次媒体与浏览器请求，不代表 Worker 现场或来源无内容 |
| [LIVE_POLICY.md](LIVE_POLICY.md) | 直播 query、编码、重定向与多 CDN 的离线政策分类。分类不是授权，不放宽既有准入与阻断规则 |
| [MUSIC_METADATA.md](MUSIC_METADATA.md) | 默认关闭的本地合成纯元数据模块与旧 Resolver 出站风险核实。不含真实曲目、网络、浏览器播放或生产接线 |

本轮本地 v2 隔离链路首轮 5 条均有画面，但 Cookie 检查未过，0/5 通过。第二轮复测 5/5，每条 8 秒，首帧 852–1941 ms，稳态进度 6.015–6.981 s，每条 `plan`/`stop` 各 1，Node `fetch` 尝试 0。第三轮最终复验 5/5，首帧 737–1266 ms，稳态进度 6.696–7.222 s，媒体请求 24 次，完整停播观测窗口无新增，Node `fetch` 前后均为 0，`real_chain_test` 36/36。前两轮记录保留，最终结论以 `REAL_CHAIN.md` 为准。以上仅为本地隔离桌面 Chrome 证据，不代表生产零中转、默认开启或其他终端。

这些文档中的真实地址、账号配置、第三方正文、媒体和 HAR 都不进入公开仓库。旧基线或四频道合成结果仍只以 `RESULTS.md`、`CHANNEL_RESULTS.md` 为准。

### 2.4 0.17.2 本地增补导航

0.17.2 增补整体保持 **NO-GO**，不进入 L2/L3/L4，不切换默认播放或旧路径；当前唯一决策与放行口径见 [BETA_READINESS.md](BETA_READINESS.md) 顶部。共享 `dev` 已推送 `d50d92a` 且 CI `52693847820` 成功，但 B 生产仍为 `5785918`，自动部署关闭，代码尚未上线。下列早期报告按各阶段口径保留，正式试点源码与独立 Beta 构建见 2.5 节，具体结果、计数与缺口以对应报告为准。

- [APP_DEMO.md](APP_DEMO.md)：本地真实产品页集成夹具，使用隔离真实 Chrome、临时回环 HTTPS 与合成直播；`admin`/`user` 身份和普通用户 403 属 L1 夹具模拟权限，不等同真实账号、真实权限、授权撤销或生产角色。[app_renewal.py](app_renewal.py) 由 Playwright 本地拦截续租并注入 403 `lease_invalid`，属于本地故障注入，不代表真实后台续租失败。
- [COVERAGE_COMPARE.md](COVERAGE_COMPARE.md)：固定 40 行的严格直连/旧路径离线对照；旧路径无真实采样，旧路径可比 0/40，合成对照不代表真实覆盖或现场结论。
- [WORKER_ACCEPTANCE.md](WORKER_ACCEPTANCE.md)：正式试点 Worker 与 D1 的独立验收，覆盖默认入口隔离、开关、管理员鉴权、矩阵 `egress` 快照、租约生命周期、kill、注销与禁号清理、0019 增量迁移和零外联。结果为本地 Miniflare 与合成账号证据，不代表 B 站现场。
- [FORMAL_UI.md](FORMAL_UI.md)：正式编译页面的客户端与 UI 验收，使用本地 API 模拟覆盖管理员矩阵、直播同意、拒绝文案、SPA 清理与隔离，不代表真实 Worker 或生产验收。
- [FORMAL_SERVER.md](FORMAL_SERVER.md)：正式编译 Worker 的本地回环控制面后端，使用真实临时 D1、合成管理员和出站阻断，不代表线上绑定或真实账号验收。
- [FORMAL_CHAIN.md](FORMAL_CHAIN.md)：正式编译页面、Worker、临时 D1 与真实 Chrome 的隔离联调协议和报告。离线测试、真实 Chrome 串行实测与当前阻塞均以该报告为准。
- [EGRESS_WINDOW.md](EGRESS_WINDOW.md)：`mytv.egress.v1` 五层流式窗口门槛与 ECS `/proc/net/dev` 只读主机采样。仅作应用侧诊断且已停止扩展；共享网卡采样不能归因媒体，均不替代 B 平台网络记录或补作零媒体证据。
- [BETA_READINESS.md](BETA_READINESS.md)：**第四阶段 B 站试点准备唯一当前决策**、冻结范围、唯一权威证据口径与独立复核结果；整体 NO-GO，并保留 E6 历史评审与当前本地实现差异。
- 其他 0.17.2 本地报告：[MATRIX.md](MATRIX.md)、[ENDURANCE.md](ENDURANCE.md)、[TERMINALS.md](TERMINALS.md)、[METADATA_COMPAT.md](METADATA_COMPAT.md)、[EGRESS_GATE.md](EGRESS_GATE.md)；结果与缺口只看对应文件。

### 2.5 0.17.2 正式试点源码与独立 Beta 构建（未部署）

本节记录共享 `dev` `d50d92a`（已推送，CI `52693847820` 成功）中的正式试点源码。B 生产仍为 `5785918`，自动部署关闭，beta 三项绑定已核对匹配，远端迁移仅 `0019_pilot_leases.sql` 未应用。代码尚未上线，未采集生产证据，整体 **NO-GO**，仅为第四阶段 B 站试点准备，不等同 L2 放行或部署授权。**当前唯一决策与放行口径见 [BETA_READINESS.md](BETA_READINESS.md) 顶部**。默认构建、`public/` 和旧路径保持原状，以下行为只存在于显式生成的独立试点产物或默认关闭的开关之后。

- **构建隔离。** 常规 `npm run build:pages:beta` 继续生成 `dist/pages`，入口为 `src/worker/index.ts`。显式执行 `node scripts/build-pages.mjs --beta --direct-pilot`（缺少 `--beta` 会拒绝）才生成 `dist/pages-pilot`，入口为 `src/worker/index-pilot.ts`。包装入口只接管 5 个固定试点路径，其余请求原样回落原 Worker。
- **试点产物。** 试点构建将 `src/client/direct-pilot.js` 打包为 `dist/pages-pilot/assets/direct-pilot.js`，仅在输出副本的 `assets/app.js` 末尾追加 `import {installDirectPilot} from './direct-pilot.js'; installDirectPilot({getAuth:()=>authState,Hls:window.Hls});`。输出副本的 `sw.js` 使用独立 `mytv-shell-pilot-` 缓存前缀和内容摘要版本，`_headers` 仅对 `assets/app.js` 与 `assets/direct-pilot.js` 添加 `no-store`，并把固定摘要校验得到的精确 HTTPS Origin 加入 `media-src` 和 `connect-src`。仓库 `public/`、`dist/pages` 和普通构建行为不变。
- **开关与接口。** `MYTV_PILOT_MATRIX` 仅精确等于 `"1"` 开启矩阵，`MYTV_PILOT_LIVE` 仅接受固定五条预登记直播条目及其摘要白名单，`MYTV_PILOT_KILL` 仅精确等于 `"1"` 紧急停签，未配置时默认关闭。管理员可读取 `GET /api/admin/pilot-config`（返回 `{adminMatrix, live}`，`live` 为 `null` 或 `{itemId, mediaOrigin, urlSha256}`）与 `GET /api/admin/pilot-matrix`（matrix.py 管理员 payload 形状，固定 40 行且生产证据全部 `unknown`，顶层附带 `egress` 当前实例快照）。写入沿用 v2 三接口 `POST /api/v2/playback/plans`、`POST /api/v2/playback/leases/renew`、`POST /api/v2/playback/leases/stop`，要求管理员会话、CSRF、同源、POST 和无查询参数，响应均为 `no-store`。`MYTV_PILOT_MATRIX` 未开启且 `MYTV_PILOT_LIVE` 未命中固定条目时配置接口为 404，矩阵未开启时矩阵接口为 404，未启用直播时 plan/renew 为 404，旧路径不改变，禁止自动回落到 `/p/` 或任何代理。
- **矩阵 `egress` 与熔断。** 路由与守卫位于 `src/worker/routes/direct-pilot.ts`、`src/worker/lib/direct-egress.ts`。`/api/admin/pilot-matrix` 的 `egress` 字段来自 `readDirectEgressSnapshot()`，仅展示当前 Worker 模块实例经控制面的 `plan/renew/stop` 请求、放行、完成、失败、kill 与熔断阻止计数，以及 `closed/open/half_open` 熔断状态。`scope` 为 `control-handler-only`，`measurement.networkLayer` 为 `not-observed`，`mediaRequests` 与 `mediaBytes` 均为 `null`，表示网络层未观测，不能当作云端零媒体证据。`guardDirectEgress` 包住 `createPilotHandler` 调用，`MYTV_PILOT_KILL="1"` 时在处理器前阻止 plan/renew 并返回 503 `strict_direct_unavailable`，stop 保留用于清理租约。plan/renew 连续 5 次 5xx 或异常打开 30 秒熔断，冷却后仅放行一个半开探测，成功关闭、失败立即重新打开，4xx 不计故障，stop 不受熔断阻断。状态只属于当前 isolate 的模块内存，不写入 D1，也不跨实例汇总。
- **出站采集。** `MYTV_EGRESS_WINDOW` 默认关闭，仅精确匹配 `^w-[0-9a-f]{12}$` 时启用。采集代码位于 `src/worker/lib/pilot-telemetry.ts`、`src/worker/routes/proxy.ts`、`src/worker/lib/ip-media.ts`、`deploy/lx-bridge/src/egress-telemetry.mjs`、`services/hghub/bridge/worker.mjs`、`services/lx-resolver/egress-observer.mjs` 与 `services/hghub/egress.go`。输出固定七字段 `mytv.egress.v1` JSONL，覆盖 `worker`、`lx_bridge`、`hghub_bridge`、`resolver`、`hghub` 五层。`bytes` 只代表观察点实际读取的响应体字节，取消、异常或不可测为 `null`。HGhub 的 DNS、TLS 与插件边界记为 `unknown`。ECS `/proc/net/dev` 已做只读试采，但共享网卡数据不能归因媒体，也不能替代 ECS 零媒体证据。窗口门槛见 [EGRESS_WINDOW.md](EGRESS_WINDOW.md)。应用侧采集与健康自检仅作诊断，停止扩展，不替代 B 平台网络记录。
- **迁移。** `migrations/0019_pilot_leases.sql` 仅增量新增 `pilot_leases`、`pilot_lease_requests`、索引与触发器，不保存媒体 URL、Origin、Header、凭据或序列化计划。触发器在写入时复核会话与账号状态，并在注销、禁用、删除和过期时清理。构建不会自动应用 D1 迁移，远端当前仅 0019 未应用，应用需单独授权。
- **回滚。** 优先关闭 `MYTV_PILOT_LIVE`、`MYTV_PILOT_MATRIX` 或设置 `MYTV_PILOT_KILL="1"` 停止新签与续租，保留已认证的 stop 清理既有租约，必要时切回已验证的普通 `dist/pages` 产物。采集开关 `MYTV_EGRESS_WINDOW` 可独立关闭。增量表可被旧代码忽略，回滚不自动删表或恢复 D1，数据库恢复仍属独立授权动作。若回退版本默认代理，仍须保留 strict 环境的网络侧禁转约束。回滚后核对绑定、SW 缓存与拒绝路径；真实账号撤销与回滚演练仍必需。唯一权威证据仍为可归属该组、版本与窗口、覆盖全部出站的 B 平台网络记录（含 HEAD 探测请求与字节）。当前只有本地离线验收，尚无 B 站回滚演练与生产采样。
- **验收入口。** Worker 与 D1 本地验收见 [WORKER_ACCEPTANCE.md](WORKER_ACCEPTANCE.md)，正式编译页面的客户端与 UI 验收见 [FORMAL_UI.md](FORMAL_UI.md)，正式后端桥接见 [FORMAL_SERVER.md](FORMAL_SERVER.md)，正式编译端到端链路见 [FORMAL_CHAIN.md](FORMAL_CHAIN.md)，就绪评审与当前差异见 [BETA_READINESS.md](BETA_READINESS.md)，流式窗口门槛见 [EGRESS_WINDOW.md](EGRESS_WINDOW.md)，离线证据门禁见 [EGRESS_GATE.md](EGRESS_GATE.md)。各报告中的已验证数量、待验项和阻塞以报告原文为准。`d50d92a` 隔离产物本地 5/5 及独立复核（按脱敏报告重算 5/5、25 次媒体请求 5+3+17、临时原件 105/105 指纹匹配，未重播、无原始浏览器跟踪）仅为有限本地证据，不能外推至 `27152e8` 或 B 站；这些本地结果不等同 B 站部署、真实账号权限或生产零媒体流量验收。

## 3. 依赖

| 依赖 | 用途 | 已验证环境 |
| --- | --- | --- |
| Node.js / npm | `server.mjs`、esbuild、Miniflare、HLS.js 与 Node 测试 | Node `v26.8.2`、npm `12.2.3` |
| 项目 Node 依赖 | `esbuild`、`miniflare`、`hls.js` 与测试工具，含 devDependencies | 需完整 `npm ci`，禁用 devDependencies 时不支持本试点 |
| Python 3.10+ | `media.py`、`channel_media_test.py` 仅用标准库，`qa.py`/`channel_qa.py`/`demo.py` 另需 Playwright | Python `3.12.14` |
| Playwright + Chrome/Chromium | 无头浏览器播放、CORS、CSP、Range、切台、副屏与账本交叉检查 | Chrome `158.0.8127.108` 无头模式 |
| OpenSSL / FFmpeg | 生成临时自签回环证书与合成 WAV/H.264/AAC 加密 HLS | OpenSSL `3.6.4`、FFmpeg `9.0.1` |

脚本不会联网下载来源或浏览器。缺少 `node_modules` 时需先在仓库根目录安装依赖。若运行环境禁止绑定本地端口，应获准访问回环网络或在非沙箱终端运行。

## 4. 隔离边界

- 生产入口隔离：历史 0.17.1 本地夹具仅由 `scripts/direct-pilot/server-entry.ts` 组合本地路由，`leases.sql` 为夹具结构。0.17.2 正式试点源码新增独立 `src/worker/index-pilot.ts`、`dist/pages-pilot` 构建与 `migrations/0019_pilot_leases.sql`，默认 `src/worker/index.ts`、`dist/pages`、`public/` 与旧播放路径保持原状，详见 2.5 节。
- 网络隔离：站点/API、媒体和禁止访问陷阱绑定 `127.0.0.1` 的不同临时端口，构成三个 HTTPS Origin。页面 CSP 仅允许站点、注入的媒体 Origin 与 MSE `blob:`。
- 身份与数据隔离：使用随机 D1 名称、临时目录、合成用户、内存会话、随机 Cookie/CSRF，不读取真实账号、生产 D1、远端 KV、R2 或真实服务绑定。
- 控制面隔离：`server.mjs` 以仅含 `DB` 绑定的 Miniflare 运行，`globalThis.fetch` 被替换为阻断并计数函数，`/__pilot_counts` 仅由本机 QA 直读，对浏览器隐藏。
- 媒体隔离：WAV、HLS、AES-128 密钥和证书均为本次运行生成的临时合成资源。媒体请求保持匿名，不携带 Cookie 或 Authorization。

## 5. 生命周期与清理

`qa.py`、`channel_qa.py`、`demo.py` 与 `panel_test.py` 在 `finally` 中关闭浏览器上下文、终止 Node 子进程、停止回环服务器、关闭线程并删除本次夹具目录，`media.py` 与 `channel_media_test.py` 也会停止临时集群。`server.mjs` 处理 `SIGINT`、`SIGTERM`、`SIGHUP` 与未捕获异常，恢复 `globalThis.fetch`、关闭服务、释放 Miniflare 并清理 workerd 临时目录。

临时目录前缀为 `mytv-direct-pilot-`。正常退出不应残留监听进程或目录。`SIGKILL`、崩溃或 `--keep-temp` 可能保留目录。清理前先确认对应进程已退出，再只删除本次启动的具体目录，避免宽泛通配符误删其他任务。若浏览器崩溃，同时检查 Playwright 启动的无头 Chrome 是否退出。

## 6. 证据与结果口径

- 旧基线与四频道分开记账。`RESULTS.md` 只记录旧 `audio`/`video` 场景，`CHANNEL_RESULTS.md` 记录显式启用四频道后的场景、禁用与兼容、隔离汇总和缺口，不能用其中一份结果推断另一份能力。
- 正常结论必须同时检查场景检查、站点/API 账本、媒体账本、陷阱账本、Node 出站计数和浏览器事件，单一层的 0 不能替代其他层。
- 站点账本只能出现同源 v2 控制请求，不能有隐藏 `/p/` 中继或媒体字节。显式 `/p/trap` 探针返回 410 并单列。
- 媒体账本与 Playwright 事件交叉证明媒体由浏览器匿名直连注入的媒体 Origin。Node 出站计数只覆盖被替换的 Node `fetch`，不覆盖 workerd/D1、Python 或整个操作系统。
- 当前联调状态、通过/失败数量、逐项结果和缺口只看对应结果文件，不从本文或旧快照推断，也不手工改绿。

## 7. 限制与未验证项

### 7.1 旧基线限制

- `RESULTS.md` 只覆盖 `audio`、`video` 两个旧条目及默认单活跃租约，不证明四频道 `live`/`vod`/`music`/`radio`、显式开关、直播副屏、四频道快速切台、点播预取或音乐暂停恢复。
- 旧基线结果仍仅覆盖本机临时回环 HTTPS、合成媒体和无头 Chrome，不代表 Safari/iOS、Android Chrome、PWA 独立窗口、原生客户端或真实设备后台恢复。
- 旧基线未验证真实来源、真实上游 CORS、签名 URL、CDN 重定向、字幕、音轨、DRM、直播或运营配额。

### 7.2 四频道扩展限制

- `CHANNEL_RESULTS.md` 的四频道检查只覆盖本机 Chrome/Chromium、临时自签 HTTPS 和合成数据，不等同于真实来源、真实电台、Safari/iOS、Android Chrome、PWA 独立窗口或长时间后台恢复验收。
- `live-1`/`live-2` 是有限分片循环的合成滑动清单，不验证真实低延迟直播、长时间漂移或上游更新。`music` 与 `radio` 复用有限 12 秒 WAV，不验证无限广播流、真实音乐解析、DRM、鉴权、字幕、音轨切换、载入取消或断网续签。
- `demo.py --smoke` 只验收挂载、开关、隔离和无自动播放，不验收实际解码、拖动、切台、副屏、暂停恢复或续租。实际合成播放能力以 `channel_qa.py` 结果和交互验证为准。
- 预取仍是实验项。它只允许针对已启用的 `vod` 从 `vod-1` 到 `vod-2` 做一次有界主清单探测，不承诺提速，不纳入本次放行结论。
- `panel_test.py` 覆盖无头 Chrome 的面板点击、副屏、预取、暂停恢复和 320/360 窄屏，不代表 Safari/iOS、Android Chrome、真实触控或键盘焦点恢复验收。

### 7.3 共用实现限制

- 重定向最终目标仍依赖页面 CSP 约束，`player.js` 的初始 URL 校验与 `xhrSetup` 不能代替等价的来源重定向策略。
- 自然 `ended` 已触发停租和媒体清理，切台期间迟到的旧 `ended` 由当前代次与播放状态隔离，但仍需在真实浏览器和集成页面验收。
- 超时、取消或页面直接销毁后的迟到计划只能依靠短租约 TTL 收敛，该窗口内可能出现并发限制。
- 租约内存态与 D1 队列只适合单进程短时试点，不等价于跨 isolate 分布式锁或生产并发实现。
- 本地合成通过不等于线上零媒体流量验收，生产环境仍需实际网络监测、平台限流和权限验证。
- 历史 0.17.1 夹具未推送、未合并、未部署。当前 0.17.2 源码已推送 `dev` `d50d92a`，CI `52693847820` 成功，未合并 `main`、未部署，B 生产仍为 `5785918`，自动部署关闭。试点未改 A/B 站入口、默认行为或真实凭据，未采生产证据，整体仍为 **NO-GO**，当前唯一决策见 [BETA_READINESS.md](BETA_READINESS.md) 顶部。
