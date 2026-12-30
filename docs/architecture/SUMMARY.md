# MYTV-SAD-001 契约摘要与任务书锚点

| 项 | 值 |
| --- | --- |
| 用途 | 子任务书与开发者的**唯一起点**。读完本文（约 5 分钟）即可开工，不需要先通读四份基线文档 |
| 权威性 | 本文只是索引与约束提炼。与 [README](README.md) · [contracts](contracts.md) · [operations](operations.md) · [roadmap](roadmap.md) 冲突时以四份文档为准，并在同一 PR 修正本文 |
| 锚点基准 | 行号对应 `dev 5785918` 加 0.17.0 工作包 A 基线。行号漂移时以章节标题或符号名为准 |
| 维护规则 | 改动数据路径、权限、契约形状或阶段门禁的 PR 必须同步更新本文对应条目 |

任务书编写规则：**只给本文的章节锚点和代码的 `文件:行号`，不复制架构正文，不让子智能体自行通读全文。** 指定参考测试时写明文件与 `describe`/`it` 范围。

## 1. 不可协商的约束

| # | 约束 | 依据 |
| --- | --- | --- |
| N1 | 判定一条路径是否"直连"只看**谁发起上游请求、响应体经谁送达终端**，不看是否返回了 URL | README §2（`README.md:43-55`） |
| N2 | `strict-direct` 下，MyTV 云端（Worker、Bridge、ECS、后台任务、插件）不得对媒体类资源发 HEAD/GET/Range/预热/转码/改写/缓存/中继；"媒体类"含清单、分片、初始化片段、密钥、媒体字幕、整文件、媒体重定向及其 HEAD 与 CORS 预检 | operations（`operations.md:30`），contracts §1 末段（`contracts.md:18`） |
| N3 | v2 不接受 `legacy-proxy`。任何故障、超时、旧 SW、版本协商失败都**不能自动回到 `/p/` 或云端探测** | contracts（`contracts.md:20`），ADR-06（`README.md:178`） |
| N4 | 账号隔离、来源授权、私密性不可交换；客户端能解码也不等于可下发服务端凭据 | README §1.2（`README.md:36-41`） |
| N5 | v2 独立新增、默认关闭、不改 v1 默认行为；每个 PR 可单独撤销 | roadmap §3 末段（`roadmap.md:51`） |
| N6 | 未经用户明确授权：不推送/合并 `main`，不改 A 站/A D1，不部署 B，不从仓库根目录 `wrangler pages deploy` | `AGENTS.md`「分支与发布边界」 |
| N7 | 公开仓库：不提交密钥、Cookie、真实地址、真实服务 ID、真实用户数据；示例一律用 `.example` | `AGENTS.md`「公开仓库与敏感信息」 |

## 2. 术语与分类口径

| 术语 | 含义 | 锚点 |
| --- | --- | --- |
| `strict-direct` | 目标默认策略：云端只做授权与解析，返回短期播放参数；媒体由终端直连来源 | `operations.md:30` |
| `legacy-proxy` | 迁移期例外：旧路由签发 `/p/<token>`，由 Worker 取上游并转发；需独立开关、灰度组、预算、监控与退出条件 | `operations.md:31`，`contracts.md:20` |
| v1 `PlaybackPlan` | 现行内部类型与投影，服务 `/api/play` 与 `/p/`；v2 不得复用同名类型 | `src/worker/lib/media-contract.ts:41-49` |
| v2 `PlaybackPlanV2` | 四个判别分支：`web-direct` / `native-direct` / `official-player` / `unsupported` | `contracts.md:72-130` |
| `UnsupportedReason` | 11 种不支持原因；`unsupported` 响应不含地址、不分配租约 | `contracts.md:100-111` |
| 租约 `LeaseV2` | 绑定账号、会话、设备、来源修订、作用域、私密授权；换代原子递增 | `contracts.md:84-98`，§5（`contracts.md:210-239`） |
| `mediaOrigins` | 本次计划允许的精确 HTTPS Origin 集合，须含入口 Origin；未批准重定向与子资源须阻断 | `contracts.md:133` |
| L0–L4 | 从现状到退出旧代理的五个阶段及各自退出规则 | `roadmap.md:53-61` |

## 3. 现状与目标的边界（避免误判"已实现"）

| 能力 | 现状（已实现） | 目标（未实现） |
| --- | --- | --- |
| 播放授权 | v1 租约 `claimPlaybackLease`（`src/worker/routes/playback.ts:83`）、token 签发与校验（`src/worker/lib/token.ts:301,430`） | v2 租约续租/停止路由（`contracts.md:191-193`） |
| 媒体传输 | `/p/` 由 Worker 挂载并代理（`src/worker/index.ts:102`，`src/worker/routes/proxy.ts:221`） | 终端直连，云端零媒体请求 |
| Provider 能力 | `ProviderCapability` / `providerOperations`（`src/worker/lib/media-contract.ts:19-39`，操作名为 `play`） | v2 `ProviderDescriptor` 独立类型，操作名为 `resolve`（`contracts.md:22-71`） |
| 来源直连 | 仅 HGhub `resolve` 返回 `mode: "direct"` | 各频道逐项试点 |

## 4. v2 契约速查

