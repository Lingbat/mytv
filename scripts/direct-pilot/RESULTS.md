# MyTV 0.17.1 直连试点联调结果

- 结论：**通过**（`pass`）
- 生成时间（UTC）：`2026-12-29T13:05:38Z`
- 代码状态：分支 `dev`，HEAD `5785918`；未提交、未推送、未部署
- 浏览器：Chrome 158.0.8127.108，无头模式；仅本机回环临时 HTTPS
- 范围：仅合成音频/视频、临时回环证书、临时测试密钥与本地进程；未改生产入口、默认播放行为、真实来源或敏感数据

## 固定夹具与隔离策略

- 三个临时回环 HTTPS Origin：站点兼 API、媒体源、禁止访问陷阱；三者端口不同且互不混用。
- 固定 provider：`providerId=pilot`、`providerRevision=r1`、`scope=general`。
- `itemId=audio`：`/tone.wav`，`html-media` + `progressive`，合成 WAV。
- `itemId=video`：`/master.m3u8`，`mse` + `hls`，两级 AES-128 加密多码率 HLS。
- 站点 Cookie 属性：`Path=/api/`、`Secure`、`HttpOnly`、`SameSite=Strict`；Cookie 不按端口隔离，但媒体路径均不匹配 `/api/`，且媒体与陷阱账本均检查无 Cookie/Authorization。
- 站点 CSP：`media-src <媒体Origin> blob:`（不含 `'self'`/通配符），`connect-src 'self' <媒体Origin>`，`default-src 'none'`；`blob:` 仅用于 MSE 的本地 MediaSource。
- API 转发：保留浏览器 `Origin` 与 `Host`，向 Node 增加 `x-pilot-origin=<站点Origin>`；`GET /__pilot_counts` 仅由 QA 直接访问 Node，站点层拒绝暴露给浏览器。

## 媒体自检

- 合成 WAV：`1152078` 字节，12 秒；Range 206/416、HEAD、CORS 预检与拒绝均检查。
- 合成 HLS：`/master.m3u8`（master → variant → AES-128 key → TS 分片），2 个码率变体，AES-128 加密密钥 16 字节；清单/密钥/分片均限定媒体 Origin 并要求 CORS。
- 媒体自检账本：请求 17，206=3，416=1，带 Cookie=0，带 Authorization=0。

| 检查 | 结果 |
| --- | --- |
| `audio-full-get` | PASS |
| `head-metadata` | PASS |
| `range-206` | PASS |
| `range-416` | PASS |
| `cors-preflight` | PASS |
| `cors-required` | PASS |
| `hls-master` | PASS |
| `hls-aes128-multilevel` | PASS |
| `redirect-fixture` | PASS |
| `media-requests-anonymous` | PASS |
| `trap-zero-hits-during-media-self-check` | PASS |
| `cors-headers-on-all-successful-media-responses` | PASS |

## 联调场景

| 场景 | 结果 | 媒体请求 | 媒体字节 | Cookie/Auth | 陷阱命中 | Node 出站计数 | 说明 |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| `audio-progressive` | PASS | 1 | 1152078 | 0 | 0 | `0`（delta `0`） | Range/206，播放/拖动后停止；浏览器媒体请求 1 |
| `video-hls-mse` | PASS | 14 | 1820385 | 0 | 0 | `0`（delta `0`） | master=1，variant=2，key=1，分片=10 |
| `switching-and-stats` | PASS | 15 | 2972463 | 0 | 0 | `0`（delta `0`） | audio→video 115ms，video→audio 63ms，最终源类型 audio（切回复用媒体缓存），旧 HLS 请求停止 |
| `csp-range-cors-probe` | PASS | 2 | 64 | 0 | 0 | `0`（delta `0`） | CSP/Range 206+416/陷阱阻断/代理拒绝；浏览器请求角色 {'media': 2, 'site': 8} |
| `redirect-rejection` | PASS | 2 | 16 | 0 | 0 | `0` / `0`（两段均 delta 0） | 音频与 HLS 入口 302 指向陷阱，播放被拒绝且陷阱零命中 |

### `audio-progressive`

| 检查 | 结果 |
| --- | --- |
| `audio-play-resolves-on-playing` | PASS |
| `audio-progresses` | PASS |
| `audio-seek` | PASS |
| `audio-seek-continues-playing` | PASS |
| `audio-stop-quiescent` | PASS |
| `media-anonymous-no-cookie-authorization` | PASS |
| `media-cors-exact-origin` | PASS |
| `progressive-range-206` | PASS |
| `site-no-hidden-proxy` | PASS |
| `counts-endpoint-not-exposed-to-browser` | PASS |
| `api-cookie-csrf-origin-host-forwarded` | PASS |
| `forbidden-trap-zero-hits` | PASS |
| `browser-media-requests-anonymous` | PASS |
| `browser-no-trap-or-external-origin` | PASS |
| `node-outbound-zero` | PASS |

### `video-hls-mse`

| 检查 | 结果 |
| --- | --- |
| `video-play-resolves-on-playing` | PASS |
| `video-progresses` | PASS |
| `video-seek` | PASS |
| `video-seek-continues-playing` | PASS |
| `video-stop-quiescent` | PASS |
| `media-anonymous-no-cookie-authorization` | PASS |
| `media-cors-exact-origin` | PASS |
| `hls-multilevel-aes128-resources` | PASS |
| `site-no-hidden-proxy` | PASS |
| `counts-endpoint-not-exposed-to-browser` | PASS |
| `api-cookie-csrf-origin-host-forwarded` | PASS |
| `forbidden-trap-zero-hits` | PASS |
| `browser-media-requests-anonymous` | PASS |
| `browser-no-trap-or-external-origin` | PASS |
| `node-outbound-zero` | PASS |

