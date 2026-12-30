# MyTV 0.17.2 正式编译试点端到端链路

[试点说明](README.md) · [正式后端桥接](FORMAL_SERVER.md) · [正式页面 UI 验收](FORMAL_UI.md) · [旧 real C3 链路](REAL_CHAIN.md)

## 1. 结论

- G3 完成 `formal_chain.py`、`formal_chain_test.py`、`FORMAL_CHAIN.md` 三个文件，未改默认构建、`public/`、旧 `/api/play` 与 `/p/` 业务，未提交、推送或部署。
- 离线回环回归 **40/40 通过**。
- 按本任务授权，在临时目录以 `git archive d50d92a` 导出干净源码、链接 `node_modules`、仅在该目录构建 `--beta --direct-pilot`，复制 G2 当前 `formal_server.mjs` 与本任务 `formal_chain.py` 后完成真实联调；没有使用或改写共享 `dist/pages-pilot` 中混入 G4 采集改动的产物。
- 临时干净产物上，G2 后端测试 **6/6 通过**；G3 五条真 Chrome 串行实测 **5/5 `ok`**，退出码 0，产物指纹运行前后一致。
- 本次结果为单次 8 秒、桌面无头真实 Chrome、本地隔离控制面/临时 D1 证据；不替代生产 Cloudflare Pages/D1 现场验收、真实线上登录或六层网络侧零流量监测。

## 2. 范围、隔离与合成会话

- 固定 `pilot / r1 / general`、`live`、`mse`、`hls`，仅处理五个既有预登记条目：`cgtn`、`cgtn_documentary`、`zhejiang_tv`、`zhejiang_intl`、`zhijiang_doc`。
- 每条串行启动独立 `formal_server.mjs <itemId>`、独立回环 HTTP 站点与全新真实 Chrome 上下文；首行 `{port,cookie,csrf}` 仅从进程管道读入内存，不打印、不进入页面或报告。
- `formal_server.mjs` 读取临时目录的正式编译 `dist/pages-pilot/_worker.js`，用 Miniflare 运行全部迁移和临时真实 D1，并创建合成管理员会话。
- **合成会话不等于线上登录**：临时 D1 中的 `formal-pilot-admin` 与随机本地会话只用于本地隔离联调，不代表真实账号、线上登录、真实权限或授权撤销。
- Python 站点只托管正式编译静态资源与正式 CSP 基线，全部 `/api/`（含查询参数）受控转发给 `formal_server.mjs`，不 mock API，不向页面暴露 `_worker.js`、`_headers`、`/__pilot_counts*` 或 `/sw.js`。
- 真实 Chrome 固定 `ignore_https_errors=False`、`service_workers="block"`、`bypass_csp=False`、`--no-proxy-server`、`--dns-prefetch-disable`、精确 `--host-resolver-rules` 公网 IP 固定；不跟随重定向，不携带媒体凭据。

## 3. G8 修正

### 3.1 正式回环 Cookie 语义

- 依据 `src/worker/lib/http.ts`，HTTP 回环会话 Cookie 为 `Path=/; HttpOnly; SameSite=Lax`（HTTP 下无 `Secure`）。Python 不再向页面响应强行写入 `/api/` Cookie，也不再改写后端响应中的 `Set-Cookie`。
- 浏览器上下文安装来自 `formal_server.mjs` 管道首行的合成会话，属性固定为 `Path=/`、`HttpOnly`、`SameSite=Lax`、`Secure=false`；`scope` 明确记录 `syntheticSession=true`、`onlineLogin=false`。
- 同站页面、同站静态资源与 `/api/` 请求按浏览器真实路径规则携带该 Cookie；跨站媒体 Origin 不携带该 Cookie，且媒体请求阶段禁止出现 Cookie/Authorization/Proxy-Authorization。
- 回归覆盖：本地页面与静态响应无 `Set-Cookie`；后端 `Set-Cookie` 原样透传；Cookie 路径/属性/发送范围与同站静态、跨站媒体区分。

### 3.2 媒体发包前禁止头部

