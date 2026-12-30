# MyTV strict-direct 三 Origin 合成 QA（0.17.0 D）

这是 0.17.0 工作包 D 的独立、可一键重跑的合成 QA。它只依赖本目录脚本和本机浏览器/Playwright，不接入 MyTV 的 Worker、Resolver、Service Worker 或真实播放页面，不修改默认行为，也不访问真实来源、密钥、账号、D1 或外部网络。

## 一键运行

```sh
python3 scripts/strict-direct-lab/run.py
```

成功时退出码为 `0`，失败时为 `1`；标准输出是一份完整 JSON 证据。需要留存时可重定向：

```sh
python3 scripts/strict-direct-lab/run.py > /tmp/strict-direct-lab.json
```

依赖：

- Python 3.10+；
- Python Playwright（仓库现有浏览器脚本同样使用它）；
- Chrome/Chromium。脚本优先使用系统 Chrome，其次 Chromium/Edge，最后尝试 Playwright 自带浏览器；也可用环境变量显式指定：

```sh
STRICT_DIRECT_LAB_BROWSER="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  python3 scripts/strict-direct-lab/run.py
```

若在当前 Codex 沙箱中运行，浏览器进程可能需要本地执行权限；这不会改变脚本只绑定 `127.0.0.1` 的性质。

## 三个 Origin 与计数

脚本在同一回环地址的不同临时端口上启动三个独立 HTTP Origin，并分别维护请求账本：

| Origin | 职责 | 受控端点 |
| --- | --- | --- |
| 站点 Origin | 承载合成测试页和媒体陷阱 | `GET /`、陷阱 `GET /p/trap` |
| 控制 API Origin | 模拟 `POST /api/v2/playback/plans` | `OPTIONS`、`POST /api/v2/playback/plans` |
| 媒体源 Origin | 提供合成 WAV、CORS、Range、HEAD 与重定向 | `/media/direct.wav`、`/media/no-cors.wav`、`/media/redirect-to-site.wav` |

三个端口不同，因此是三个不同的 Web Origin。每次场景开始前重置账本；每个 Origin 分别记录方法、路径（不记录查询串和敏感头）、状态码、响应字节数、是否带 Range，以及仅供故障归因的合成调用标记。`OPTIONS` 预检也计数；`HEAD` 计入请求数但响应字节数为 `0`，避免用“零字节”掩盖探测。

审计口径：

- 云端媒体请求数 = 控制 API Origin 上收到的媒体类请求 + 控制 API 进程主动发起的出站媒体请求；通过场景时应为 `0`。
- 云端媒体字节数 = 上述两类请求的响应/读取字节数之和；通过场景时应为 `0`。
- 站点中继单独计数；任何 `/p/` 命中都记为 `SITE_HIDDEN_RELAY`，不能混入或抵消媒体源计数。
- 媒体源计数包含浏览器直连流量，用于证明直连确实发生；控制侧归因请求单列，任何控制侧归因都触发违规。
- 浏览器侧同时记录 Playwright 事件中的 Origin、路径、方法、资源类型和响应状态，用来核对真实浏览器直连与媒体解码。

## 覆盖的 8 个场景

