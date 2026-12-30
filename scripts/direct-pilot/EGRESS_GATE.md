# MyTV 0.17.2 离线出站证据门禁与回滚演练

`egress_gate.py` 是 B 站严格直连试点的离线证据门禁。它只读取固定 schema 的脱敏证据 JSON，核对云端零媒体、客户端直连、旧路径对照和回滚边界，不发起任何网络请求，不启动 Chrome，不读取账号或部署配置，也不执行回滚。

对应规则来自 `docs/architecture/operations.md` 的“零云媒体流量验收”“灰度、回滚与发布边界”，以及 `docs/architecture/roadmap.md` 的 L0/L2/L4 与“回滚不改变用户选择”。本工具只做证据判定，不替代现场采集、真实 Chrome 验证或发布审批。

## 1. 输入边界

- 顶层 schema 固定为 `mytv.egress-gate.v1`，只允许 `schema`、`strict_window`、`legacy_control`、`rollback_drill`。
- 所有对象都是精确字段集合；出现 `url`、`headers`、`cookies`、`authorization`、`body`、`har` 或其他未登记字段时直接拒绝，且不会回显字段名或值。
- 计数必须是非负 JSON 整数；布尔值、字符串、浮点数、`null`、负数或缺字段都不能当作计数。
- 证据只应包含固定枚举、合成 ID 和整数计数，不保存真实地址、查询参数、凭据、原始第三方正文、媒体字节或 HAR。ID 只是安全标记，不是地址。
- 本门禁只接受 `environment = isolated`，不接受以生产窗口冒充隔离演练。

## 2. 严格试点窗口（`strict_window`）

固定条件：

- `source_alias` 只接受 `bilibili`，`policy` 只接受 `strict-direct`。
- `coverage` 必须证明全部一方出站入口已分类、窗口时钟可核对、遥测已脱敏。
- `playback` 必须证明已观察到播放且持续播放成立。
- `layers` 必须恰好包含六层：`worker`、`bridge`、`resolver`、`hghub`、`ecs`、`client`。额外层视为未分类出站路径，直接拒绝。
- Bridge 层聚合两个 Bridge Worker 的计数；Resolver、HGhub 插件宿主与 ECS 机器级出站分别归入其对应边界，不能遗漏或另开未登记层。

### 2.1 云侧五层：Worker、Bridge、Resolver、HGhub、ECS

每层必须提供：

- `measurement = "complete"`。
- `media.requests = 0` 且 `media.bytes = 0`。任一非零都拒绝，包括 `requests > 0`、`bytes = 0` 的零字节 HEAD/GET/Range 探测。
- `blocked.unexpected = 0`；`blocked.expected` 可大于零，用于单列受控旧路径或探测入口在发包前被拒绝的尝试。
- `counter_self_test.requests > 0` 且 `counter_self_test.bytes > 0`，用非媒体控制面样本证明该层计量链路能增长。没有自检不能把零读数当成“测到了零”。

严格窗口内五层 `blocked.expected` 合计至少为 1，证明至少执行过一次受控拒绝路径验证。

### 2.2 客户端层

客户端必须体现隔离真实 Chrome 的直连结果：

- `measurement = "complete"`。
- `media.requests > 0` 且 `media.bytes > 0`，表示确实发生播放流量。
- `direct` 与 `media` 的请求数、字节完全相等；`origin_observed` 与 `media` 完全相等，证明流量由客户端直连并经来源侧归因。
- `legacy_proxy.requests = 0` 且 `legacy_proxy.bytes = 0`，`blocked.unexpected = 0`。
- `runtime.real_chrome = true`、`isolated_profile = true`、`anonymous = true`、`public_https_only = true`、`approved_public_anonymous_https = true`、`tls_verification = "enabled"`。
- `custom_headers = false`、`credentials_or_cookies = false`、`unapproved_redirects = 0`。

这些字段是证据声明而非本工具实际观测值。真实试点仍须由隔离真实 Chrome 与获准公开匿名 HTTPS 来源产生对应记录，不得伪造请求头、绕权、忽略外部证书或经云端代理。

## 3. 缺测拒绝

以下情况都进入 `unknowns` 并令总判定为 `reject`，对应摘要中的计数保持 `null`，不会补成 0：

- 缺少某一层、缺少对象或字段、值为 `null`。
- `measurement` 缺失、非字符串、为 `partial` 或其他非 `complete` 值。
- 计数类型错误（包括布尔值和字符串）、负数，或自检没有增长。
- 回滚后六层任一层缺测。

