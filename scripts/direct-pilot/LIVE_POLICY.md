# MyTV 0.17.1 直播 query / 重定向 / 多 CDN 离线政策分类

## 1. 结论与边界

- 本文与 `live_policy.py` / `live_policy_test.py` 只做**离线纯函数分类与脱敏统计**，不联网、不启动浏览器、不读取环境或账号配置，不接入 `real_browser.py`、`real_live.py`、`server.mjs` 或任何生产入口。
- **分类不是授权，也不是可用性结论。** 默认准入只放行本次既有策略：无查询参数、HTTPS、精确同 Origin、无重定向、无凭据/片段/异常编码的请求。任何 `review_required` 或 `deny` 都保持 `allowed=False`，不能据此放宽真实试点。
- 不改预登记 `itemId`/`real_live.PRE_REGISTERED`、`pilot/r1/general`、`mse`/`hls`、单进程单条、`MYTV_PILOT_REAL_LIVE` / `MYTV_PILOT_CHANNELS` 开关，也不改原有合成模式默认行为。

## 2. 参数五分类

按规范化键名（NFKC、大小写折叠、`-` 转 `_`）与值形态判定；输出只含固定类别和原因码，不含 URL、主机名、台名、参数名或参数值。

| 类别 | 含义 | 示例形态（合成，不含真实值） | 默认决策 |
| --- | --- | --- | --- |
| `none` | 无任何查询声明符 | `https://media.example/live.m3u8` | 其余既有条件满足时 `allow` |
| `business_reviewable` | 可审核业务参数，仅键名在固定白名单内 | `?channel=1&quality=hd` | `review_required`，`allowed=False` |
| `short_signature` | 签名/时效/一次性 CDN 短签键名 | `?sign=abc&expires=999...`、`?hdnea=...`、`?auth_key=...` | `review_required`，`allowed=False` |
| `credential` | 长期或 bearer 凭据、会话、密钥、JWT 等 | `?token=...`、`?key=...`、JWT/Bearer 值 | `deny` |
| `unknown` | 未识别键名、空查询、歧义短键、编码异常或重定向参数 | `?uniqueparam=value`、`?`、`?next=...` | `deny` |

组合优先级：`credential > short_signature > unknown > business_reviewable > none`。`token`/`auth`/`key`/`cookie`/`session`/`ticket`/`password` 即使带时效也按 `credential`；`sign`/`signature`/`sig`/`hdnea`/`auth_key`/`wsSecret`/`txSecret`/`expires` 等按 `short_signature`；`st`/`e`/`t`/`ts` 等歧义单键先归 `unknown`，与明确签名键并存时整体为 `short_signature`。

## 3. 编码、重定向与多 CDN

- **编码**：对路径、键、值最多解析 3 层百分号编码；检测 `%3F`/`%253F`/多级编码问号、键内编码分隔符（`token%3D...`、`a%26token%3D...`）、值内嵌 URL 查询、非法 `%`、超层编码、重复键名、空段、全角/空白键名。隐藏查询或嵌套查询按解析出的内容分类；无法在 3 层内确定的归 `unknown` 并拒绝。
- **Origin**：精确比较 `scheme://host[:port]`，仅归一大小写、主机尾点不允许、默认端口折叠（HTTPS 443）。不做后缀/子域/通配匹配；`https://media.example` 与 `https://sub.media.example`、`https://media.example.evil.example`、不同端口均不同源。
- **多 CDN**：`allowed_origins` 只接受显式 HTTPS Origin，拒绝通配符、路径、查询、片段、userinfo。即使目标精确命中允许列表且无参数，也只返回 `cross_origin_allowlisted` / `review_required` / `allowed=False`；未列出为 `deny`。
- **跳转**：所有重定向（含同源、相对路径、允许列表 CDN、查询参数）默认一律 `deny`（`redirect_blocked_by_existing_policy`）。`evaluate_redirect` / `evaluate_redirect_chain` 仍记录目标分类、来源关系（同源/跨源/降级）、链长、循环和跳数上限，供后续单独评审，不改变当前阻断。

