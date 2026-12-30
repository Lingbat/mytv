# MyTV 0.17.1 四频道直连试点联调结果

- 结论：**通过**（`pass`）
- 生成时间（UTC）：`2026-12-29T13:42:48Z`
- 代码状态：分支 `dev`，HEAD `5785918`；未提交、未推送、未部署
- 浏览器：Chrome 158.0.8127.108，无头模式；仅本机回环临时 HTTPS
- Node 环境：`MYTV_PILOT_CHANNELS=live,vod,music,radio`，`MYTV_PILOT_MAX_CONCURRENT=2`
- 范围：仅合成媒体与本地隔离进程；未改生产入口、默认行为、真实来源或敏感数据

## 媒体夹具自检

- 结果：通过；检查数：17，失败：0

## 联调检查

| 场景 | 检查 | 结果 |
| --- | --- | --- |
| `channels-mount` | `channels-mount-and-api` | PASS |
| `channels-mount` | `channels-explicit-enabled-list` | PASS |
| `live-progress-rapid-switch-split` | `live-1-play-resolves` | PASS |
| `live-progress-rapid-switch-split` | `live-1-real-progress` | PASS |
| `live-progress-rapid-switch-split` | `live-hls-direct-routes` | PASS |
| `live-progress-rapid-switch-split` | `rapid-switch-final-item` | PASS |
| `live-progress-rapid-switch-split` | `rapid-switch-real-progress` | PASS |
| `live-progress-rapid-switch-split` | `split-open-live-2` | PASS |
| `live-progress-rapid-switch-split` | `split-both-real-progress` | PASS |
| `live-progress-rapid-switch-split` | `split-second-lease-and-live-2` | PASS |
| `live-progress-rapid-switch-split` | `split-close-stops-extra` | PASS |
| `live-progress-rapid-switch-split` | `split-close-main-continues` | PASS |
| `live-progress-rapid-switch-split` | `stop-quiescent` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-1-play-resolves` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-1-real-progress` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-hls-direct-routes` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-prefetchNext-master-manifest` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-prefetchNext-no-preempt` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-prefetchNext-playback-continues` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-seek-position` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-seek-continues` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `cross-audio-music-played` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-progress-not-polluted-by-music` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `cross-audio-radio-played` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-progress-not-polluted-by-radio` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-stop-quiescent` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-resume-after-stop` | PASS |
| `vod-prefetch-seek-and-cross-audio` | `vod-resume-continues` | PASS |
| `disabled-rejection-and-legacy` | `subset-enabled-list` | PASS |
| `disabled-rejection-and-legacy` | `disabled-channels-rejected-client` | PASS |
| `disabled-rejection-and-legacy` | `subset-vod-allowed` | PASS |
| `disabled-rejection-and-legacy` | `disabled-channel-no-fallback` | PASS |
| `disabled-rejection-and-legacy` | `default-enabled-list-empty` | PASS |
| `disabled-rejection-and-legacy` | `default-off-rejects-all-four-channels` | PASS |
| `disabled-rejection-and-legacy` | `default-off-no-network-on-reject` | PASS |
| `disabled-rejection-and-legacy` | `audio-play-resolves` | PASS |
| `disabled-rejection-and-legacy` | `audio-real-progress` | PASS |
| `disabled-rejection-and-legacy` | `video-play-resolves` | PASS |
| `disabled-rejection-and-legacy` | `video-real-progress` | PASS |
| `disabled-rejection-and-legacy` | `legacy-media-routes` | PASS |
| `music-pause-resume-radio-switch` | `audio-cold-context-mount` | PASS |
| `music-pause-resume-radio-switch` | `music-1-play-resolves` | PASS |
| `music-pause-resume-radio-switch` | `music-1-real-progress` | PASS |
| `music-pause-resume-radio-switch` | `music-pause` | PASS |
| `music-pause-resume-radio-switch` | `music-resume` | PASS |
| `music-pause-resume-radio-switch` | `music-progressive-route` | PASS |
| `music-pause-resume-radio-switch` | `radio-1-play-resolves` | PASS |
| `music-pause-resume-radio-switch` | `radio-1-real-progress` | PASS |
| `music-pause-resume-radio-switch` | `radio-2-play-resolves` | PASS |
| `music-pause-resume-radio-switch` | `radio-2-real-progress` | PASS |
| `music-pause-resume-radio-switch` | `radio-1-and-radio-2-routes` | PASS |
| `music-pause-resume-radio-switch` | `audio-stop-quiescent` | PASS |
| `audio-cold-context-isolation` | `browser-media-requests-anonymous` | PASS |
| `audio-cold-context-isolation` | `browser-no-trap-or-external-origin` | PASS |
| `audio-cold-context-isolation` | `audio-cold-context-exact-routes` | PASS |
| `global-isolation-and-egress` | `media-anonymous-no-cookie-authorization` | PASS |
| `global-isolation-and-egress` | `media-cors-exact-origin` | PASS |
| `global-isolation-and-egress` | `site-no-hidden-proxy` | PASS |
| `global-isolation-and-egress` | `counts-endpoint-not-exposed-to-browser` | PASS |
| `global-isolation-and-egress` | `api-cookie-csrf-origin-host-forwarded` | PASS |
| `global-isolation-and-egress` | `forbidden-trap-zero-hits` | PASS |
| `global-isolation-and-egress` | `browser-media-requests-anonymous` | PASS |
| `global-isolation-and-egress` | `browser-no-trap-or-external-origin` | PASS |
| `global-isolation-and-egress` | `node-outbound-zero` | PASS |
| `global-isolation-and-egress` | `node-outbound-known-zero` | PASS |
| `global-isolation-and-egress` | `channel-routes-all-observed` | PASS |
| `global-isolation-and-egress` | `control-api-plan-and-stop-seen` | PASS |