- 在 CDP `Fetch.requestPaused` 实际 `Fetch.continueRequest` 之前，除既有凭据头外，额外拒绝媒体请求中的 `X-CSRF-Token` 与 `Referer`；同时覆盖 Cookie、Authorization、Proxy-Authorization。
- 被拒绝的媒体请求在 `media_ledger` 记为 `credentials_forbidden`，不调用 `continueRequest`，不产生网络发包；报告单独记录 `forbidden_header_attempts` 与头部名计数（不记录值）。
- 页面响应固定下发 `Referrer-Policy: no-referrer`，因此正式播放器访问媒体 Origin 时不会自动携带 Referer；同站 API 仍按正式客户端携带 CSRF。
- 负例回归覆盖：媒体请求出现 `X-CSRF-Token` 或 `Referer` 均被分类为 `credentials_forbidden`；同站 `/api/v2/playback/plans` 携带这些头仍正常转发。

### 3.3 稳定产物指纹

- 指纹清单包含：`scripts/direct-pilot/formal_server.mjs`、`migrations/*.sql` 全部 19 个迁移、`dist/pages-pilot` 全部 85 个文件。
- 对按路径排序的清单计算规范化 JSON 的 SHA-256，作为 `scope.artifactFingerprint`；同时输出 `scope.artifactFiles` 全量路径哈希与 `scope.artifactCounts`。
- 运行前、每条之前和每条之后重新计算；任一文件变化即把结果标为 `artifact_changed_during_run` 并拒绝通过结论。
- 本次临时干净产物指纹：`9098d5a8ac74e8dae62391c21fe98c4f622530cd70958ceab680dc5ff4fca1c5`。
- 关键文件哈希：
  - `scripts/direct-pilot/formal_server.mjs`: `ca865b8f9141fc3692d5720dd00c809b4bd396dafd94d45570ce9a57f8920a0a`
  - `dist/pages-pilot/_worker.js`: `ec9cb8c5fa0ab80736b4e160860a70584b4d63cff69899712c5fdc76c87ce611`
  - `dist/pages-pilot/_headers`: `ab63e450229ad22bccac6cfec1ba6450889f02a449efd3a5d444745f18caf3e0`
  - `dist/pages-pilot/index.html`: `3e68ef2fc38431c66bb9db9d73907cd320fe76040bfd35787844de647bd2b9ee`
  - `dist/pages-pilot/assets/app.js`: `1eeb41c64763bc5bd6daa754507aefe04b0b663c1eae19811c3ceea08dfeee7f`
  - `dist/pages-pilot/assets/direct-pilot.js`: `890c4c183c101d286d293249df15a277572276e0ff6d507b97672c41bdd5e4b6`
  - `dist/pages-pilot/assets/vendor/hls.min.js`: `99a4302fc2142d36c221ab34a88a0804efe1f4670b4420da8e2a712f4f77d85a`

## 4. 回环协议与验收门槛

### 4.1 静态、CSP 与路由

- 静态读取临时干净 `dist/pages-pilot`；正式 SPA 路径返回 `index.html`，静态资源逐文件读取，禁止目录穿越、点文件、`_worker.js`、`_headers`、`_routes.json` 与 `sw.js`。
- CSP 读取正式构建 `_headers` 的唯一策略，保留指令集；**分别校验** `media-src` 与 `connect-src` 都显式包含当前条目精确 HTTPS Origin，缺任一失败，不取并集补齐。拒绝通配符和 `https:`/`http:` 等方案通配符，并把这两条指令收窄为当前单源。
- `/api/` 全部路径、方法、查询转发给正式后端；保持 `Host`、`Origin`、`Cookie`、`X-CSRF-Token`，并附加 `x-pilot-origin=<页面回环 Origin>`。
- `/p`、`/p/*` 在 Python 层直接返回 `410 legacy_proxy_disabled`，浏览器侧同时在发包前拒绝；`/sw.js` 返回 `404`；`__pilot_counts` 不暴露给页面，计数仅由 Python 直连后端读取。
- 正式页面目录懒加载的第三方图片/字体/样式在 CDP 请求阶段直接阻断并单独计数，不进入媒体账本、不产生外联；当前正式页面每项阻断 33 个跨站 logo 图片请求。

