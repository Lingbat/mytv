# MyTV 0.17.2 严格直连与旧路径离线覆盖对照

[兼容矩阵](MATRIX.md) · [直连试点说明](README.md) · [架构路线图](../../docs/architecture/roadmap.md)

## 1. 结论与边界

本页补齐 0.17.2 的同组覆盖对照工具：复用 `matrix.py` 的四维固定行空间，离线比较 `strict-direct` 与 `legacy-proxy` 的同组记录，并同时输出当前本地矩阵记录与一份确定的脱敏合成比较。

本轮只修改以下三个文件：

- `scripts/direct-pilot/coverage_compare.py`
- `scripts/direct-pilot/coverage_compare_test.py`
- `scripts/direct-pilot/COVERAGE_COMPARE.md`

工具是纯离线分析代码，不导入网络或浏览器模块，不启动真实播放器，不领取租约，不联系媒体来源或生产服务，也不执行真实双播。输入若含双播声明字段，会以 `dual_playback_forbidden` 拒绝，输出固定标注 `real_playback: false` 与 `real_dual_playback: false`。它只读取 `matrix.py` 的本地记录或调用方提供的脱敏离线记录，不读取账号配置、Cookie、Header、媒体正文或 HAR。

## 2. 固定四维行与分母

工具直接导入 `matrix.KEY_DIMENSIONS`、`matrix.SOURCE_ROWS`、`matrix.TERMINALS` 和 `matrix.FIXED_DENOMINATOR`，不另建行空间。每个组合仍由以下四维唯一标识：

`source_version | content_entry | device_family | playback_engine`

固定矩阵分母保持 **8 × 5 = 40**。当前记录和合成记录都输出完整的 40 行；没有测量或没有对照的行保留在结果中并按 `unknown` 处理，不删除行、不缩小矩阵分母。

每条离线观察记录只提供 `source_id` 与 `terminal_id` 定位到固定矩阵行；如同时提供四维值，则必须与 `matrix.py` 中该行的登记值完全一致，否则以对应 `*_mismatch` 拒绝，不能把不同版本、入口、设备族或播放内核合并到同一组。

## 3. 可比性、取消与指标口径

### 3.1 网络组与启动类型是两个独立条件

`network` 只表示固定的脱敏网络组，允许值为 `net-a`、`net-b`、`net-c`。它不再表示冷启动或暖启动，也不接受原始 SSID、地址、运营商、主机名或其他网络标识。

`start_mode` 单独表示启动类型，允许值为 `cold` 或 `warm`。

一次严格与旧路径对照必须具备下列条件：

1. 两条记录落在同一个四维矩阵行，因此来源版本、内容入口、设备族和播放内核相同。
2. 两条记录都提供可解析的 `window_start` 与 `window_end`，结束时间晚于开始时间，并且起止时间完全一致。重叠但不相同的时间窗不视为可比。
3. 两条记录的网络组相同，即 `network` 一致。
4. 两条记录的启动类型相同，即 `start_mode` 一致。
5. 两条记录都至少有一条有效启动尝试。任一路径缺失时，该对照层为 `unknown`，不是 0% 成功率。

网络组与启动类型互不替代。缺少 `network` 记 `network_unknown`，缺少 `start_mode` 记 `start_mode_unknown`，对应层保持 `unknown`。相同矩阵行、相同时间窗下网络组不同记 `network_mismatch`，启动类型不同记 `start_mode_mismatch`，时间窗不同记 `time_window_mismatch`，对应层标记为 `incomparable`。不同网络组、不同启动类型和不同时间窗均分别成层，不跨层汇总。

### 3.2 去重

每条输入记录必须有安全的 `record_id`。相同 `record_id` 且全部规范化字段一致时只计一次，并累计 `duplicates_dropped`。相同 `record_id` 却对应不同路径、行、时间窗、网络组、启动类型、结果或首帧证据时，以 `record_id_conflict` 拒绝，相关行不形成可比结论，累计 `duplicate_conflicts`。原始 `record_id` 不回显到输出。

### 3.3 用户取消单列

用户主动取消用 `outcome = "user_cancelled"` 表示，兼容输入别名 `cancelled` 并规范化为 `user_cancelled`。取消记录满足以下口径：

- 单独统计在 `user_cancelled`，不进入 `valid_start_denominator`。
- 不参与持续播放成功率和首帧启动成功率的分子或分母。
- 与超时、失败、阻断、部分、退出和未知分开，后六类仍保留在有效启动分母内。
- 只有取消记录而没有有效启动尝试时，`valid_start_denominator` 为 0，`measurement_present` 为 `false`，两个成功率均为 `null`。