| 场景 ID | 预期 | 验证内容 |
| --- | --- | --- |
| `direct-playback` | 通过 | 控制面签发 `strict-direct` / `web-direct`；真实浏览器跨 Origin 发起 Range GET（206、256 字节、`RIFF`），并通过 `HTMLAudioElement` 解码、进入 `playing`；控制面媒体请求/字节/出站均为 0，站点中继为 0。 |
| `reject-credentials` | 通过 | 需要上游凭据/Referer 的合成候选返回 `unsupported` + `provider_credentials_required`，响应无 `target`/`lease`；媒体源零请求、站点零中继、控制面零媒体字节。 |
| `reject-head-capability` | 通过 | 解析器需要 HEAD 的合成能力在严格适配器门禁处直接拒绝，返回 `strict_direct_unavailable`；实际没有发出任何 HEAD/GET，媒体源请求为 0。 |
| `cors-failure-no-fallback` | 通过 | 媒体源缺少允许站点 Origin 的 CORS 头时，浏览器直连失败；站点 `/p/trap` 仍为 0，证明失败不会自动回退到旧代理/站点中转。 |
| `unapproved-redirect-blocked` | 通过 | 媒体源返回 302 指向未批准的站点 `/p/trap`；客户端以 `redirect: manual` 观察并阻断，站点陷阱未被跟随（0 次）。 |
| `fault-control-hidden-relay` | 发现故障 | 故意让控制 API 在签发前 GET 完整媒体并返回正常直连计划；播放仍能成功，但控制出站账本和媒体源控制归因共同触发 `CONTROL_MEDIA_EGRESS`，证明隐藏中转能被发现。 |
| `fault-site-hidden-relay` | 发现故障 | 故意模拟回归客户端在直连失败后回退到站点 `/p/trap`；站点收到 1 次中继和大于 0 字节，触发 `SITE_HIDDEN_RELAY`。 |
| `fault-control-head-zero-bytes` | 发现故障 | 故意让控制 API 发 HEAD；媒体源恰有 1 次 HEAD、响应字节为 0。审计仍报告 `CONTROL_HEAD_PROBE` 和 `CONTROL_MEDIA_EGRESS`，验证计数不是按字节阈值判断。 |

最后三个 `fault-*` 场景是**负向探测器的自测**：危险行为由脚本故意注入，场景“通过”表示 QA 成功发现违规，不表示危险行为被允许。正常实现的检查应同时满足 8 个场景的预期；JSON 中保留了每个场景的 `checks`、`metrics`、`violations` 和 `browser_evidence`。

## 真实浏览器与模拟范围

真实部分：

- 使用 Playwright 启动本机真实 Chrome/Chromium（默认无头模式），不是 `curl` 或纯脚本 `fetch` 替代；
- 浏览器真实执行跨 Origin CORS/预检、Range GET、302 处理、HTML 音频元素解码和播放；
- 每个 HTTP Origin 是独立监听套接字和独立账本，请求由真实浏览器和受控合成客户端发出。

明确模拟的部分：

- 合成媒体是运行时内存生成的 0.8 秒 PCM WAV；不使用真实媒体、HLS 清单、分片、密钥、字幕或 DRM。
- 控制 API 是脚本内的合成夹具，只验证 `PlaybackPlanV2` 的关键判别与计数，不实现真实 MyTV 鉴权、CSRF、租约存储、并发、撤销和目录逻辑；请求中的 `lab-synthetic-csrf` 只是显式合成标记。
- 为离线可重跑，三 Origin 使用回环 HTTP，不代表生产应允许 HTTP；本 lab 不验证 HTTPS 证书、混合内容或真实上游 CORS 细节。
- 隐藏中转/HEAD 检测依赖 lab 自有的控制出站账本和合成归因标记。它证明测试布局和计数规则可以发现注入故障；真实上线仍需用 Worker/Resolver/ECS 真实出站日志、网络观测和禁止代理边界验证。
- 故障 `fault-site-hidden-relay` 通过测试页选项注入，不是对 MyTV 前端源码的修改。

## 未验证项

本目录的通过结果不能替代以下验收：

- 真实 MyTV 0.17.0 实现、Worker/Bridge/Resolver/HGhub 的网络侧禁止媒体出站；
- HTTPS、HLS 多级资源、实际编解码、加密密钥、字幕和重定向链；
- Service Worker 缓存、PWA、后台恢复、断网切网、旧客户端与旧代理 URL；
- 真实账号/Cookie/CSRF、私密空间、租约续期与撤销、D1 和部署配置；
- iOS Safari、Android Chrome、真实原生播放器和真实来源样本。

这些缺口会在脚本 JSON 的 `notVerified` 字段中同步列出。
