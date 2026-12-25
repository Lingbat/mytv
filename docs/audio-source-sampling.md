# 0.14 电台来源首轮抽样验证

## 结论

- **正式 30 秒轮（2026-12-25 09:11:54–09:17:54 Asia/Shanghai）共探测 12 个真实 Radio Browser 候选：6 个可听、6 个失败、0 个未测。**
- 达到“可听”的唯一标准是：独立 HTTP 探测可达，且 ffmpeg 实际解码出 PCM，30 秒墙钟内持续推进满足阈值（见下文口径）。**HTTP 200 或 M3U8 解析成功均不计为可听。**
- 本轮可听样本（脱敏 ID）：`rb-ccd52252b1`（大陆/音乐/HLS）、`rb-4e336a724e`（台湾/新闻/AAC）、`rb-722e62ce1c`（台湾/音乐/AAC）、`rb-fea17c97a7`（海外/新闻/MP3）、`rb-7689f36b8a`（海外/音乐/AAC）、`rb-0faf46b717`（海外/新闻/HLS）。
- 本轮没有香港台通过正式 30 秒轮；大陆新闻/交通、台湾交通也未通过。失败不等于永久不可用，但本轮不能把它们标为可听。
- 本地对照 3 项：连续 WAV 与有效 HLS 均成功；**HTTP 200 且 M3U8 可解析、但分片缺失的 HLS 样片在首音前失败**，说明探测没有把“200/清单解析”误算成可听。
- 6 个成功台的完整配置已仅写入服务端内置模块 `src/worker/lib/radio-builtin.ts`；本文件只保留脱敏 ID 和公开台名，不包含完整播放地址。

## 时间、环境与外部限制

| 项目 | 记录 |
|---|---|
| 正式运行时间 | 2026-12-25 09:11:54–09:17:54 Asia/Shanghai（UTC 01:11:54–01:17:54） |
| 主机环境 | macOS Darwin 25.4.0，时区 Asia/Shanghai，无显式 HTTP(S) 代理环境变量 |
| 运行时 | Node `v26.8.2`；FFmpeg `9.0.1`（构建日期 2026） |
| 探测链路 | 本机网络（经外部网络/回环权限授权）→ Radio Browser 镜像 → 电台流；**不是浏览器播放器验证，也不是多地网络探测** |
| 使用的 API 镜像 | 采样全部 10 个元数据查询由 `at1.api.radio-browser.info` 成功返回；脚本另配置 `de1.api.radio-browser.info`、`fi1.api.radio-browser.info` 作为顺序回退 |
| 外网现场限制 | 未授权时沙箱内 DNS 失败；获准后 `all.api.radio-browser.info` 仍连接重置，`nl1.api.radio-browser.info` 无法解析；`at1`/`de1` 的 `/json/servers` 可返回。没有下载全量目录 |
| 证据文件 | 脱敏原始 JSON 为当次临时产物；可复现脚本为 `scripts/check-radio-source-samples.mjs`，入库结论见本文件 |

## 分母、抽样口径与判定规则

### 发现分母

只执行 10 个小分页搜索，未导入完整目录：

| 地区 | 主查询（按 votes 倒序，`hidebroken=true`） | 交通标签补查 | 返回行数合计 |
|---|---:|---:|---:|
| 大陆 CN | `countrycode=CN`, limit 40 → 40 行 | `countrycode=CN&tag=traffic`, limit 10 → 10 行 | 50 |
| 香港 HK | `countrycode=HK`, limit 40 → 40 行 | `countrycode=HK&tag=traffic`, limit 10 → **0 行** | 40 |
| 台湾 TW | `countrycode=TW`, limit 40 → 40 行 | `countrycode=TW&tag=traffic`, limit 10 → 10 行 | 50 |
| 美国 US | `countrycode=US`, limit 25 → 25 行 | `countrycode=US&tag=traffic`, limit 10 → 5 行 | 30 |
| 英国 GB | `countrycode=GB`, limit 25 → 25 行 | `countrycode=GB&tag=traffic`, limit 10 → 1 行 | 26 |
| **合计** | 查询上限 220 行，实际返回 **196 行**，按 `stationuuid` 去重 **195 个** | | **196 行 / 195 唯一 ID** |