### 3.4 持续播放覆盖率与首帧启动成功率分开

`outcome` 表示持续播放或最终验收结果，允许值为 `passed`、`partial`、`blocked`、`failed`、`timeout`、`exited`、`user_cancelled`、`unknown`。首帧证据由独立字段 `first_frame` 表示，允许值为 `present`、`absent`、`unknown`，缺失按 `unknown` 处理。

两类指标分别计算：

- **持续播放覆盖率**：矩阵行中达到持续播放 `passed` 的行数除以固定 40 行。严格路径与旧路径分别统计。单层内另给出尝试级持续播放成功率，分子为 `passed`，分母为有效启动尝试。
- **首帧启动成功率**：`first_frame = present` 的有效启动尝试数除以 `valid_start_denominator`。`first_frame = absent` 是已记录的首帧未出现。缺少首帧证据或 `first_frame = unknown` 时，只统计未知数量并给出上下界，成功率保持 `null`，不得用持续播放 `passed` 反推启动成功。
- **有效启动分母**：去重后的全部非取消尝试，包括 `passed`、`partial`、`blocked`、`failed`、`timeout`、`exited` 和 `unknown`。缺失结果仍保留为 `unknown`，不删除尝试，不把未知当成成功或失败。
- 持续播放或首帧任一侧存在未知时，对应成功率字段为 `null`，同时输出上下界。成功率和差值只在证据完整时给出精确值。
- 单组尝试成功率与 40 行持续播放覆盖率是不同指标，不能互相替代。

### 3.5 脱敏与输入白名单

离线包固定为 `schema = "mytv.coverage-compare.input.v1"` 和 `records` 数组。记录只允许以下字段：

`record_id`、`path`、`source_id`、`terminal_id`、可选的四个维度字段、`window_start`、`window_end`、`network`、`start_mode`、`outcome`、`first_frame`。

任何额外字段（例如地址、主机名、Header、Cookie、原始正文、详情文本或双播标记）都会以 `unexpected_record_field` 或 `dual_playback_forbidden` 拒绝。输出只包含固定字段名、固定枚举、规范化 UTC 时间窗、矩阵既有静态标识和整数/百分比计数，不回显原始标识、任意文本或输入中的敏感值。

## 4. 运行方式

输出当前本地矩阵记录与合成比较：

```sh
python3 -B scripts/direct-pilot/coverage_compare.py --now 2026-12-30T04:00:00Z
```

只输出当前记录或合成比较：

```sh
python3 -B scripts/direct-pilot/coverage_compare.py --current-only --now 2026-12-30T04:00:00Z
python3 -B scripts/direct-pilot/coverage_compare.py --synthetic-only
```

评估一份自有脱敏离线记录包：

```sh
python3 -B scripts/direct-pilot/coverage_compare.py --input /path/to/sanitized-records.json
```

`--input -` 从标准输入读取。`--now` 只影响当前矩阵记录的本地证据 TTL 判定。非法参数或不可读输入返回非零码，且错误输出不回显文件内容。

## 5. 当前本地记录

在固定测试时钟 `2026-12-30T04:00:00Z`、默认 24 小时本地 TTL 下，当前记录复用 `matrix.py` 得到：

| 指标 | 当前结果 |
| --- | ---: |
| 四维固定矩阵分母 | 40 |
| 严格直连已测组合 | 3 / 40 |
| 严格通过 / 部分 / 阻断 / 失败 / 未知 | 0 / 2 / 1 / 0 / 37 |
| 旧路径有采样组合 | 0 / 40 |
| 旧路径未知 | 40 / 40 |
| 持续播放通过行数 / 覆盖率 | 0 / 40，0.0% |
| 首帧证据是否可用 | 否，启动成功率 `null` |
| 用户取消是否记录 | 否，数量 `null` |
| 可形成同层严格/旧路径对照的行 | 0 / 40 |

具体而言，`pilot/r1 | live | desktop-chrome | mse-script-hls` 仍为部分覆盖：固定 6 个样本、已记录 5、通过 5、未覆盖 1。按固定登记分母的样本通过率为 83.3%，按已记录分母为 100.0%，该行不属于持续播放通过行。矩阵现有记录没有逐次尝试的时间窗、网络组、启动类型和首帧证据，因此当前行全部标记 `comparability_context_missing`、`first_frame_evidence_missing` 与 `legacy_measurement_missing`，不能计算首帧启动成功率或严格/旧路径差值。

旧路径没有真实采样，因此所有 40 行的对照均为 `unknown`。当前输出不产生任何严格优于或劣于旧路径的结论。

## 6. 合成比较结果

