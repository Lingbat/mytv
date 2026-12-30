# MyTV 0.17.1 四频道本地隔离试点

## 结论与边界

本试点只在本机临时回环 HTTPS、临时 Miniflare D1 和合成媒体上运行，不接入生产入口、默认播放器、真实来源、真实账号或外部服务。新增频道的独立开关默认全部关闭。`demo.py` 仅在本次本地运行中显式启用频道并向 Node 子进程传递 `MYTV_PILOT_CHANNELS` 与 `MYTV_PILOT_MAX_CONCURRENT=2`。

原 `audio`、`video` 条目继续保留，不依赖任何新频道开关。新条目固定使用 `providerId=pilot`、`providerRevision=r1`、`scope=general`。

## 频道与固定条目

| 开关 | 新 `itemId` | 引擎与格式 | 固定路径 | 本地合成资源 |
| --- | --- | --- | --- | --- |
| 旧入口 | `audio` | `html-media` / `progressive` | `/tone.wav` | 12 秒单声道 48 kHz PCM WAV，支持 HEAD、Range 206/416 与匿名 CORS |
| 旧入口 | `video` | `mse` / `hls` | `/master.m3u8` | 20 秒两级码率 HLS，AES-128 加密，含 master、variant、key 与 TS 分片 |
| `live` | `live-1`、`live-2` | `mse` / `hls` | `/live-1.m3u8`、`/live-2.m3u8` | 两级码率加密 HLS，变体为 `/hls/{low,high}/{itemId}.m3u8`，4 段滑动窗口 |
| `vod` | `vod-1`、`vod-2` | `mse` / `hls` | `/vod-1.m3u8`、`/vod-2.m3u8` | 复用完整的 20 秒两级码率 AES-128 HLS |
| `music` | `music-1`、`music-2` | `html-media` / `progressive` | `/music-1.wav`、`/music-2.wav` | 复用 12 秒合成 PCM WAV |
| `radio` | `radio-1`、`radio-2` | `html-media` / `progressive` | `/radio-1.wav`、`/radio-2.wav` | 复用 12 秒合成 PCM WAV |

面板始终保留“播放 原视频”和“播放 原音频”两个播放控制。只有 `enabledChannels` 中显式出现的频道才增加对应的 `-1`、`-2` 播放控制。`live` 启用时还会出现“副屏 直播 1”“副屏 直播 2”和“关闭副屏”。

| 操作 | 当前中文文案 | 稳定 data 属性 |
| --- | --- | --- |
| 播放条目 | `播放 原视频`、`播放 原音频`、`播放 直播 1` 等 | `data-pilot-play="<itemId>"` |
| 停止与定位 | `停止`、`定位` | `data-pilot-stop`、`data-pilot-seek` |
| 音频队列 | `下一项`、`暂停`、`继续` | `data-pilot-next`、`data-pilot-pause`、`data-pilot-resume` |
| 点播预览与预取 | `查看下一项`、`预取下一项` | `data-pilot-preview`、`data-pilot-prefetch` |
| 直播副屏 | `副屏 直播 1`、`副屏 直播 2`、`关闭副屏` | `data-pilot-split`、`data-pilot-close-split` |

按钮可见文案可以继续调整，自动化和排障统一使用 `data-pilot-*` 属性识别控制。手册与冒烟脚本不写死按钮文本，中文文案变化不影响验收。

## 独立开关

组件入口 `mountChannelPilot` 在未传 `enabledChannels` 或传入空数组时关闭全部四个新频道。Node 控制面在 `MYTV_PILOT_CHANNELS` 为空时同样返回频道未启用。显式启用列表固定为 `live,vod,music,radio` 的子集，传输前按该顺序规范化和去重。

`demo.py` 默认在本地进程中显式启用全部四个频道，这只是演示入口的默认值，不改变组件和控制面的默认关闭行为。`--channels` 可独立选择一个或多个频道，支持逗号或空格分隔。示例：

```sh
python3 scripts/direct-pilot/demo.py
python3 scripts/direct-pilot/demo.py --channels live vod
python3 scripts/direct-pilot/demo.py --channels live,music --smoke
```

启动浏览器前，子进程环境固定写入 `MYTV_PILOT_CHANNELS=<本次选择>` 与 `MYTV_PILOT_MAX_CONCURRENT=2`。`demo.py` 会复用 `qa.py` 的 `PilotCluster` 临时 HTTPS 三 origin 环境、`NodeBackend`、Cookie 路径隔离、CSP 观察器、网络跟踪器和 `media.py` 合成资源。没有真实来源配置、真实 Cookie 或真实服务绑定。

## 一键交互与 `--smoke`

交互模式启动 Playwright 有头浏览器并打开临时 HTTPS 夹具页，页面通过下面的动态导入挂载四频道面板：