- **首轮样本分母：12 个真实候选**（大陆 3、香港 3、台湾 3、海外 3；海外为 2 个 US + 1 个 GB）。12 个全部进入正式探测。
- 发现池中其余 **183 个唯一候选未测**（未入选首轮样本，属于“未测”，不是失败）。
- 香港交通标签查询返回 0 行，因此香港没有交通候选；这是发现覆盖缺口，不是把 0 当作“无台”的全局结论。
- 样本之外的 3 个**本地对照**单独计数，不混入真实来源的分母。

### 类别/协议覆盖

本轮 12 个真实样本覆盖：

- 类别：新闻 6、音乐 4、交通 2（香港交通无候选）；音乐/新闻均有成功，交通 0/2 成功。
- 元数据编码：MP3 5、AAC 5、UNKNOWN 2；容器/协议维度 HLS 4（其中 2 个元数据标 `UNKNOWN`、实测为 AAC）。实测成功：直接 MP3 1（OS-01）、直接 AAC 3（TW-01/TW-02/OS-02）、HLS/AAC 2（CN-02/OS-03）。
- 传输：HTTP 明文成功 4 台（台湾 2 + 美国 2），HTTPS 成功 2 台（大陆 HLS + 英国 HLS）。明文 HTTP 在 HTTPS 页面前仍需要服务端代理或混合内容策略验证。

### 可复现的测量方法

1. **TTFB / 首字节**：对候选 URL 发独立 GET（最多 5 次重定向），记录收到首个响应体字节的耗时；HLS 这里记录的是清单首字节，不是媒体分片首字节。
2. **首音**：另起 ffmpeg，`-readrate 1` 读取输入 30 秒，输出 `16 kHz / mono / s16le` PCM；记录 ffmpeg 启动到 stdout 首个 PCM 块的耗时。该请求不带电台专属 headers（使用 ffmpeg 默认请求头）。
3. **30 秒持续推进**：`-t 30` 下，要求 PCM 解码量 ≥ 29 秒、首末 PCM 块的墙钟跨度 ≥ 28 秒、连续 PCM 块最大间隔 ≤ 3000 ms；过程设 50 秒硬超时。三者同时满足才记 `sustained30s=true`。
4. **可听判定**：只有 `verdict=success` 且 `sustained30s=true` 才计为可听；`first_audio` 有值但 30 秒不足/中途长卡顿也记失败。
5. **编码记录**：保留 Radio Browser 元数据编码和 ffmpeg 实际输入编码（如 `UNKNOWN/aac`）。元数据 `lastcheckok=1` 不作为可听证据。
6. **脱敏 ID**：真实台为 `rb-` + `SHA-256(stationuuid + "\n" + resolvedUrl + "\n" + name)` 前 10 位十六进制；不把 URL、播放路径或完整 stationuuid 写入本文件。对照项使用固定的 `local-*` ID。

### 失败阶段口径

- `http_dns`：域名解析失败；`http_tls`：TLS/证书失败；`http_connect_timeout`：在 HTTP 探测时限内未拿到响应；`http_status`：最终 HTTP 非 2xx。
- `first_audio`：HTTP 可达但 ffmpeg 未产生任何 PCM（含解码/容器/清单元数据错误）；如 `CTL-03` 的 `hls_or_stream_http_4xx` 是清单成功但分片缺失。
- `sustained_30s`：已产生首音，但解码量、墙钟跨度或块间最大间隔不满足持续阈值。
- `not_tested`：未进入探测；本轮 12 个计划真实样本中为 0，发现池其余 183 个唯一候选属于此类，不计失败。

## 真实来源抽样结果（正式 30 秒轮）

来源列 `RB@at1` = `radio-browser@at1.api.radio-browser.info`（`at1.api.radio-browser.info`）。`—` 表示该阶段没有可记录数值，不代表 0。