默认输出同时包含 `synthetic` 段。该段仅为固定、脱敏的内存夹具，不执行实际播放、双播、租约申请或网络请求。夹具覆盖以下行为：

- **可比且去重**：`pilot-r1/desktop-mse` 在 `net-a`、冷启动、同一时间窗中，严格路径共 5 条输入，去掉 1 条重复并单列 1 条用户取消后，有效启动分母为 3，其中 2 条通过、1 条失败，持续播放成功率 66.7%。首帧证据为 2 条 present、1 条 absent，首帧启动成功率同为 66.7%。旧路径有效启动分母为 2，其中 1 条通过、1 条失败，持续播放成功率 50.0%，首帧证据为 0 条 present、2 条 absent，首帧启动成功率 0.0%。两条路径各自还有 1 条取消，取消未进入分母。该冷启动层持续播放差值为 +16.7 个百分点，首帧启动差值为 +66.7 个百分点。
- **独立分层**：同一 `pilot/r1` 行在 `net-a` 的暖启动单独成层，两条路径各 1 条通过且首帧 present，两个差值均为 0，不与冷启动合并。
- **无首帧证据**：`maccms/desktop-mse` 的严格记录持续播放为 `passed`，但首帧为 `unknown`，因此持续播放成功率为 100.0%，首帧启动成功率为 `null`，上下界为 0–100%。旧路径首帧为 present，启动成功率 100.0%。该层持续播放差值为 0，首帧启动差值不可计算。
- **时间窗错位**：`radio-public/desktop-mse` 的严格与旧路径分别位于相邻但不相同的时间窗，标记 `incomparable` 和 `time_window_mismatch`。
- **网络组错位**：`live-public/desktop-mse` 的严格记录在 `net-a`，旧路径在 `net-b`，启动类型同为冷启动，标记 `incomparable` 和 `network_mismatch`。
- **启动类型错位**：`music-lx-mf/desktop-mse` 的网络组同为 `net-a`，严格记录为冷启动，旧路径为暖启动，标记 `incomparable` 和 `start_mode_mismatch`。
- **缺失网络组**：`hpp/desktop-mse` 的旧路径缺少 `network`，共同层保持 `unknown` 并带 `network_unknown`。

夹具统计为：输入 20 条，去重后 19 条，丢弃重复 1 条，无非法记录。40 行中可比 2 行、不可比 3 行、未知 35 行。11 个条件层中可比 3 个、不可比 6 个、未知 2 个。严格路径持续播放覆盖 6/40（15.0%），旧路径同样为 6/40（15.0%）。严格路径记录 10 条尝试，取消 1 条，有效启动分母 9，持续播放通过 8 条、失败 1 条，持续播放成功率 88.9%。首帧证据为 present 7、absent 1、unknown 1，因此首帧启动成功率为 `null`，上下界 77.8–88.9%。旧路径记录 9 条尝试，取消 1 条，有效启动分母 8，持续播放通过 7 条、失败 1 条，成功率 87.5%。首帧证据为 present 6、absent 2、unknown 0，首帧启动成功率 75.0%。

上述数字只验证离线判定逻辑，不代表线上覆盖结论。

## 7. 验证与缺口

验证命令：

```sh
python3 -B scripts/direct-pilot/coverage_compare_test.py
python3 -B scripts/direct-pilot/coverage_compare.py --synthetic-only
python3 -B scripts/direct-pilot/coverage_compare.py --current-only --now 2026-12-30T04:00:00Z
```

测试覆盖固定 40 行复用、当前记录口径、合成比较、去重与冲突、用户取消单列、缺测未知、失败与超时分母、首帧证据缺失不推算启动率、持续播放与首帧启动指标分离、网络组与启动类型独立可比性、同版本校验、敏感字段拒绝、双播字段拒绝、离线无网络导入和 CLI 输入错误路径。

仍存在的缺口：

- 仓库内没有旧路径真实采样，当前 40 行对照全部因缺测保持未知。本工具没有、也不应制造旧路径或严格路径的真实双播数据。
- 当前矩阵记录没有逐次尝试的网络组、启动类型和首帧证据，因此当前只能报告持续播放组合状态，首帧启动成功率和用户取消数量保持未知。
- 合成夹具不证明任何真实来源、终端、网络或时间窗的播放表现，也不替代生产零中转、真机或现场验收。
- 输入依赖调用方保证每条离线记录来自已授权的独立单路径验证。本工具只能拒绝显式双播标记和无关字段，不能验证外部记录的采集过程。
- 本工具不修改默认播放路径，不提供切换阈值或上线判定，生产状态仍为主体工程与另行授权的验收范围。