```js
const { mountChannelPilot } = await import('/scripts/direct-pilot/channels.js');
window.__channelPilot = mountChannelPilot({
  element: document.querySelector('video'),
  csrf: window.__PILOT__.csrf,
  mediaOrigin: window.__PILOT__.mediaOrigin,
  Hls,
  enabledChannels,
});
```

用户按上表中的中文按钮文案完成播放、停止、定位、下一项、暂停、继续、点播预览、预取和直播副屏切换，排障时可按 `data-pilot-*` 属性定位对应按钮。关闭浏览器窗口或按 Ctrl+C 后，`demo.py` 调用控制器停止当前播放和副屏，移除面板，关闭浏览器上下文，停止 Node 子进程，停止本机回环服务器并删除临时证书与合成媒体。标准输出与错误只报告频道、按钮和脱敏错误，不打印 Cookie、CSRF、临时密钥或签名地址。

`--smoke` 使用无头浏览器执行冷启动验收，不触发任何播放动作。验收全程读取 `data-pilot-*` 属性，不检查按钮显示文字，因此中文文案调整不会破坏冒烟。验收内容包括面板挂载一次、`enabledChannels` 与参数一致、`data-pilot-play` 与 `data-pilot-split` 集合准确、核心操作 data 控制齐全、媒体元素暂停且无源、播放计数为零、计划续租停止 API 请求为零、媒体请求为零、外部 origin 与陷阱 origin 请求为零、无页面错误、无 CSP 违例。验收完成后执行同一套停止与清理路径。

运行依赖与既有 `qa.py` 一致，需要 Node.js、完整 `node_modules`、Python Playwright、Chrome/Chromium、FFmpeg 与 OpenSSL。缺少依赖时脚本直接退出并列出缺失文件，不会联网安装或打开真实服务。

## 合成资源说明

- 所有媒体由 `media.py` 在本次临时目录合成。证书和 AES-128 密钥每次运行随机生成，退出即删除。
- WAV 是 12 秒、单声道、48 kHz、16-bit PCM 合成正弦音频，用于验证 HTML 媒体渐进读取、HEAD、Range 206/416 与匿名 CORS。
- HLS 是 20 秒、640x360 与 320x180 两级码率、AES-128 加密的 H.264/AAC 合成视频。`live` 变体将有限分片映射为持续前进序列号的 4 段滑动窗口，用于验证滑动清单，并非无限真实直播。
- `vod-1` 与 `vod-2` 共享同一完整 HLS 主清单。`music` 与 `radio` 共享同一有限 WAV。条目名称、目录和栏目均为本地合成元数据。
- 媒体请求保持匿名并携带 `Origin`，只允许站点精确 origin 的 CORS。Cookie 限定 `Path=/api/`，不会进入媒体 origin，Node 出站网络保持阻断。

## 已知限制

- 试点只验证本机 Chrome/Chromium、脚本 HLS.js MSE、HTML 媒体、临时自签 HTTPS 和合成数据，不等于 Safari/iOS、Android Chrome、PWA 独立窗口或真实来源播放验收。
- `radio-1`、`radio-2` 是有限 WAV 文件，只验证渐进媒体、Range 与 CORS，不验证无限电台流、长时间重连或后台恢复。
- `live-1`、`live-2` 是有限分片循环的合成滑动清单，不验证真实低延迟直播、长时间漂移或上游更新。
- `music` 与 `radio` 的主标签沿用 `html-media` / `progressive`，不包含真实音乐解析、DRM、鉴权、字幕、音轨切换、预载取消或断网续签。
- `--smoke` 只验收挂载、开关、隔离和无自动播放，不验收实际媒体解码、拖动、切换、副屏或续租。播放能力由交互操作或既有 `qa.py` 场景单独验证。
- 所有开关默认关闭，本试点不改变生产路由、Service Worker、缓存策略或正式发布入口。

## 预取仅清单

预取不纳入本次 demo 放行结论，后续只按清单逐项验收。`--smoke` 不点击 `data-pilot-prefetch`，并验证初始挂载后的 API 请求和媒体请求均为零。并行实现若提供该实验按钮，只允许针对已启用 `vod` 的 `vod-1` 到 `vod-2` 做一次有界主清单探测，不承诺提速，不保留地址、清单或租约。

- [ ] 仅对已启用的 `vod` 下一项做隔离 origin 清单预检，验证零云端媒体请求。
- [ ] 验证切台、停止、断网、退后台和关闭窗口时取消全部预取并释放计划。
- [ ] 验证预取不改变单账号并发上限，不重复申请或续租当前租约。
- [ ] 验证 `live`、`radio` 与未启用频道永远不触发预取。
- [ ] 检查预取内容不写入 Service Worker、持久化存储、页面路由或诊断日志。
- [ ] 补充键盘焦点恢复、窄屏布局和失败提示的独立验收。