## 4. 现有直播源表脱敏统计

命令：`python3 scripts/direct-pilot/live_policy.py`（离线读取现有 `src/data/default-source.m3u`，只输出整数汇总）。

| 指标 | 数值 |
| --- | ---: |
| 条目 / 地址行 | 431 / 578 |
| HTTPS / HTTP / 其他 | 167 / 411 / 0 |
| `none` / `business_reviewable` / `short_signature` / `credential` / `unknown` | 376 / 49 / 11 / 59 / 83 |
| 参数实例（业务 / 短签 / 凭据 / 未知） | 50 / 20 / 59 / 120 |
| 出现查询声明符 / 非空查询 / 空白查询符 | 202 / 197 / 5 |
| 出现编码分隔符 / 嵌套查询 / 空值参数 | 1 / 1 / 57 |
| 不同规范 Origin 数 | 157 |
| `source_inventory.py` clean-shape 口径（标准端口、非 IP 字面量等） | 149 |
| `live_policy` 既有请求规则口径（无参数、HTTPS、同源直连形态） | 151 |
| 两者差额分解 | 非标准端口 2、IP 字面量 0、两者兼有 0、其他 0 |
| 网络请求 / 浏览器请求 / 输出原始值 | 0 / 0 / 0 |

**149 与 151 的口径复核。** `source_inventory.py` 的 `clean_https_no_query` 是更窄的静态预筛，主动排除 IP 字面量与非标准端口；`live_policy` 的 `existing_policy_request_candidates` 按既有请求级严格规则评估，允许无参数 HTTPS 同源非标准端口，因此多出 2 条。当前表上 149 条全部包含在 151 条中，反向差为 0；2 条差额均为 `nonstandard_port`。两个字段仅是离线形态候选，不是授权或试点放行名单。另注意 `source_inventory.py` 的静态预筛不解析 `%3F`/`%253F` 等编码问号，`source_inventory_not_existing_policy` 单独记录这种反向差异，当前表为 0。

`none` 只表示该地址没有查询参数，不保证 HTTPS、公网 DNS、证书、CORS、内容格式或授权。分类统计分母为该表全部地址行，未采样真实响应，未观察子清单、分片、密钥、字幕或重定向目标。

## 5. 接口与已验证范围

```python
import sys
sys.path.insert(0, "scripts/direct-pilot")
import live_policy as lp

lp.classify_url(url)                                   # 五分类 + 固定原因码
lp.evaluate_request(url, entry_url=entry)              # 默认只放行无参数同源
lp.evaluate_redirect(source, location, entry_url=entry)
lp.evaluate_redirect_chain(start, locations, entry_url=entry)
lp.summarize_live_source()                             # 现有直播表脱敏汇总
```

`python3 scripts/direct-pilot/live_policy_test.py` 为无网络、无 Chrome 的纯函数测试，覆盖：五分类与组合优先级、业务/短签/凭据/未知、单层与多层编码、`%253F` 双编码、键/值内嵌查询、非法/超层编码、全角键名、重复与分号分隔、跨域/子域/后缀/端口/协议降级、显式允许列表不自动放行、同源与跨源跳转、跳转链循环和上限、合成 M3U 脱敏、149/151 差额分解（非标准端口、公网 IP 字面量、两者兼有）及现有表不变量。

## 6. 缺口

- 仅为静态 URL 形态分类，不读取媒体响应、HLS 子资源或 `Location` 响应头；真实重定向链和多 CDN 子资源仍需后续经批准的隔离实测确认。
- 键名白名单与值启发式可能把新业务参数归为 `unknown`，或把带时效的 bearer token 保守归为 `credential`；宁可拒绝，不自动放宽。
- 未验证 DNS、TLS/证书、CORS、私有网络、HSTS、限流、DRM、SSO/Cookie 或生产零云端媒体请求。
- 未修改真实试点运行器、预登记集合、环境开关、Worker、Resolver、D1 或页面；本轮无提交、无推送、无部署、无生产变更。
