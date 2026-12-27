# 0.15.9 媒体接口和预加载实验

## B 站行为

直播、MacCMS、电台、音乐复用 Worker 内部 PlaybackPlan 及租约签发路径。保留公开字段、私密播放授权和现有 TTL。来源能力描述代表宿主支持的操作。L2 只说明当前文档被解析，不验证其子站、播放器或真实可用性。裸接口地址无等级。

视频播放设置按浏览器保存。点播在末尾 30 秒内、有至少 10 秒前向缓冲且页面可见时，才考虑预取一集。省流关闭下一集预取，均衡默认要求稳定 8 秒，流畅优先在健康网络要求 5 秒。上限为 2 片、6 MiB、8 秒，蜂窝或 3G 降到 1 片、2 MiB、4 秒。2G 和系统省流停止预取。直播不切换到其他台预热。预算限制客户端读取量，网络在途流量可能更高。迟到的授权响应保留用于释放意外的新租约。

## 本地复现

安装仓库依赖。浏览器实验使用 Python Playwright 和 Chromium，可设置 CHROMIUM_PATH。视频合成需要支持 libx264 的 FFmpeg。实验仅使用合成内容，不需要部署凭据。

```sh
node scripts/media-lab/quickjs.mjs
java -Xmx64m scripts/media-lab/SpiderProbe.java
python scripts/media-lab/player-settings.py
python scripts/media-lab/engines.py
python scripts/check-video-preload.py --trials 3
python scripts/check-audio-preload.py
```

- QuickJS 在独立上下文运行自制规则，验证超时、内存限制和回收。Java 21 检查五类合成归档的条目名、两线程 100 次模拟调用。未加载外部 JAR、DEX 或真实 DRPY 规则，不据此认定宿主兼容。
- 原生 MP4 及可选 MPEGTS_JS 指向的本地 mpegts.js 1.8.0 均通过合成首帧检查。未向产品打包新引擎。
- HLS 单码率样片每组 3 次，中位数以点击到首帧计。预热完成后点击，常规组 467 → 61 ms，模拟 3G 组 2197 → 56 ms。预热本身分别使用 619、2176 ms。在首帧后两秒内统计已完成响应体，命中时净额外字节为零，跳过完整预取的样例损耗 845964 字节。不能外推到任意真实线路。
- 音乐、电台各 5 次，固定请求延迟 120 ms，均使用有限 WAV，先取 4096 字节后拼接尾段播放。音乐中位数 136.6 → 132.7 ms，电台 135.4 → 135.0 ms，未计约 125 ms 准备时间。使用时多一次请求，跳过浪费 4096 字节。另验忽略 Range 的 200 流会被取消。实验保留在 scripts 下，不启动真实音频预取。待验证持续电台、首段直接解码、锁屏和跨设备长播。