### `switching-and-stats`

| 检查 | 结果 |
| --- | --- |
| `switch-initial-audio-playing` | PASS |
| `switch-audio-to-video` | PASS |
| `switch-video-to-audio` | PASS |
| `switch-old-hls-requests-stop` | PASS |
| `switch-route-order-audio-video-audio` | PASS |
| `media-anonymous-no-cookie-authorization` | PASS |
| `media-cors-exact-origin` | PASS |
| `site-no-hidden-proxy` | PASS |
| `counts-endpoint-not-exposed-to-browser` | PASS |
| `api-cookie-csrf-origin-host-forwarded` | PASS |
| `switch-three-plan-requests` | PASS |
| `forbidden-trap-zero-hits` | PASS |
| `browser-media-requests-anonymous` | PASS |
| `browser-no-trap-or-external-origin` | PASS |
| `node-outbound-zero` | PASS |

### `csp-range-cors-probe`

| 检查 | 结果 |
| --- | --- |
| `csp-media-src-only-media` | PASS |
| `csp-connect-src-self-and-media` | PASS |
| `csp-default-src-none` | PASS |
| `browser-range-206-cors` | PASS |
| `browser-range-416-cors` | PASS |
| `browser-trap-fetch-csp-blocked` | PASS |
| `browser-counts-endpoint-404-no-leak` | PASS |
| `browser-proxy-route-410-small` | PASS |
| `media-anonymous-no-cookie-authorization` | PASS |
| `media-cors-exact-origin` | PASS |
| `browser-probe-saw-206-and-416` | PASS |
| `csp-blocks-site-self-media-request` | PASS |
| `csp-observed-blocking-trap` | PASS |
| `site-no-hidden-proxy` | PASS |
| `counts-endpoint-not-exposed-to-browser` | PASS |
| `forbidden-trap-zero-hits` | PASS |
| `browser-media-requests-anonymous` | PASS |
| `browser-no-trap-or-external-origin` | PASS |
| `node-outbound-zero` | PASS |

### `redirect-rejection`

| 检查 | 结果 |
| --- | --- |
| `audio-redirect-play-rejected` | PASS |
| `media-anonymous-no-cookie-authorization` | PASS |
| `media-cors-exact-origin` | PASS |
| `media-returned-302` | PASS |
| `audio-redirect-trap-csp-blocked` | PASS |
| `site-no-hidden-proxy` | PASS |
| `counts-endpoint-not-exposed-to-browser` | PASS |
| `api-cookie-csrf-origin-host-forwarded` | PASS |
| `forbidden-trap-zero-hits` | PASS |
| `browser-media-requests-anonymous` | PASS |
| `browser-no-external-origin` | PASS |
| `node-outbound-zero` | PASS |
| `video-redirect-play-rejected` | PASS |
| `media-anonymous-no-cookie-authorization` | PASS |
| `media-cors-exact-origin` | PASS |
| `media-returned-302` | PASS |
| `video-redirect-trap-csp-blocked` | PASS |
| `site-no-hidden-proxy` | PASS |
| `counts-endpoint-not-exposed-to-browser` | PASS |
| `api-cookie-csrf-origin-host-forwarded` | PASS |
| `forbidden-trap-zero-hits` | PASS |
| `browser-media-requests-anonymous` | PASS |
| `browser-no-external-origin` | PASS |
| `node-outbound-zero` | PASS |

## 关键交叉证据

- 切换换代：audio 先于 HLS 请求=是，切换完成后的最终源类型=`audio`。
- 浏览器 Range/ACAO：206=206，416=416，Playwright 网络层观测到的精确站点 ACAO 响应数=2（Fetch 默认不暴露 ACAO 头，因此采用网络层原始响应头）。
- 直连陷阱 CSP：客户端 fetch 被拒绝=是，CSP 违规=connect-src，requestfailed=0（Fetch 在传输前即阻断），陷阱服务命中=0，浏览器收到陷阱响应=0。
- 音频重定向 CSP：requestfailed=1，CSP 指令=`media-src`，陷阱服务命中=0，浏览器收到陷阱响应=0，播放被拒绝。
- HLS重定向 CSP：requestfailed=1，CSP 指令=`connect-src`，陷阱服务命中=0，浏览器收到陷阱响应=0，播放被拒绝。

## 统计汇总

- 检查总数：88；通过：88；失败：0；未知：0
- 正常播放与切换场景站点代理陷阱命中：0（范围探针的显式 `/p/trap` 请求单列，且返回 410）
- 正常播放与切换场景媒体 Cookie/Authorization 违规请求：0
- 禁止访问陷阱总命中：0
- Node 出站媒体计数（`GET /__pilot_counts` 直取）：`0`

## 稳定性复跑

- 固定文件前后哈希一致：`player.js` `10629e3db17e…`、`leases.sql` `68c7fda59b08…`、`server.mjs` `ef437216898e…`、`playback-v2-lab.js` `e1ce971226f4…`。
- 连续 3 次完整联调均为 **88/88 PASS**、失败 0、未知 0；每次 Node `GET /__pilot_counts` 直取均为 `attempts=0`，陷阱实际命中 0，媒体 Cookie/Authorization 违规 0。
- 此前 84 项中 83 项通过并非播放器或租约故障：根因是 `qa.py` 的 `csp-range-cors-probe` 在赋值前引用 `browser_summary` 抛出 `UnboundLocalError`，导致后续 4 项检查未执行；修正后连续 3 次通过。

## 缺口与未验证项

- 仅验证本机临时回环 HTTPS 与 Chrome 无头合成播放，不代表 Safari/iOS、Android Chrome、PWA 独立窗口或真实来源验收。
- 未执行提交、推送、合并、部署或生产入口切换；生产环境零媒体流量仍需现场监测证据。