输出中的 `reasons` 是固定原因码的排序去重集合，`unknowns` 与 `violations` 均带固定 `section`、`layer`、`code`，不携带原始输入。

## 4. 旧路径对照（`legacy_control`）

旧路径必须放在独立窗口验证，不能与严格窗口混算：

- `window_id` 必须与严格窗口不同，`environment = isolated`，`policy = "legacy-proxy"`。
- `measurement = "complete"`。
- `media.requests > 0`、`media.bytes > 0`，证明旧路径计数确实能增长；`client_received` 必须与 `media` 的请求数、字节一致。
- `independent_switch_verified = true`，证明旧路径有独立开关。
- `auto_fallback_from_strict = false`、`claimed_strict = false`，旧路径不得被宣称为满足严格直连，也不得从严格失败自动接管。

门禁输出将严格窗口与旧路径窗口分开展示，并给出 `isolated_from_strict`、`excluded_from_strict` 结论。

## 5. 回滚演练与边界（`rollback_drill`）

离线演练使用合成证据核对以下边界，不执行任何真实开关或服务操作：

- `environment = isolated`，`trigger` 限于 `strict_session_violation`、`operator_stop`、`service_regression`。
- `strict_group_disabled = true`，`new_strict_plans_issued = 0`，客户端 `strict_plans_issued = 0`。
- `automatic_legacy_fallback` 与客户端 `automatic_fallback` 的请求数、字节都为 0；客户端 `legacy_proxy` 也为 0。关闭严格组时不能把严格用户自动切回旧中继。
- `rolled_back_artifact_defaults_to_proxy` 必须明确记录。无论其值为何，`network_deny_retained` 都必须为 `true`；若回退版本默认代理而网络侧禁转未保留，判定为 `proxy_default_rollback_without_network_deny`。受影响严格用户应降级不可播或使用明确给出的合法替代。
- `rollback_target_verified`、`bindings_verified`、`sw_cache_versions_checked`、`deny_path_verified` 都为 `true`。
- `deny_probe.attempts > 0` 且 `blocked_before_egress` 必须等于 `attempts`，证明回滚后网络侧拒绝在发包前生效。
- `database_restore_performed = false`。数据库恢复属于独立授权动作，不由回滚演练默认执行。
- 回滚后的 `layers` 仍须包含五层云侧与客户端六层且全部完整计量：五层云侧媒体请求数与字节均为 0，客户端 `media`、`legacy_proxy`、`automatic_fallback` 均为 0，`user_notice_shown = true`。
- `user_result` 只允许 `unavailable` 或 `approved_alternative`，表示界面提示暂不可用或仅提供经批准的合法替代。

## 6. 使用方式与退出码

```sh
python3 scripts/direct-pilot/egress_gate.py --evidence /tmp/synthetic-evidence.json
python3 scripts/direct-pilot/egress_gate_test.py
```

| 退出码 | 含义 |
| --- | --- |
| `0` | `decision = pass`，严格窗口、旧路径对照和回滚演练均满足固定 schema 与边界 |
| `1` | `decision = reject`，存在缺测、违例或证据形状不符 |
| `2` | 输入文件不可读、不是合法 JSON，输出 `decision = error` |

标准输出为固定字段 JSON，含 `decision`、`reasons`、`unknowns`、`violations`、`strict`、`legacy_control`、`rollback`。其中计数缺失时为 `null`，不会伪造为零。

## 7. 验证范围与缺口

本仓库内的合成测试使用本地临时 JSON 和内存对象，禁止真实网络。测试覆盖：

- 六层分层请求与字节、云侧零媒体、客户端直连及来源归因。
- 缺层、缺字段、`null`、错误类型、`partial`、负数和自检零增长拒绝。
- Worker 零字节探测及其他云层非零请求/字节拒绝。
- 旧路径独立窗口、非零对照、计数对账、禁止自动回退和禁止冒充严格模式。
- 回滚停签、禁自动切回、网络禁转保留、拒绝探针、数据库范围、回滚后六层和提示。
- 未知字段不回显、无网络导入、无地址字面量、CLI 退出码。

缺口：本工具不执行真实 B 站网络访问、真实 Chrome、真实账号授权、生产开关或真实回滚；它只判定符合固定 schema 的离线证据。没有现场采集到的 Worker/Bridge/Resolver/HGhub/ECS/客户端记录时，不能以合成测试通过宣称生产零中转或已经上线。
