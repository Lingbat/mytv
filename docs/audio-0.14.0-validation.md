# MyTV 0.14.0 音频本地验收记录

日期：2026-12-25（Asia/Shanghai）
范围：本地 `dev` 工作树；未提交、未推送、未部署，未触碰 `main` 或线上 D1。

## 1. 来源抽样门槛

- 真实候选：12 个正式 30 秒样本，6 个可听、6 个失败、0 个样本内未测；详见
  `docs/audio-source-sampling.md`。
- 本地对照：连续 WAV、有效 HLS 成功；HTTP 200 但分片缺失的 HLS 在首音前失败。
- 只把 6 个正式 30 秒可听台写入服务端内置配置；浏览器与目录响应不返回上游地址或请求头。

## 2. 本地可控浏览器链路

脚本：`python3 scripts/check-radio-browser.py`（Playwright Chromium；全部请求本地拦截，不访问真实电台）

| 验收项 | 结果 |
|---|---|
| `/radio` 直接访问、目录卡片、点击选台 | 通过 |
| 统一 `AudioSession` + Hls.js 解码，跨 12/22/32 秒持续推进会 | 通过，超过 30 秒边界 |
| Media Session 元数据 | 通过，标题与当前台一致 |
| 从 `/radio` 切到 `/live`，音频继续推进且不释放租约 | 通过 |
| 主动播放直播时，先 `/api/play/stop` 释放电台租约，再申请视频租约 | 通过，事件顺序已断言 |
| 回到 `/radio` 后由用户点击恢复并重新解析 | 通过 |
| 停止后媒体暂停、音频源清空、调用释放 | 通过，固定条保留当前台 idle 状态 |
| 390px 小屏无横向溢出、迷你条默认折叠、可展开完整控制 | 通过 |
| 地址栏、history.state、localStorage 不含 `/p/`、租约或播放地址 | 通过 |
| 页面运行时错误 | 0 |

## 3. 真实来源经本机 Worker 代理链路

临时启动本机 Wrangler Pages + 本地 D1，迁移至 `0013`，使用一次性本地测试账号；
验收后已删除测试账号、会话和租约，并恢复本地数据。

| 验收项 | 结果 |
|---|---|
| `/api/radio/catalog` | 200，返回 6 个已抽样台；响应无上游 URL/headers |
| 真实 progressive 台（Radio Paradise，AAC）经 `/api/play → /p/<token>` | HTTP 200，`Transfer-Encoding: chunked`，`audio/aac`；35 秒收到 1,787,746 字节 |
| progressive 样本解码 | ffprobe 识别 AAC 44.1kHz stereo 319,960 bps；ffmpeg 连续解码 30 秒成功 |
| 复用同一租约切到真实 HLS 台（怀集音乐之声） | 200，`kind=hls`，leaseId 保持不变 |
| 真实 HLS 经 `/p` 清单重写 → `/p/media/*` 子令牌 → 分片 | ffmpeg 识别 AAC 44.1kHz stereo，连续解码 30 秒，`exit=0` |
| `/api/play/stop` 后旧令牌访问 | 403 `lease_invalid`；租约已释放 |
| 来源停用后的旧令牌复核 | 单测覆盖，`assertRadioPlaybackActive` 返回 403 |

说明：ffmpeg 9 的 HLS demuxer 默认按路径扩展名拒绝同源代理的 `/p/media/<id>` 路径；本次只在测试命令中加
`-allowed_segment_extensions ALL -extension_picky 0`，未放宽应用代理的安全或扩展名校验。

## 4. 自动化与构建

- `npm run typecheck`：通过。
- `npm test -- --maxWorkers=3`：当时 126 个测试文件、1,697 项全部通过（含 0.14.1 管理后台用例）；
  新增覆盖音频会话、固定条、电台目录/版本/脱敏、统一租约、HLS/渐进流、冲突释放、
  路由接线、来源管理与 PWA 预缓存。
- `npm run build:pages`：通过；`dist/pages/_worker.js` 与 HPP runtime 成功生成。
- `node --check public/assets/audio-session.js`、`node --check scripts/check-radio-source-samples.mjs`：通过。

## 5. 状态与未验证边界

| 状态 | 结果 |
|---|---|
| 本地完成 | 0.14.0 电台最小闭环与统一音频架构完成 |
| 已提交 | 否 |
| 已推送 | 否 |
| 已部署 B | 否 |
| A 线上实播 | 未做，本阶段未授权发布 |

未验证：iOS/Android 真机、PWA 独立模式锁屏与蓝牙键、65–75 分钟长播、后台节流续租、
真实 Radio Browser 搜索/镜像切换、管理后台导入刷新（0.14.1+）。这些不得写成已通过。
