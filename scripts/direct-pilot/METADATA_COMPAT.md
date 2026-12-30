# MyTV 0.17.2 D4 MacCMS 元数据 MIME 兼容诊断

[路线图 0.17.2](../architecture/roadmap.md#2-交付窗口) · [接口契约](../architecture/contracts.md#1-现行代码与迁移边界) · [点播验证](REAL_VOD.md) · [点播分层诊断](VOD_DIAGNOSIS.md) · [音乐纯元数据](MUSIC_METADATA.md)

## 1. 结论

本次只在共享 `dev` 工作树做本地隔离的离线合成验证，未改生产入口、未提交、未推送、未部署，未读取账号私密配置，未新增真实地址、凭据、原始第三方正文、媒体或 HAR。

- **复用 `real_vod` 验证，未放宽真实准入。** `metadata_compat.py` 通过内存假 opener 调用已修复非有限 JSON 值问题的 `real_vod.fetch_metadata_json`，复用其真实 JSON MIME 门禁、重定向拒绝与有界读取逻辑。`real_vod` 仍拒绝非 JSON MIME，并新增拒绝非有限 JSON 值；新增的兼容诊断只输出诊断字段，不改变候选过滤或媒体探测。
- **错误 MIME 的严格 JSON 仅作诊断。** 离线合成 23 个 MacCMS 响应样例。5 个“严格 JSON 但 MIME 非 JSON”样例（`text/html`、`text/plain`、`application/octet-stream`、`text/x-json`、缺少 `Content-Type`）均被 `real_vod` 以 `content_type_not_json`、`stage=json` 拒绝；诊断层标记为 `strict_json_wrong_mime`，并明确 `admitted_by_real_vod=false`、`diagnostic_only=true`、`real_admission_relaxed=false`。
- **HTML 一律拒绝。** 3 个 HTML 样例（HTML + `text/html`、HTML + 伪造 `application/json`、HTML 内嵌 JSON 文本）均标记 `html_rejected`，从未被当作严格 JSON 或元数据准入。
- **非有限 JSON 值已拒绝。** `real_vod` 通过 `parse_constant` 与 `parse_float` 拒绝 `NaN`、`Infinity`、`-Infinity` 以及溢出为无穷的 `1e999`（含嵌套位置），返回 `json_non_finite`、`stage=json`。4 个 JSON MIME 非有限样例全部拒绝；1 个错误 MIME 非有限样例仍先被 MIME 门禁以 `content_type_not_json` 拒绝，真实 MIME 限制保持不变。
- **有效 JSON MIME 仍正常准入。** 3 个带 `application/json`、`text/json`、`application/vnd.maccms+json` 的严格有限 MacCMS 载荷由 `real_vod` 正常准入；矩阵中仅这 3 个样例被准入。
- **候选门禁与媒体隔离未放宽。** 合成候选项经 `real_vod._evaluate_source` 仅得到 `rows_initial_screen=1`、`rows_authorization_pending=1`、`candidates_returned=0`、`selected_for_probe=0`，媒体探测与网络请求均为 0。
- **音乐纯元数据与旧 Resolver 网络隔离已实证。** 新增 `tests/unit/pilot-music-isolation.test.ts` 5 项测试全部通过：干净子进程对 `http`/`https`/`http2`/`net`/`tls`/`dns`/`child_process`/`fetch`/`WebSocket`/`XMLHttpRequest` 全部设陷阱，导入并执行纯元数据查询后陷阱触发 0 次；旧 Resolver 只在显式 `/resolve` 调用时使用注入的 `fetchImpl` 发出 `Range: bytes=0-4095` 探测，创建 Resolver 或执行纯元数据查询均不会触发它，全局 `fetch` 全程 0 次。

本结论只覆盖离线合成响应与模块隔离，不代表任何真实 MacCMS 来源的正文类型，也不代表线上或生产环境验收。

## 2. 文件与写入范围

首轮 D4 新增四个文件。本轮按确认的 NaN 问题扩展范围，仅修改 `real_vod.py` 与 `real_vod_test.py` 修复非有限 JSON 值准入并补负例，同时同步更新 D4 的 `metadata_compat.py`、`metadata_compat_test.py` 与本文档；未修改 `vod_diagnosis.py`、`music-metadata.mjs`、`services/lx-resolver/`、Worker、D1 或任何其他并行文件。

| 文件 | 状态 | 作用 |
| --- | --- | --- |
| `scripts/direct-pilot/real_vod.py` | 修改 | 拒绝非有限 JSON 值与溢出浮点，保持真实 MIME 门禁 |
| `scripts/direct-pilot/real_vod_test.py` | 修改 | 新增 3 项负例/边界测试，共 36 项 |
| `scripts/direct-pilot/metadata_compat.py` | 更新 | 离线合成 MacCMS MIME/严格 JSON/HTML 诊断同步拒绝非有限值 |
| `scripts/direct-pilot/metadata_compat_test.py` | 更新 | 12 项离线单测，覆盖非有限值、错误 MIME、HTML 拒绝与零网络 |
| `scripts/direct-pilot/METADATA_COMPAT.md` | 更新 | 本说明、离线合成结果、音乐隔离结果与缺口 |
| `tests/unit/pilot-music-isolation.test.ts` | 新增 | 5 项离线测试，实证纯元数据零网络与旧 Resolver 网络隔离 |

## 3. 运行方式

```sh
# 离线单测（禁止写 pyc）
PYTHONDONTWRITEBYTECODE=1 python3 -B scripts/direct-pilot/metadata_compat_test.py

# 默认离线合成诊断：零网络，输出脱敏矩阵
PYTHONDONTWRITEBYTECODE=1 python3 -B scripts/direct-pilot/metadata_compat.py

# 紧凑单行 JSON
PYTHONDONTWRITEBYTECODE=1 python3 -B scripts/direct-pilot/metadata_compat.py --compact

# 复用接口回归
PYTHONDONTWRITEBYTECODE=1 python3 -B scripts/direct-pilot/real_vod_test.py

# 音乐纯元数据与隔离回归
npx vitest run tests/unit/pilot-music-isolation.test.ts tests/unit/pilot-music-metadata.test.ts --maxWorkers=1

# 类型检查与差异空白检查
npm run typecheck
```

`metadata_compat.py` 没有 `--run-live`、`--url` 或 `--proxy` 参数，传入会被参数解析拒绝；默认与唯一运行模式都是 `offline-synthetic`，不访问外网、代理、浏览器或媒体。

## 4. 复用 `real_vod` 与不放宽真实准入

`metadata_compat.py` 复用 `real_vod.py` 的以下接口：

- `real_vod.fetch_metadata_json`：通过 `_SyntheticOpener` 注入内存响应，执行真实准入函数，包括匿名 `GET`、`Accept: application/json`、拒绝重定向、响应体上限、播放清单拒绝、UTF-8 解码、严格有限 JSON 解析和 `list` 数组校验。`real_vod` 的 `parse_constant`/`parse_float` 会拒绝 `NaN`、`Infinity`、`-Infinity` 与溢出浮点 `1e999`，返回 `json_non_finite`。真实运行时使用的系统默认证书校验由 `real_vod._verified_opener` 负责，本工具强制使用内存 opener，不创建 TLS 连接。
- `real_vod._is_json_content_type`：真实准入使用的 JSON MIME 判定保持不变；测试断言函数对象未被替换，且对允许/拒绝 MIME 的结果未变。
- `real_vod._metadata_endpoint`、`real_vod.MAX_METADATA_BYTES`、`real_vod.MetadataRejected`：沿用合成基地址的端点构造、字节上限和错误阶段。
- `real_vod._empty_funnel`、`real_vod._evaluate_source`、`real_vod.CatalogModel`、`real_vod.ProviderSpec`：复用候选初筛与独立授权门禁，无授权证据时不返回候选、不选择探测、不访问媒体。

`metadata_compat.py` 不导入或调用 `real_browser`，不调用 `real_vod._verified_opener`，不创建真实 socket/urllib opener。单测在运行报告时将 `socket.getaddrinfo`、`socket.create_connection`、`urllib.request.urlopen`、`real_vod._verified_opener`、`real_vod._load_real_browser_probe` 全部替换为抛错陷阱，仍可完成全部 23 个内存校验，证明未走真实网络或浏览器路径。

**真实准入未放宽**：`real_vod.fetch_metadata_json` 对非 JSON MIME 仍在读取正文前抛出 `MetadataRejected("content_type_not_json", "json")`，因此错误 MIME 的非有限 JSON 仍先被 MIME 门禁拒绝；JSON MIME 下的非有限 JSON 被 `json_non_finite` 拒绝。`metadata_compat` 的诊断结果不会回流到 `real_vod.run_live`，不会把错误 MIME 的 JSON 加入 `selected_for_probe`，也不会绕过独立授权证据。`evaluate_candidate_gate` 在无授权证据时得到 `rows_authorization_pending=1`、`candidates_returned=0`；只有显式传入精确 URL 的独立证据时，`real_vod._evaluate_source` 本身才返回候选，本工具不提供该证据。

## 5. 诊断判定规则

### 5.1 MIME 分类

`mime_category` 是脱敏枚举，不保存原始响应头：

- `json`：`real_vod._is_json_content_type` 接受，即 `application/json`、`text/json` 或 `application/*+json`（大小写和分号参数不影响）。
- `html`：`text/html`、`application/xhtml+xml` 或 `+html`。
- `plain`：`text/plain`。
- `octet`：`application/octet-stream`。
- `xml`：`application/xml`、`text/xml` 或 `+xml`。
- `javascript`、`video`、`audio`、`other`、`missing`：其余固定分类；缺少 `Content-Type` 为 `missing`。

### 5.2 正文字符串分级

仅用于离线诊断，不改变准入：

- `playlist`：以 `#EXTM3U` 开头，直接按播放清单拒绝。
- `html`：去除空白/BOM 后以 `<` 开头并含 HTML 根/标签特征，或声明为 HTML MIME 且含 HTML 标签；HTML 内嵌 JSON 仍归为 `html`。
- `markup`：以 `<` 开头的非 HTML 标记文本（例如 XML），不是严格 JSON。
- `oversize`：超过本次 `max_bytes` 上限，不解析正文。
- `invalid_utf8`、`empty`、`invalid_json`、`text`：分别表示非法 UTF-8、空正文、以 JSON 起始字符开头但语法非法、非 JSON 普通文本。
- `non_finite_json`：正文使用 RFC 8259 不允许的裸 `NaN`/`Infinity`/`-Infinity`，或使用溢出为 ±inf 的浮点（如 `1e999`）；严格诊断标记 `strict_json=false`。`real_vod` 同样拒绝并返回 `json_non_finite`。
- `strict_json_maccms`：按严格 JSON 解析成功、所有数值有限且顶层为对象、`list` 为数组，`strict_json=true`、`maccms_list_shape=true`；允许 UTF-8 BOM，与 `real_vod` 的 `utf-8-sig` 解码一致。
- `strict_json_other`：严格 JSON 但缺少 MacCMS 的顶层对象/`list` 数组形状。

### 5.3 诊断码与准入门禁

| 诊断码 | 触发条件 | `admitted_by_real_vod` |
| --- | --- | --- |
| `strict_json_json_mime` | 有限严格 JSON MacCMS 载荷 + JSON MIME | `true` |
| `strict_json_wrong_mime` | 严格 JSON MacCMS 载荷 + 非 JSON MIME（含缺失） | `false`（仅诊断） |
| `strict_json_wrong_mime_shape_invalid` | 严格 JSON 但非 MacCMS `list` 形状 + 非 JSON MIME | `false`（仅诊断） |
| `html_rejected` | 正文为 HTML，无论 MIME 为 HTML 还是伪造 JSON | `false` |
| `non_json_wrong_mime` | 普通文本、XML 等非 JSON 正文 + 非 JSON MIME | `false` |
| `json_non_finite` | JSON MIME 下包含 `NaN`/`Infinity`/`-Infinity` 或溢出浮点 `1e999` 等非有限值 | `false` |
| `non_finite_json_wrong_mime` | 非有限 JSON 正文 + 非 JSON MIME（先被 MIME 门禁拒绝） | `false`（仅诊断） |
| `json_invalid`、`json_not_utf8`、`payload_shape_invalid`、`media_playlist_rejected`、`response_too_large` | 对应 `real_vod` 响应校验失败 | `false` |

所有结果固定包含 `diagnostic_only=true`、`real_admission_relaxed=false`、`media_probe_calls=0`、`network_requests=0`，以及内存响应关闭状态与内存 opener 调用次数。

## 6. 离线合成矩阵结果

本次 `build_offline_report()` 运行 23 个固定合成样例，共 3 个被 `real_vod` 准入、20 个被拒绝；`strict_json_wrong_mime_diagnosed=5`，`html_rejected=3`，`non_finite_json_diagnosed=5`，`network_requests=0`。

| 合成样例 `case_id` | MIME 分类 | 正文分类 | `real_vod` 结果 | 诊断码 | 准入 |
| --- | --- | --- | --- | --- | --- |
| `strict_json_application_json` | `json` | `strict_json_maccms` | `metadata_ok` | `strict_json_json_mime` | 是 |
| `strict_json_text_json` | `json` | `strict_json_maccms` | `metadata_ok` | `strict_json_json_mime` | 是 |
| `strict_json_vendor_json` | `json` | `strict_json_maccms` | `metadata_ok` | `strict_json_json_mime` | 是 |
| `strict_json_text_html_wrong_mime` | `html` | `strict_json_maccms` | `content_type_not_json` | `strict_json_wrong_mime` | 否 |
| `strict_json_plain_wrong_mime` | `plain` | `strict_json_maccms` | `content_type_not_json` | `strict_json_wrong_mime` | 否 |
| `strict_json_octet_wrong_mime` | `octet` | `strict_json_maccms` | `content_type_not_json` | `strict_json_wrong_mime` | 否 |
| `strict_json_x_json_wrong_mime` | `other` | `strict_json_maccms` | `content_type_not_json` | `strict_json_wrong_mime` | 否 |
| `strict_json_missing_mime` | `missing` | `strict_json_maccms` | `content_type_not_json` | `strict_json_wrong_mime` | 否 |
| `strict_json_wrong_mime_bad_shape` | `html` | `strict_json_other` | `content_type_not_json` | `strict_json_wrong_mime_shape_invalid` | 否 |
| `html_document_html_mime` | `html` | `html` | `content_type_not_json` | `html_rejected` | 否 |
| `html_document_json_mime` | `json` | `html` | `json_invalid` | `html_rejected` | 否 |
| `html_embedded_json_html_mime` | `html` | `html` | `content_type_not_json` | `html_rejected` | 否 |
| `playlist_json_mime` | `json` | `playlist` | `media_playlist_rejected` | `media_playlist_rejected` | 否 |
| `invalid_json_json_mime` | `json` | `json_invalid` | `json_invalid` | `json_invalid` | 否 |
| `trailing_data_json_mime` | `json` | `json_invalid` | `json_invalid` | `json_invalid` | 否 |
| `nan_json_mime` | `json` | `non_finite_json` | `json_non_finite` | `json_non_finite` | 否 |
| `infinity_json_mime` | `json` | `non_finite_json` | `json_non_finite` | `json_non_finite` | 否 |
| `negative_infinity_json_mime` | `json` | `non_finite_json` | `json_non_finite` | `json_non_finite` | 否 |
| `overflow_float_json_mime` | `json` | `non_finite_json` | `json_non_finite` | `json_non_finite` | 否 |
| `overflow_float_text_html_wrong_mime` | `html` | `non_finite_json` | `content_type_not_json` | `non_finite_json_wrong_mime` | 否 |
| `plain_text_wrong_mime` | `plain` | `text` | `content_type_not_json` | `non_json_wrong_mime` | 否 |
| `xml_markup_wrong_mime` | `xml` | `markup` | `content_type_not_json` | `non_json_wrong_mime` | 否 |
| `oversize_json_mime` | `json` | `oversize` | `response_too_large` | `response_too_large` | 否 |

报告不包含合成样例的原始正文、标题、媒体地址、主机名或响应头；单测显式断言输出中不出现 `://`、`.example`、样例标题或 HTML/正文片段。

## 7. 与 Worker 的只读对比

以下仅基于仓库源码静态读取，未访问远程 MyTV 或云配置：

| 项目 | Worker `src/worker/routes/vod.ts` | 本地 `real_vod.py` | 影响 |
| --- | --- | --- | --- |
| 请求方法 | `GET`，`redirect: "manual"` | 匿名 `GET`，专用无重定向处理器并校验最终 URL | 两者都不跟随跳转 |
| 响应大小与形状 | `readTextLimited(res, 3*1024*1024)` 后 `JSON.parse`，要求 `data.list` 为数组 | 同样 3 MiB 有界读取，要求对象且 `list` 为数组 | 大小与结构约束一致 |
| JSON MIME 门禁 | 代码中未单独检查 `Content-Type`，直接尝试解析正文 | 在读取正文前要求 JSON 类 MIME，否则 `content_type_not_json` | 错误 MIME 的严格 JSON 在 Worker 解析层可能可读，但在本地严格试点会被拒绝 |
| 出站网络栈 | Cloudflare Worker 运行时 | 本机 Python/系统信任链，禁用环境代理 | 不能把本机结果外推为 Worker 现场 |

本地 `real_vod.py` 本轮另修复非有限 JSON 值准入（返回 `json_non_finite`），Worker 源码未改。因此，本工具可以区分“严格 JSON 但 MIME 配错”与“HTML/非 JSON”，但**不改变 Worker 的策略，也不放宽本地 `real_vod` 的 MIME 门禁**。若未来考虑对错误 MIME 的严格 JSON 做兼容放行，须单独评审安全影响、MIME 嗅探边界、来源范围与线上验收，不属于本次 D4 的授权范围。

## 8. 音乐纯元数据与旧 Resolver 网络隔离实证

`tests/unit/pilot-music-isolation.test.ts` 5 项测试全部通过，覆盖：

1. **干净子进程网络陷阱**：在新 Node 进程中先替换 `node:http`、`node:https`、`node:http2`、`node:net`、`node:tls`、`node:dns`、`node:dns/promises`、`node:child_process` 的请求/解析/启动函数，以及全局 `fetch`、`WebSocket`、`XMLHttpRequest`，再导入并执行 `music-metadata.mjs` 的配置、开启、两条合成曲目查询、关闭拒绝和非法请求拒绝；陷阱触发 0 次。
2. **进程内零网络与私密配置隔离**：桩掉全局 `fetch`/`WebSocket`/`XMLHttpRequest`，在环境对象上为 `LX_RESOLVER_TOKEN`、`LX_RESOLVER_URL` 设置访问器，调用 `musicMetadataConfigFromEnv` 与全部查询；网络桩 0 次，私密配置访问器 0 次。导出仅含 8 个纯元数据符号，不含 `resolve`、`audioInfo`、`probe`、`postResolver`、`fetch` 等。
3. **源码能力边界**：`music-metadata.mjs` 仅有 `import { createHash } from "node:crypto";`，`process.*` 仅出现 `process.env`，无动态 `import()`、`require()`、`eval`、`new Function`，不含 HTTP/Socket/DNS/子进程/Resolver 路径规划或插件字段引用。
4. **旧 Resolver 显式探测边界**：使用临时目录与合成 MusicFree 插件（`media.aa.example` 保留示例域名）创建旧 Resolver，注入记录型 `fetchImpl` 并显式设置 `dnsLookup: null` 以避免任何 DNS 解析；创建 Resolver 和纯元数据查询期间注入 fetch 为 0，全局 `fetch` 为 0。只有显式调用旧 Resolver `/resolve` 时，注入 fetch 收到 1 次 `GET` 与 `Range: bytes=0-4095`，全局 `fetch` 仍为 0；随后再次执行纯元数据查询，注入 fetch 计数不变。
5. **旧 Resolver 探测入口对照**：只读核对当前 `services/lx-resolver/server.mjs` 仍存在 `verify` 默认 `true`、`probeStream`、`probeAudioSource` 以及 `/resolve`、`/audio-info` 路由；测试同时固定检查旧 Resolver 仍暴露 `/resolve` 与 `/audio-info` 路由，且 `music-metadata.mjs` 不引用这些模块、路径或函数。

旧 Resolver 自身的 `/resolve` 默认校验和 `/audio-info` 强制探测仍是其旧路径现状，本次未修改，也不构成其进入 `strict-direct` 的批准。

## 9. 验证结果

以下命令均只在本机执行，不访问真实网络：

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -B scripts/direct-pilot/metadata_compat_test.py
PYTHONDONTWRITEBYTECODE=1 python3 -B scripts/direct-pilot/real_vod_test.py
PYTHONDONTWRITEBYTECODE=1 python3 -B scripts/direct-pilot/metadata_compat.py --compact
npx vitest run tests/unit/pilot-music-isolation.test.ts tests/unit/pilot-music-metadata.test.ts --maxWorkers=1
npm run typecheck
```

实际结果：

- `metadata_compat_test.py`：12 项全部通过。覆盖离线报告零网络与脱敏、5 类错误 MIME 严格 JSON 仅诊断不准入、HTML 在 HTML/伪造 JSON MIME 下均拒绝、`NaN`/`Infinity`/`-Infinity`/`1e999` 非有限值拒绝与嵌套检查、错误 MIME 非有限值仍先被 MIME 门禁拒绝、有限浮点与 BOM 处理、`real_vod` MIME 判定与函数对象未变、候选门禁仍要求独立授权、响应关闭且不泄露正文、CLI 拒绝 live/url/proxy 参数、源码导入与调用边界。
- `real_vod_test.py`：36 项全部通过（既有 33 项 + 新增 3 项）。新增覆盖 `NaN`、`Infinity`、`-Infinity`、`1e999`、`-1e999`、嵌套非有限值、顶层非有限值、有限浮点边界，以及错误 MIME 下仍先返回 `content_type_not_json`。
- `metadata_compat.py --compact`：退出码 0，`mode=offline-synthetic`、`network_requests=0`、`real_vod_in_memory_checks=23`、`admitted_by_real_vod=3`，输出不含地址或正文。
- `pilot-music-isolation.test.ts` 与 `pilot-music-metadata.test.ts`：2 个测试文件、11 项测试全部通过（新增 5 项 + 既有 6 项）。
- `npm run typecheck`：通过。
- 六个新增/修改文件均通过 `git diff --no-index --check /dev/null <file>` 空白检查。

## 10. 缺口与未验证项

1. **没有真实网络与真实 MacCMS 诊断**：本次仅离线合成，不能据此认定 `VOD_DIAGNOSIS.md` 中 2 个真实 `content_type_not_json` 返回的具体是严格 JSON、HTML 还是其他非 JSON 正文；未按来源归因，也不把合成结果当作真实来源结论。
2. **真实准入未放宽**：`real_vod` 仍拒绝错误 MIME，并在本轮修复中拒绝 `NaN`/`Infinity`/`-Infinity`/`1e999` 等非有限 JSON 值。若未来要兼容错误 MIME 的严格 JSON，需要单独的策略评审、MIME 嗅探与安全影响评估、来源范围控制及授权网络验证；本次未做任何放行或生产修改。Worker 侧非有限值策略未改。
3. **HTML 识别仅用于诊断分类**：HTML 判定是离线诊断层的启发式分类，不参与准入决定；即便分类偏差，`real_vod` 仍按非 JSON MIME 或 JSON 解析失败拒绝，绝不因诊断而准入。
4. **不覆盖传输层与浏览器**：本工具不验证真实 DNS/TCP/TLS/代理/重定向/HTTP 错误栈，这些由既有 `real_vod_test.py` 与 `VOD_DIAGNOSIS.md` 覆盖；未启动真实 Chrome、未请求媒体、清单或分片，未验证 CORS、编码、首帧、拖动、预取、续签或断网。
5. **音乐隔离范围有限**：`pilot-music-isolation.test.ts` 只实证本地合成纯元数据模块零网络及其与旧 Resolver 探测路径隔离；未验证真实音乐来源、真实播放、旧 Resolver 修改或生产接线，也不代表音乐来源覆盖率或授权状态。