### 4.2 真实 UI 与门槛

- 通过正式编译页面 `/live` 的真实控件完成：初始同意框未勾选、开始按钮禁用、计划调用 0 → 真实勾选同意 → 点击“开始直连” → 观察 8 秒 → 点击“停止直连” → 等待“已确认释放租约”。
- 每条必须同时满足：
  - 首帧出现；稳态媒体时间增量与首帧后的有效观察窗口均 `>= 4.8s`；实发媒体请求 `> 0`；无致命播放错误、无媒体 CORS/策略拒绝。
  - 媒体链路无 query、无编码 query、无重定向、无跨源；固定公网 IP 命中、失配 0；无媒体凭据及 `X-CSRF-Token`/`Referer`。
  - 计划与停租均真实转发、带 Cookie/CSRF/同源 Origin；停租租约与计划租约一致；停租后 renew 被拒绝。
  - 点击停租后恢复原播放器且 `paused=true`，从 8 秒快照到停租、550ms 间隔及 400ms 观察窗口结束，媒体实发增量为 0。
  - 正式后端 `GET /__pilot_counts` 运行前后均为 0；匿名 plans、缺 CSRF、跨站 Origin 均被拒绝且响应脱敏；`/p/`、计数端点、`/sw.js` 均不可达。
  - 管理员配置来自真实 `/api/admin/pilot-config`：`adminMatrix=true`，`live` 的条目、Origin 与 URL 摘要均匹配；`/api/me` 为合成管理员且 CSRF 与会话匹配。
  - Service Worker 无 controller、注册数 0；正式页面无 page error、无播放期 CSP 违规。

## 5. 本次真实联调结果

临时目录流程：

```sh
TMP=$(mktemp -d /private/tmp/mytv-formal-g3.XXXXXX)
git archive d50d92a | tar -x -C "$TMP"
ln -s "$PWD/node_modules" "$TMP/node_modules"
cp scripts/direct-pilot/formal_chain.py scripts/direct-pilot/formal_server.mjs "$TMP/scripts/direct-pilot/"
(cd "$TMP" && node scripts/build-pages.mjs --beta --direct-pilot)
(cd "$TMP" && python3 -B scripts/direct-pilot/formal_chain.py)
```

五条串行结果（每条 8 秒，桌面无头真实 Chrome）：

| 条目 | 状态/原因 | 首帧 ms | 稳态 s | 有效窗口 s | 进度增量 | 实发 | manifest/variant/segment | Node 初/末 | quiet 8s→final | 停租/暂停 | CSP | Cookie | 禁止头部 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- | --- | ---: |
| `cgtn` | `ok / formal_chain_playback_sustained` | 1277 | 5.085 | 6.728 | 54 | 3 | 1 / 0 / 2 | 0 / 0 | 3→3（0） | True / True | True | `/` / `Lax` / 未到媒体 | 0 |
| `cgtn_documentary` | `ok / formal_chain_playback_sustained` | 1109 | 6.671 | 6.897 | 68 | 10 | 1 / 3 / 6 | 0 / 0 | 10→10（0） | True / True | True | `/` / `Lax` / 未到媒体 | 0 |
| `zhejiang_tv` | `ok / formal_chain_playback_sustained` | 1424 | 6.357 | 6.582 | 66 | 4 | 1 / 0 / 3 | 0 / 0 | 4→4（0） | True / True | True | `/` / `Lax` / 未到媒体 | 0 |
| `zhejiang_intl` | `ok / formal_chain_playback_sustained` | 1028 | 6.748 | 6.977 | 70 | 4 | 1 / 0 / 3 | 0 / 0 | 4→4（0） | True / True | True | `/` / `Lax` / 未到媒体 | 0 |
| `zhijiang_doc` | `ok / formal_chain_playback_sustained` | 913 | 6.861 | 7.092 | 70 | 4 | 1 / 0 / 3 | 0 / 0 | 4→4（0） | True / True | True | `/` / `Lax` / 未到媒体 | 0 |