| 槽位 | 地区 | 类别 | 候选（公开台名） | 脱敏 ID | 来源 | 协议/容器 | 编码（元数据/实测） | HTTP | TTFB ms | 首音 ms | PCM 解码 s / 墙钟 s | 最大间隔 ms | 30s 推进 | 结论 / 失败阶段 |
| --- | --- | --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| CN-01 | 大陆 | 新闻 | 国际新闻 | `rb-94b78fa5c9` | RB@at1 | HTTPS/direct | MP3/mp3 | 200 | 2082 | 5807 | 12.43 / 29.5 | 9181 | 否 | **failed** / `sustained_30s` |
| CN-02 | 大陆 | 音乐 | 怀集音乐之声(AAC) | `rb-ccd52252b1` | RB@at1 | HTTPS/HLS | UNKNOWN/aac | 200 | 187 | 922 | 30 / 29.5 | 164 | 是 | **success** |
| CN-03 | 大陆 | 交通 | 广东交通之声 | `rb-7299ec6f6f` | RB@at1 | HTTPS/direct | MP3/mp3 | 200 | 4688 | 5582 | 16.8 / 29.0 | 9178 | 否 | **failed** / `sustained_30s` |
| HK-01 | 香港 | 新闻 | RTHK Radio 1 | `rb-a5acc62d38` | RB@at1 | HTTP/direct | MP3/— | — | — | — | 0 / 0.0 | — | 否 | **failed** / `http_connect_timeout` |
| HK-02 | 香港 | 新闻 | 香港普通话台 | `rb-dec6ec71df` | RB@at1 | HTTPS/HLS | AAC/— | — | — | — | 0 / 0.0 | — | 否 | **failed** / `http_connect_timeout` |
| HK-03 | 香港 | 音乐 | 香港电台第二台 | `rb-8048ab000f` | RB@at1 | HTTP/direct | MP3/— | — | — | — | 0 / 0.0 | — | 否 | **failed** / `http_connect_timeout` |
| TW-01 | 台湾 | 新闻 | 中廣新聞網 | `rb-4e336a724e` | RB@at1 | HTTP/direct | AAC/aac | 200 | 1632 | 2051 | 30 / 29.5 | 52 | 是 | **success** |
| TW-02 | 台湾 | 音乐 | 中廣流行網 | `rb-722e62ce1c` | RB@at1 | HTTP/direct | AAC/aac | 200 | 1190 | 2396 | 30 / 29.5 | 61 | 是 | **success** |
| TW-03 | 台湾 | 交通 | 警察廣播電台 - 台北台 | `rb-f58ff90e7b` | RB@at1 | HTTP/HLS | AAC/— | — | — | — | 0 / 0.0 | — | 否 | **failed** / `http_dns` |
| OS-01 | 海外（US） | 新闻 | NPR 24 Hour Program Stream | `rb-fea17c97a7` | RB@at1 | HTTP/direct | MP3/mp3 | 200 | 2206 | 924 | 30 / 29.5 | 47 | 是 | **success** |
| OS-02 | 海外（US） | 音乐 | Radio Paradise Main Mix (EU) 320k AAC | `rb-7689f36b8a` | RB@at1 | HTTP/direct | AAC/aac | 200 | 301 | 630 | 30 / 29.5 | 29 | 是 | **success** |
| OS-03 | 海外（GB） | 新闻 | BBC Radio 5 Live (128k) | `rb-0faf46b717` | RB@at1 | HTTP/HLS | UNKNOWN/aac | 200 | 534 | 1225 | 30 / 29.7 | 618 | 是 | **success** |

补充说明：

- `CN-01`、`CN-03` 虽然 HTTP 200 且都解码出部分 PCM，但分别只有 12.43s / 16.8s 有效音频，且最大间隔约 9.18s，因此按 30 秒口径失败；它们不能因为“能起播”而算可听。
- `HK-02` 与 `CN-03` 在正式轮前的 5 秒预探测曾得到 PCM，但正式 30 秒轮分别出现 HTTP 连接超时和持续推进失败，说明短时预探测不足以判定稳定可听。本表只采用正式 30 秒轮。
- 6 个成功台没有依赖电台专属 `headers`；ffmpeg 默认请求即可解码。`CN-02`、`OS-03` 的 Radio Browser `codec` 为 `UNKNOWN`，实测输入为 AAC；不能把未知元数据当成编码失败或成功依据。

## 本地对照结果（同一探测链路）

对照由脚本在临时目录用 ffmpeg 生成，经 `127.0.0.1` 随机端口 HTTP 服务提供；结束后立即关闭服务并清理临时文件。对照不计入真实来源分母。

