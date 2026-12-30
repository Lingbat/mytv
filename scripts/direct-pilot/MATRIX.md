# MyTV 0.17.2 本地隔离兼容矩阵

[直连试点说明](README.md) · [真实链路](REAL_CHAIN.md) · [真实来源阶段验收](../../docs/architecture/real-source-review.md)

## 1. 结论与边界

本页只实现本地隔离的 0.17.2 兼容矩阵原型：读取仓库既有记录，提供普通用户失败替代操作和管理员证据视图。它不连接媒体来源或生产服务，不修改 Worker、D1、Pages 或 ECS，不提交、推送或部署，不读取账号私密配置，也不新增真实地址、凭据、第三方正文、媒体或 HAR。

新增文件仅四个：`scripts/direct-pilot/matrix.py`、`matrix_test.py`、`matrix_demo.py`、`MATRIX.md`。

## 2. 固定四维行键与分母

行键固定为四维：

`source_version | content_entry | device_family | playback_engine`

预登记 8 个来源版本/入口行：

| 来源行 | `source_version` | `content_entry` | 说明 |
| --- | --- | --- | --- |
| 公开预登记直播 | `unregistered` | `live` | `REAL_LIVE.md` 直接来源记录；版本未登记，不臆造 |
| 本地 v2 pilot | `pilot/r1` | `live` | `REAL_CHAIN.md` 固定 `scope=general`，单独记账 |
| 普通 MacCMS 点播 | `unregistered` | `vod` | 未取得可用媒体样本 |
| 音乐 LX / MusicFree | `unregistered` | `music` | 未调用真实解析链路 |
| 公开预登记电台 | `unregistered` | `radio` | `REAL_AUDIO.md` 固定样本 |
| HPP | `unregistered` | `hpp` | 准入阻断记录 |
| HGhub | `unregistered` | `hghub` | 准入阻断记录 |
| 私密来源 | `unregistered` | `private` | 无匿名直连路径 |

预登记 5 个终端配置：

| 终端配置 | `device_family` | `playback_engine` |
| --- | --- | --- |
| 桌面 Chrome · MSE/脚本 HLS | `desktop-chrome` | `mse-script-hls` |
| 桌面 Chrome · HTMLMedia 音频 | `desktop-chrome` | `html-media` |
| Safari / iOS · 原生 HLS | `safari-ios` | `native-hls` |
| Android Chrome / PWA 独立窗 | `android-chrome-pwa` | `unregistered` |
| 原生客户端 / 官方播放器 | `native-official` | `unregistered` |

固定总分母为 **8 × 5 = 40 个组合**。筛选来源或终端只改变可见行数，不改变固定分母。既有记录未给出的版本或内核算作 `unregistered`，不补造名称。

## 3. 证据口径与当前本地结果

### 3.1 只采用明确证据时间

- 只解析文档中明确写出的日期或时间，不读取文件系统 `mtime`。复制、修改或 `touch` 文档不会续期。
- 仅日期按当天 **UTC 00:00:00Z** 保守起算，并在管理员证据中注明“仅日期”。
- 无可靠时间、非法日期或证据时间晚于当前本地时钟，组合状态一律按 **未知** 处理。
- 默认本地示范 TTL 为 24 小时；超过 TTL 后有效结论自动降级为未知。管理员仍能看到原记录、失效时间和时间精度。TTL 只是本地隔离演示，不是生产保留策略。
- 有可靠时间的记录：`REAL_CHAIN.md` 第三轮使用文档日期 `2026-12-30`（保守起算为 `2026-12-30T00:00:00Z`）；`REAL_AUDIO.md` 使用第二轮明确时间 `2026-12-29T17:33:38Z`。`REAL_LIVE.md` 与 `real-source-review.md` 当前没有明确证据时间，相关结论按未知处理。

### 3.2 单轮样本不等于全组覆盖

- `REAL_CHAIN.md` 第三轮严格复跑为 **5/5 已测通过**，但同组固定预登记分母是 **6**，另有 1 条未纳入该轮。因此 `pilot/r1 | live | desktop-chrome | mse-script-hls` 记为 **部分覆盖**，样本为 `固定 6 / 已记录 5 / 通过 5 / 未覆盖 1`，不计为全组通过。
- 固定分母 6 是登记常量。`REAL_LIVE.md` 缺失或损坏时仍保持分母 6，并记录读取错误，不缩小为 `REAL_CHAIN.md` 的 5 条记录数；`REAL_CHAIN.md` 损坏则该组合保持未知。
- 公开直接直播记录有 `5/6`（1 个策略阻断），但该记录没有明确证据时间，按规则显示为未知，管理员保留原状态。
- 电台固定 5 个样本拆分为 HLS 2 个与渐进音频 3 个：HLS 为 `1 退出 + 1 策略阻断`，渐进音频为 `1 通过 + 2 策略阻断`，合计仍为固定 5。
- 旧路径没有真实采样，全部按未知统计。A1–A3 静态基线只描述现有代码路径，不计作旧路径采样。