汇总与共同证据：

- 5/5 通过，`failed=0`；媒体实发合计 25（manifest 5、variant 3、segment 17），`blocked=0`、`failed=0`、`cors_rejected=0`；固定 IP 校验命中 25、失配 0；重定向/query/跨源媒体/凭据头均为 0。
- 每条计划成功 1 次、停租成功 1 次且租约一致；停租后 renew 返回 403；匿名 plan 401、缺 CSRF 403、跨站 Origin 403（v2 统一归一化为 `csrf_invalid`），负例响应均脱敏。
- 每条 `/api/admin/pilot-config` 来自真实编译 Worker：`adminMatrix=true`，条目、媒体 Origin 与 URL 摘要匹配；`/api/me` 为合成管理员且 CSRF 匹配。
- 每条 Cookie 为 `Path=/`、`HttpOnly`、`SameSite=Lax`、未发送到媒体 Origin；同站根、静态与 `/api/` 均按正式路径规则携带。浏览器内部按真实路径行为发送同站静态 Cookie；跨站媒体未携带 Cookie。
- 每条 UI 同意框初始未勾选、开始按钮禁用、同意前计划数 0；真实勾选后开始成功；停租文本确认释放租约并恢复暂停播放器。
- 每条 Node 计数初末均为 0；quiet 全窗口实发增量 0；Service Worker controller=false、registrations=0；页面错误 0、播放期 CSP 违规 0。
- 每条正式页面目录的 33 个第三方图标请求被 CDP 发包前阻断（`third_party_blocked.image=33`），未产生外联，也未进入媒体账本；`console_errors=34` 为这些阻断及 Service Worker 禁用的控制台噪声，无 page error。

## 6. 运行与回归命令

```sh
# G3 离线回归（仅 127.0.0.1 回环，不启动 Chrome、不访问外网；沙箱需允许绑定回环端口）
python3 -B scripts/direct-pilot/formal_chain_test.py

# 仅列出固定五个条目与范围
python3 -B scripts/direct-pilot/formal_chain.py --list

# G2 后端测试（在相同干净临时目录运行；普通用户测试由 G2 单独负责）
(cd "$TMP" && node --test scripts/direct-pilot/formal_server_test.mjs)

# G3 真实链路（需使用确认过的干净同源产物与网络/Chrome 权限）
python3 -B scripts/direct-pilot/formal_chain.py
```

本次离线回归覆盖的 G8 负例包括：仅缺 `media-src` 单源、仅缺 `connect-src` 单源、`https:` 方案通配符、重复 CSP、额外 Origin；媒体请求含 `X-CSRF-Token`/`Referer`/Cookie/Authorization 均拒绝；同站 API 携带 CSRF/Referer 仍放行；后端 `Set-Cookie` 原样透传；同站静态 Cookie 与跨站媒体无 Cookie；正式服务脚本、19 个迁移与 85 个构建静态资产任一变化均改变指纹并触发运行中拒绝。

## 7. 缺口与未验证项

- 仅验证桌面无头真实 Chrome、当前时间窗、五个固定条目各一次 8 秒；未验证 Safari/iOS、Android Chrome、PWA 独立窗口、原生客户端、切网、后台恢复、24 小时稳定性、DRM、字幕/多音轨或签名 URL。
- 合成管理员只验证本地临时 D1 与正式编译 Worker 路径，不代表真实线上登录、账号权限、撤销、跨账号隔离或 B 站真实绑定。
- 本地隔离和 `formal_server` 出站阻断不等于生产网络侧六层零中转监测；未改生产 Worker/ECS/Pages/D1，未做线上部署或现场验收。
- 正式页面第三方 logo 图片在 CDP 层阻断并计数，未外联；媒体账本只统计选中媒体 Origin 请求。
- 临时目录构建产物与本次报告文件位于 `/private/tmp`，不进入仓库；共享工作区的 `dist/pages-pilot` 仍保持 G4 并行改动状态，未由本任务覆盖。