- 路由：`POST /api/v2/playback/plans`、`.../leases/renew`、`.../leases/stop`；仅 POST、需会话 + CSRF、`Cache-Control: no-store`（`contracts.md:187-197`）。
- 错误码与 HTTP 映射：`contracts.md:199-208`；错误体形状见该节末段。
- 租约时序五步（申请、签发、启动、续租、结束）与 `requestId` 幂等：`contracts.md:210-218`；状态机图紧随其后。
- 缓存与观测边界（什么可进 SW/CDN、什么必须 no-store、日志禁止字段）：`contracts.md:241-249`。
- 验收向量 C01–C11：`contracts.md:251-265`。
- 终端选择与四频道体验：README §4（`README.md:119-152`）。

## 5. 阶段与放行

| 阶段 | 放行证据 | 锚点 |
| --- | --- | --- |
| 0.17.0 基础 | 流量清单、能力探测、v2 结构与模拟适配；v1 回归通过；v2 负例不回落代理；默认行为不变 | `roadmap.md:30` |
| 0.17.1 直连试点 | 每组可单独关闭；成功/失败/拖动/预取/续签/断网/退后台均可核对云端零媒体请求 | `roadmap.md:31` |
| 工作包 A–E | 定义与交付证据 | `roadmap.md:41-49` |
| L1–L4 | 开关、行为、退出规则 | `roadmap.md:57-61` |
| AT-01–07 | 需求到最小回归集 | `roadmap.md:76-86` |
| 零云媒体流量验收五步 | operations（`operations.md:76-82`） | |

## 6. 工程约定

- 验证命令以 `AGENTS.md`「验证」为准；前端/Worker 改动至少跑 `npm run typecheck`、`npm test -- --maxWorkers=3`、`git diff --check`。
- 并行子任务使用独立工作树与分支，**写入范围不得重叠**；通用播放路由（`playback.ts`、`proxy.ts`）同一时间只允许一个任务修改（`roadmap.md:51`）。
- 测试约定：Worker 侧 mock `safe-fetch` 的写法见 §8 参考测试；Go 用 `httptest`；所有域名用 `.example`；不访问真实网络。
- 子智能体模型与派发规则以主会话当前约定为准，本文不记录。

## 7. L0 现状基线（工作包 A 产出，2026-12-29）

三份矩阵位于 `docs/architecture/baseline/`：

| 文件 | 范围 | 关键结论 |
| --- | --- | --- |
| `baseline/A1-worker-media-egress.md` | Worker 云端出站 | `legacy-proxy` 5 条、`cloud-probe` 4 条；`/p/` 透传分片/Range/HEAD，`.jpg` 伪装 TS 剥离 |
| `baseline/A2-ecs-media-egress.md` | LX Resolver / Bridge / HGhub Go | 无中继；`resolve` 默认 `verify=true` 对直链做 Range 采样；插件沙箱响应体不分类型 |
| `baseline/A3-client-media-paths.md` | 浏览器侧 / SW | `legacy-proxy` 13 条；SW 未发现违约缓存分支；CSP `media-src 'self' blob:` 与跨源直连矛盾 |

每条 `legacy-proxy` / `cloud-probe` 行都有对应的 `tests/unit/baseline-a{1,2,3}-*.test.ts` 用例固定当前行为，迁移时按文档「测试映射」翻转。

## 8. 参考测试索引（任务书按此指定范围）

| 文件 | 范围 | 示范内容 |
| --- | --- | --- |
| `tests/unit/media-contract.test.ts` | 全文（67 行） | v1 `PlaybackPlan` 投影与能力推导；v2 测试应与之并列而非修改 |
| `tests/unit/hpp-playback.test.ts` | `280-417` | 签发接口的登录/CSRF/主机/格式校验与不泄露上游 URL |
| `tests/unit/hpp-playback.test.ts` | `651-670` | 租约与每日额度、429 |
| `tests/unit/vod-private-grant.test.ts` | `201-388` | 私密授权撤销使旧令牌失效；真实 grants 表 |
| `tests/unit/safe-fetch.test.ts` | `61-147` | fail-closed DNS/SSRF；mock DoH 的写法 |
| `tests/unit/vod-check.test.ts` | `1-40` | `vi.mock("../../src/worker/lib/safe-fetch")` 的标准写法 |
| `tests/unit/baseline-a1-legacy-proxy.test.ts` | 全文 | 用 mock 固定"当前确实出站"的反例写法 |
| `tests/unit/baseline-a2-resolver.test.ts` | 全文 | 注入 `fetchImpl` 固定 Resolver 出站 |
| `tests/unit/baseline-a3-sw.test.ts` | 全文 | 用 `runInNewContext` 驱动 `public/sw.js` |
| `services/hghub/media_baseline_test.go` | 全文 | `httptest` 固定 Go 侧出站 |

## 9. 任务书模板

```text
目标与范围（一句话 + 明确的写入文件范围）
工作树与分支
必读锚点：本文 §N；代码 文件:行号（≤ 6 处）
参考测试：文件 + 行号范围 + 要模仿的点
已有决定与禁止事项（引用 §1 编号）
测试命令与验收标准
返回格式：分支/提交、文件列表、测试输出摘要、未验证项、待主控决策
```