## 关键证据

- 直播：`live-1` 真实进度 +0.26s；快速切台 `live-2 -> vod-1 -> live-1` 最终 `live-1` 继续 +0.18s；HLS 路由 {'media_key': 1, 'media_live': 1, 'media_live_variant': 2, 'media_segment': 4}
- 分屏：`openSplit(extra,'live-2')` 双画面 +0.31s/+0.27s，第二租约 plans=1；`closeSplit()` 后副屏停止、主屏继续 +0.16s；`stop()` 后新请求 0
- 点播预取：`await controller.prefetchNext()` 返回 ok=True、bytes=313，与账本 `/vod-2.m3u8` 响应字节匹配=True；当前 `vod-1` 未抢占并继续 +0.16s
- 点播：seek 4s 后继续 +0.21s；跨音乐/广播切回续播 4.57s / 5.57s（基线 4.22s / 5.22s）；stop 后重播续播 6.58s（基线 6.23s）
- 禁用与兼容：默认空列表 4 频道均 `channel_disabled`；子集 `['vod']` 拒绝 live/music/radio 且允许 vod；原 `audio` +0.28s / `video` +0.27s 保持可用
- 音乐/电台：`music-1` +0.20s，暂停位移 0.00s，resume +0.27s；`radio-1 -> radio-2` 分别 +0.22s/+0.23s，停止后新请求 0

## 统计与隔离汇总

- 检查总数：67；通过：67；失败：0；未知：0
- 匿名媒体：媒体账本请求 107，Cookie=0，Authorization=0；CORS 违规=0
- 零代理/陷阱：站点代理陷阱命中=0；禁止陷阱命中=0；浏览器外部 Origin 请求=0
- Node 控制面出站计数：{'status': 'known', 'before': 0, 'after': 0, 'delta': 0}

## 缺口与未验证项

- 仅验证本机临时回环 HTTPS 与真实 Chrome 无头合成播放，不代表 Safari/iOS、Android Chrome、PWA 独立窗口或真实来源验收。
- radio-1/radio-2 复用有限 12 秒合成 WAV，仅验证 progressive HTML-media、Range/CORS 与切台，不代表无限广播流。
- 未执行提交、推送、合并、部署或生产入口切换；生产环境零媒体流量仍需现场监测证据。
