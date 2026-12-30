# MyTV 0.17.2 D2 直连试点长播与租约耐受验证

- 结论：**通过（有缺口）**（`pass_with_gaps`）
- 生成时间（UTC）：`2026-12-30T04:29:02Z`
- 代码状态：分支 `dev`，HEAD `5785918`；未提交、未推送、未部署
- 浏览器：Chrome 158.0.8127.108（source: `system-chrome`，真实无头运行）；证书模式 `loopback_spki_pin`，主机解析 `loopback_only`
- Node 环境：`MYTV_PILOT_CHANNELS=live,vod,music,radio`，`MYTV_PILOT_MAX_CONCURRENT=2`（与 `channel_qa.py` 相同）
- 范围：仅本机回环临时 HTTPS、合成 HLS/WAV、实际启动的真实无头浏览器和隔离 Node 控制面；未改生产入口、默认行为、真实账号或真实来源
- 总耗时：约 135.8s

## 固定隔离与计时边界

- 三个临时回环 HTTPS Origin 分别承载站点/API、合成媒体与禁止访问陷阱；所有媒体请求仅由隔离的真实无头浏览器发出。
- 浏览器进程使用 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`、`--no-proxy-server` 与临时证书 SPKI 精确固定；未使用全量忽略证书选项。
- 浏览器上下文额外安装 URL 守卫，只允许站点 Origin 与媒体 Origin；任何外部 HTTP(S) 请求会在发出前中止并计入隔离检查。
- 续租计时不注入假时钟：脚本实际等待控制面返回的 `lease.renewAfter`，再核对续租请求时间与播放进度。
- 断网以浏览器上下文 `offline` 模拟，明确区分“恢复联网后是否自动重播”和“用户显式手动重播”；本测试不声称模拟操作系统飞行模式或真实网络切换。

## 检查结果

| 场景 | 检查 | 结果 |
| --- | --- | --- |
| `mount` | `channel-pilot-mounted` | PASS |
| `long-play-real-renewal` | `live-1-play-resolves` | PASS |
| `long-play-real-renewal` | `live-1-initial-progress` | PASS |
| `long-play-real-renewal` | `initial-plan-lease` | PASS |
| `long-play-real-renewal` | `renewal-observed-after-real-60s` | PASS |
| `long-play-real-renewal` | `renewal-request-same-lease-generation` | PASS |
| `long-play-real-renewal` | `renewal-timing-matches-lease-clock` | PASS |
| `long-play-real-renewal` | `long-play-continuous-across-renewal` | PASS |
| `long-play-real-renewal` | `renewal-does-not-reload-media` | PASS |
| `long-play-real-renewal` | `renewal-direct-live-routes` | PASS |
| `channel-switch-generation` | `vod-1-switch-resolves` | PASS |
| `channel-switch-generation` | `vod-1-real-progress-after-switch` | PASS |
| `channel-switch-generation` | `vod-switch-replaces-same-lease-generation` | PASS |
| `channel-switch-generation` | `switch-does-not-stop-old-generation-first` | PASS |
| `channel-switch-generation` | `stale-generation-renew-rejected` | PASS |
| `channel-switch-generation` | `live-2-switch-resolves` | PASS |
| `channel-switch-generation` | `live-2-real-progress-before-offline` | PASS |
| `channel-switch-generation` | `live-2-replaces-vod-generation` | PASS |
| `offline-fail-closed-manual-recovery` | `browser-context-is-offline` | PASS |
| `offline-fail-closed-manual-recovery` | `offline-renew-attempt-fails-at-lease-timer` | PASS |
| `offline-fail-closed-manual-recovery` | `offline-player-pauses-and-quiesces` | PASS |
| `offline-fail-closed-manual-recovery` | `browser-context-back-online` | PASS |
| `offline-fail-closed-manual-recovery` | `online-restore-no-automatic-replay` | PASS |
| `offline-fail-closed-manual-recovery` | `manual-replay-after-offline-succeeds` | PASS |
| `offline-fail-closed-manual-recovery` | `manual-replay-real-progress` | PASS |
| `offline-fail-closed-manual-recovery` | `manual-replay-issues-fresh-plan` | PASS |
| `stop-lease-verification` | `stop-resolves-and-idles-playback` | PASS |
| `stop-lease-verification` | `stop-control-request-succeeds` | PASS |
| `stop-lease-verification` | `stop-quiescent-media` | PASS |
| `stop-lease-verification` | `stop-stops-renew-timers` | PASS |
| `stop-lease-verification` | `post-stop-renew-rejected` | PASS |
| `stop-lease-verification` | `duplicate-stop-idempotent` | PASS |
| `isolation-and-zero-egress` | `media-anonymous-no-cookie-authorization` | PASS |
| `isolation-and-zero-egress` | `media-cors-exact-origin` | PASS |
| `isolation-and-zero-egress` | `forbidden-trap-zero-hits` | PASS |
| `isolation-and-zero-egress` | `browser-media-requests-anonymous` | PASS |
| `isolation-and-zero-egress` | `browser-no-trap-or-external-origin` | PASS |
| `isolation-and-zero-egress` | `node-outbound-zero` | PASS |
| `isolation-and-zero-egress` | `site-no-hidden-proxy` | PASS |
| `isolation-and-zero-egress` | `counts-endpoint-not-exposed` | PASS |
| `isolation-and-zero-egress` | `api-auth-binding-preserved` | PASS |
| `isolation-and-zero-egress` | `node-outbound-initial-and-final-known-zero` | PASS |
| `isolation-and-zero-egress` | `browser-network-guard-blocked-zero-external-attempts` | PASS |
| `isolation-and-zero-egress` | `media-routes-anonymous-and-direct` | PASS |
| `isolation-and-zero-egress` | `browser-no-external-network-or-cert-failure` | PASS |

## 关键证据

- 长播续租：`live-1` 真实播放跨过 60 秒续租点；续租请求距首次播放 60029 ms，相对 `renewAfter` 偏差 5 ms，连续采样 61/61 健康，进度跨度 60.73s，续租后无媒体重载
- 切台换代：`live-1`（代次 1，续租后仍为 1）→ `vod-1`（同 ID 代次 2）→ `live-2`（同 ID 代次 3），切台进度分别 +0.33s / +0.21s，旧代次未被先行 stop
- 断网与恢复：浏览器离线 60.3s 后到达真实续租点，续租失败并使播放暂停；恢复联网 3s 内自动控制请求/媒体请求均为 0（无自动恢复）；显式手动重播 `live-1` 成功并继续 +0.24s
- 停租：显式 `stop()` 返回成功并暂停/失活，随后 1.2s 新媒体请求 0；停止后无新增 plan/renew，续租探测 403 `lease_invalid`，重复 stop 幂等成功
- 隔离与零出站：媒体请求 100 次且 Cookie/Authorization 均为 0；代理陷阱 0、禁止陷阱 0、浏览器外部请求 0；Node 控制面出站 attempts=0；证书采用临时回环 SPKI 精确固定，未忽略外部证书

## 统计与隔离汇总

- 检查总数：45；通过：45；失败：0；未知：0
- 实际续租验证：首次播放到续租请求 60029 ms；网页连续采样 61 次；离线到续租失败观测 60274 ms
- Node 控制面出站：初始 0，最终 0；只有初末均已知且 attempts 均为 0 才通过
- 媒体/陷阱/控制面统计见脚本标准输出 JSON；报告中不保存临时端口、会话 Cookie、CSRF 或合成租约原始 ID。

## 历史异常与原因

- `首次启动`：本机回环监听报 PermissionError: [Errno 1] Operation not permitted；原因：执行沙箱阻止绑定 127.0.0.1 临时端口，尚未进入应用验证；处理：按环境规则升级运行；脚本仍只使用回环隔离服务与合成媒体
- `第二轮脚本检查`：NameError: name 'Boolean' is not defined；原因：Python 辅助函数误写了 JavaScript 风格 Boolean()；处理：改为 Python bool()；未记为产品失败
- `第三轮完整流程`：43/45 通过；stop 后 currentSrc 断言失败；Node 出站统计检查失败；原因：stop 后浏览器会保留上一 currentSrc（但播放已暂停/失活且无流量）；脚本误读了 counts_delta 中不存在的 attempts 字段；处理：停租断言改为暂停/失活/静默，currentSrc 残留保留为诊断缺口；Node 计数校验改为核对初末快照与 after/delta，并要求初末均已知且 attempts 为 0
- `离线续租失败观测`：续租失败后播放暂停且无新媒体请求，但页面快照仍保留上一 currentSrc 且 errorCode 为空；原因：已结算的播放 Promise 不会把后续定时续租失败重新暴露给当前页面快照；处理：不将 currentSrc 残留误判为持续播放；记为失败诊断状态缺口，手动重播单独验证
- `第四轮完整流程`：44/45 通过；停租检查读取顶层 active 失败，其余停租/续租拒绝/幂等与隔离检查均通过；原因：channel_qa._snap() 不导出顶层 active 字段；数秒定向复现确认 stop 后实际为 status=idle、paused=true、readyState=0、无新媒体请求；处理：停租断言改为校验实际导出的 status=idle、paused=true、readyState=0 与静默网络；用同一实跑报告和定向复现修正，避免无故重复长跑

## 缺口与未验证项

- 离线续租失败后播放器已暂停且无新媒体请求，但页面快照仍保留上一媒体 currentSrc 且 errorCode 为空；这属于失败诊断状态未充分暴露，需要后续产品/播放器层确认是否补齐。
- 显式 stop 后播放已暂停并失活、无新媒体请求，但页面快照仍可能保留上一媒体 currentSrc；快照的 hasSource/srcPath 字段不能单独作为资源是否已清除的依据。
- 仅验证本机回环临时 HTTPS 与实际启动的真实无头浏览器合成媒体；不代表 Safari/iOS、Android Chrome、PWA 独立窗口或真实来源验收。
- live-1/live-2 使用循环滑动窗口加密合成 HLS，未验证真实低延迟直播、长时漂移或上游更新；VOD 与音频夹具均为有限合成内容。
- 断网由浏览器上下文离线模拟，未验证操作系统飞行模式、网络接口切换、后台/前台切换或移动端切网。
- 离线续租失败后，终端按失败关闭策略停播；该次失败 stop 请求无法到达控制面，旧服务端租约仍按 TTL 自然失效。未在本次验证中强制等待完整 120 秒离线 TTL 后再重播。
- 本次使用 MYTV_PILOT_MAX_CONCURRENT=2 与 channel_qa.py 对齐；未验证 maxConcurrent=1 时离线失败遗留租约的并发额度行为。
- 未执行提交、推送、合并、部署或生产入口切换；真实线上零媒体流量仍需现场监测证据。