| 槽位 | 对照 | 脱敏 ID | 协议/容器 | 编码（元数据/实测） | HTTP | TTFB ms | 首音 ms | PCM 解码 s / 墙钟 s | 最大间隔 ms | 30s 推进 | 结论 / 失败阶段 |
|---|---|---|---|---|---:|---:|---:|---:|---:|---|---|
| CTL-01 | 本地连续 WAV（38 秒源） | `local-wav` | HTTP/direct | PCM/pcm_s16le | 200 | 7 | 67 | 30 / 29.5 | 181 | 是 | **success** |
| CTL-02 | 本地可控 HLS（有效分片） | `local-hls-ok` | HTTP/HLS | AAC/aac | 200 | 3 | 75 | 30 / 29.5 | 33 | 是 | **success** |
| CTL-03 | 本地 HLS（200 清单但分片缺失） | `local-hls-bad` | HTTP/HLS | AAC/— | 200 | 2 | — | 0 / 0.0 | — | 否 | **failed** / `first_audio`（`hls_or_stream_http_4xx`） |

`CTL-03` 是负对照：HTTP 状态 200、M3U8 可解析，但分片 404，ffmpeg 未产生 PCM，因此明确判失败。这验证了“解析/200 不等于可听”的判定门槛。

## 结果分层与未测边界

| 类别 | 数量 | 说明 |
|---|---:|---|
| 真实成功 | 6 / 12 | 均满足 30 秒 PCM 持续推进阈值；已作为服务端内置配置接入 |
| 真实失败 | 6 / 12 | 大陆 2（持续推进失败）、香港 3（连接超时）、台湾 1（DNS 失败） |
| 真实样本内未测 | 0 / 12 | 计划内 12 台全部进入探测；未把失败写成未测 |
| 发现池未入选未测 | 183 / 195 唯一 ID | 小分页发现但未进入首轮样本；不是失败，也不当作可用 |
| 香港交通候选 | 0 | `tag=traffic` 小分页返回 0，覆盖缺口 |
| 本地对照 | 2 成功 / 1 预期失败 | 不计入真实来源分母 |

## 可复核性、限制与下一步

### 复现命令

```sh
# 完整 30 秒联合探测（真实来源 + 本地对照；落盘结果脱敏）
node scripts/check-radio-source-samples.mjs --mode all --duration 30 --out /tmp/radio-all-30.json

# 只跑本地对照（无需外网，但需要本机回环监听权限）
node scripts/check-radio-source-samples.mjs --mode controls --duration 30

# 只跑实时来源（同样需要外网权限）
node scripts/check-radio-source-samples.mjs --mode live --duration 30
```

脚本内置了输出前 URL 扫描：检测到 `http(s)`、`rtmp(s)`、`rtsp`、`mms`、`icy` 等完整地址会在落盘/打印前拒绝输出。脚本源码没有敏感凭证，也没有真实电台播放地址；命令行只出现公共 API 镜像和运行期本地回环地址。

### 本轮未验证

- 未在浏览器中验证 `hls.js`、自动播放策略、CORS、CSP、混合内容或页面切换时的资源释放；结果不能直接等同于浏览器端可播。
- 只在本机单网络、单时间窗口采样；未覆盖多地区、运营商、IPv6 差异，也未做 24 小时稳定性/切台释放验证。
- 只做了 10 个小分页查询，未覆盖完整 Radio Browser 目录；未验证 `jiexiang-radio`、`IPTV Hacks`、`IPTV Free` 或 `lx-music-source` 的可用性。
- 4 个成功台使用明文 HTTP（台湾 2 台、美国 2 台）；在 HTTPS 页面部署前需另行验证同源代理/混合内容策略。
- 成功台的完整地址、主页和 logo/artwork 字段只存在于服务端内置配置，不在本文、前端响应或日志中暴露。

### 改动文件

- 新增 `scripts/check-radio-source-samples.mjs`：可复现的 30 秒本地对照 + Radio Browser 小样本探测与脱敏报告。
- 新增本文件 `docs/audio-source-sampling.md`：本轮口径、分母、环境、逐台结果与结论。
- `docs/audio-handoff.md` 保持未改动（原有未跟踪文件）；未修改 `package.json`、`public/*`、`src/*`、`migrations/*`、`tests/*`。