### 3.3 固定测试时钟 `2026-12-30T04:00:00Z` 下的本地结果

| 指标 | 结果 |
| --- | ---: |
| 四维固定分母 | 40 |
| 直连全组通过 | 0 / 40 |
| 直连部分覆盖 | 2 / 40 |
| 直连阻断 | 1 / 40 |
| 直连失败 | 0 / 40 |
| 直连未知 | 37 / 40 |
| 有实际记录的直连组合 | 3 / 40（`pilot/r1` 与两个电台入口） |
| 旧路径有采样 | 0 / 40 |
| 旧路径未知 | 40 / 40 |

其中只有 `pilot/r1` 直播与两个电台入口保留了有明确时间的样本结论；其余组合因无时间、未测或缺少媒体样本保持未知。时间变化或 TTL 到期后，已有结论也会降级为未知，因此查看页以实际演示时钟为准。

## 4. 普通用户与管理员隔离

- `/` 是普通用户入口：只提供登录、固定分母摘要、四维行键、简洁状态/原因和失败替代操作。普通用户响应不含证据来源明细、原始记录时间、失效时间、样本明细或读取错误。
- 管理员详情只由 `/api/admin/matrix` 返回；匿名访问为 `401`，普通用户访问为 `403`，非管理员访问 `/admin` 返回 `403` 页面且不包含管理员数据。
- 本地管理员口令在 `matrix_demo.py` 启动时随机生成并只在终端打印，不写入仓库。会话保存在内存，Cookie 为 `HttpOnly; SameSite=Strict`；写请求要求同源 `Origin` 与 `X-Matrix-CSRF`，仅接受回环 `Host`，不返回 CORS 头。
- 失败替代操作只包含真实的本地操作：重新读取状态、查看全部来源、更换终端条件、查看支持条件。严格直连失败时不会自动回退旧代理；页面明确说明该边界。
- 管理员页可按来源和终端筛选，显示四维行键、原状态/当前状态、样本计数、证据文件、明确记录时间、失效时间、时间精度和旧路径说明。

## 5. 查看与验证

### 5.1 查看方式

```sh
# 启动本地回环演示并打开普通用户页
python3 scripts/direct-pilot/matrix_demo.py --open

# 只启动终端服务，复制打印出的 http://127.0.0.1:<port>/ 查看
python3 scripts/direct-pilot/matrix_demo.py

# 让有明确时间的结论立即过期，观察“过期 → 未知”（仅本地示范）
python3 scripts/direct-pilot/matrix_demo.py --ttl-hours 0

# 不启动服务，打印当前固定分母摘要
python3 scripts/direct-pilot/matrix_demo.py --smoke
```

普通用户：打开首页，点击“以普通用户继续”，用 Tab/Enter 操作来源与终端筛选，在非通过行点击“查看失败替代操作”。

管理员：在首页“管理员本地口令”输入启动终端打印的随机口令并登录，随后进入 `/admin`。也可先以管理员登录后访问该地址。

### 5.2 自动化验收

```sh
python3 scripts/direct-pilot/matrix_test.py
```

当前本地验收 **16/16 通过**，覆盖：

- 四维行键唯一、固定分母 40、筛选不改分母；
- `REAL_CHAIN` 5/5 不升级为全组通过，固定预登记分母保持 6；
- `REAL_LIVE.md` 缺失或损坏时不缩分母，`REAL_CHAIN.md` 损坏时保持未知，音频通过文案不再写“未整体通过”；
- 旧路径全部未知、无采样组合保持未知、缺失记录不生成伪通过；
- 明确日期/时间解析、仅日期 UTC 零点保守起算、无时间未知、未来时间未知、`touch` 不续期、TTL 到期转未知；
- 普通用户与管理员 API 隔离、Cookie/CSRF/同源/回环 Host、无 CORS 头、公开响应不含管理员字段；
- 临时回环真实 Chrome 验收键盘 Tab/Enter 筛选与失败替代操作、360/740 与 320/568 窄屏无横向溢出、用户/管理员权限切换、全部页面请求仅发往回环 Origin。

验收只使用 `127.0.0.1` 临时回环端口和无头真实 Chrome；未打开外部媒体、未访问外部网络。受限沙箱如禁止绑定回环端口，需按环境规则允许本地回环权限。

## 6. 缺口与未验证项

- 这是本地隔离矩阵原型，不代表生产环境云端零媒体流量、D1 数据或现场验收。
- 多数来源版本、Android/PWA 与原生/官方播放器内核在既有记录中未登记或未测，页面保持 `unregistered`/未知，不能据此计算可用覆盖率。
- `REAL_LIVE.md` 与 `real-source-review.md` 缺少明确证据时间，当前按未知处理；只有补充合规的明确时间记录后才可转为有效结论。
- 本地 TTL、固定测试时钟与会话口令仅用于示范，不是生产保留策略、身份系统或正式权限配置。
- 未执行真实来源重新探测、Safari/iOS、Android Chrome、PWA 独立窗、原生客户端、切网、后台恢复或 24 小时稳定性验证。
