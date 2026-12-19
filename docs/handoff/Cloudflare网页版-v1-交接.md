# 主会话交接：Cloudflare 直播 Web 应用 v1

> 本文件由侧会话整理。主会话应以此为目标，完成**第一个可用版本并实际部署到 Cloudflare**，不是只停在方案、代码或本地预览。

## 1. 用户已确认的目标

- 做一个在 Mac / Windows 浏览器里可用的直播 Web 应用，前端小 HTML/SPA，**鼠标操作**；
- 服务端和页面都放在 Cloudflare（Worker + Static Assets）；
- 第一阶段只做**直播**，但数据模型要预留 `live` / `vod`；
- 默认先使用现有的 [my-tv-0-已筛选.m3u](my-tv-0-已筛选.m3u)；
- 以后再加：点播搜索、播放、收藏等；收藏/偏好默认存浏览器本地；
- 增加管理员配置：管理员能**添加/禁用用户、重置密码、修改直播源**；
- 应用应是私人使用，避免链接泄露后被大量盗链消耗 Worker 请求；
- 最终要**推送至 Cloudflare** 并给出可访问地址与验证结果。

主会话请创建新的目标或任务树并开始执行。

## 2. 现有资产

工作目录：`/Users/bigcat/Documents/DeepSeekDSH`

- [my-tv-0-已筛选.m3u](my-tv-0-已筛选.m3u)：最终直播源，431 个频道、578 条线路、22 个分组、138 个主机，约 96 KB
  - 央视 1–17、CCTV-5+、CETV-1、CGTN 系列已覆盖
  - 主要省级卫视已覆盖
  - 所有线路都至少通过过一次本次实测；首选线路 426 个两次复测均通过
- [验证报告.md](验证报告.md)：直播源筛选和电视端验证的详细报告
- [final-stats.json](final-stats.json)：最终列表统计
- [validation-final2/url-results.json](validation-final2/url-results.json) 等：实测结果
- [cors-all-urls.json](cors-all-urls.json)：侧会话对本列表做的 CORS 检查结果
  - 431 个频道中约 327 个至少有一条线路首层响应允许 CORS；其余频道（含很多央视主频道）必须走代理
- 电视（192.168.31.20:34567）上已配置同一直播源，但本次 Cloudflare Web 应用**不需要改电视**，不要把电视当服务端。

候选直播源（管理员以后可添加）：

- FreeTV：`https://freetv.us.ci/live.m3u`
- 直播电视 zbds：`https://live.zbds.top/tv/iptv4.m3u`
- Guovin IPv4（当前网络可用镜像）：`https://ghproxy.net/https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/ipv4/result.m3u`
- 用户提到的资源仓库：https://github.com/youhunwl/TVAPP

## 3. 架构结论

使用**一个 Cloudflare Worker 工程**：

- Workers Static Assets：HTML/CSS/JS/本地 `hls.js`/初始频道目录
- Worker API：认证、管理、播放签名、流代理
- D1：用户、会话、源元数据、审计日志
- R2：保存用户上传的 M3U 文本 / 源版本快照（可选，但推荐；不要把大内容塞进 D1）
- Cron Triggers：可选，后续做源定时刷新/健康检查

不需要 VPS 或第二个服务。**纯静态 HTML 不够**：浏览器受 CORS、混合内容和 HLS 支持限制；用 Worker 做同源 HTTPS 流代理。

Cloudflare 约束（当前官方文档，2026-12）：

- Workers Free：100,000 请求/天、10 ms CPU/次、50 subrequests/request；HTTP 请求在客户端保持连接时无硬性 duration 上限，响应体无强制大小上限
- Workers Paid：$5/月起，含 10,000,000 请求/月、30,000,000 CPU ms/月，HTTP 请求默认 30 秒 CPU、最大 5 分钟；**无额外数据传输出口/带宽费**
- 请求数按 Worker 调用计费；静态资产请求免费且不限量
- 自定义端口需 compatibility date ≥ `2024-09-02`（`allow_custom_ports`）；本列表含 `:82`、`:8480`、`:9901` 等非标准端口
- 正式使用推荐 Workers Paid，并设置 spending limit；Free 也能先做 PoC

## 4. v1 范围

### 必须做

1. **认证**
   - 自建账号体系（D1）或等效的 Cloudflare 身份方案；第一位管理员用环境变量/一次性初始化码创建，不能有默认密码；
   - 登录、登出、`/api/me`；
   - 管理员可在 `/admin` 新建用户、启停用户、重置密码、改角色；
   - 普通用户不能进 `/admin`，所有管理 API 必须在 Worker 端校验 `role=admin`；
   - 至少保护全部 API；推荐整个站点登录后才能用。

2. **直播源管理**
   - 默认种子：把 `my-tv-0-已筛选.m3u` 导入初始源；
   - 管理员可新增直播源：远程 URL、文本粘贴或文件上传；
   - 可改名称、启用/禁用、优先级、设置默认；启用前解析校验并预览频道数；
   - 保存版本或至少可查看最近状态；
   - 解析 M3U/TXT（直播），前端目录不暴露真实上游 URL；
   - `vod` 类型与 adapter 字段预留在数据结构/UI 中，v1 可以不实现点播播放。

3. **直播播放页（鼠标操作）**
   - 频道分组、频道列表、搜索/过滤、点击播放；
   - 音量、静音、全屏；
   - 线路失败时可回退到同频道下一条线路（至少具备数据结构和基本重试）；
   - 收藏/偏好存 `localStorage`（按浏览器存储；注明 Mac/Windows 不同步）；是否加 IndexedDB 可选；
   - 播放用 `hls.js`，同时处理其他非 HLS 线路时先限制在浏览器可播格式或报清晰错误；
   - 同一频道有多个上游 URL 时，优先线路失败再试备用。

4. **视频代理**
   - 浏览器只访问 Worker 同源地址；
   - Worker 根据 `channelId/sourceVersion/line` 查真实上游地址，**不能接受任意 URL 的开放代理**；
   - HLS 重写必须覆盖：
     - 主/媒体播放列表
     - 非注释的分片/子清单 URI
     - `#EXT-X-KEY:URI=...`
     - `#EXT-X-MAP:URI=...`
     - `#EXT-X-MEDIA:URI=...`
     - `#EXT-X-I-FRAME-STREAM-INF:URI=...`
   - 正确解析相对路径和重定向后的真实 base URL；
   - 视频分片流式透传，不要整体读入内存；透传 Range/Content-Range/Content-Type 等必要头；
   - 上游需要时设置 UA/Referer 等头；
   - 代理 URL 使用 HMAC 签名 + 短过期时间；令牌包含 user/session/源版本等信息；子清单/分片由 Worker 进一步签名重写；
   - 密钥只放 Wrangler secret，不能提交到仓库。

5. **基础防滥用**
   - 未登录用户不能获取播放签名；
   - 每用户并发播放限制（v1 目标 1–2 路；可用 Durable Object/其他等效实现；若第一版做不到精确并发，也要有令牌签发限速、短有效期和全局日请求上限）；
   - 全局/个人请求预算或每日上限，超出时返回可读错误；提供管理员可改的开关或至少一个可立即关闭代理的配置；
   - 禁用用户、重置密码需撤销会话；旧签名最多几分钟内失效；
   - 可选但推荐：Cloudflare Access 作为 `/admin` 或整站的额外保护；Turnstile/WAF 防爆破和脚本滥用。

6. **部署**
   - 使用 Wrangler 配置 D1 migrations、Static Assets、secrets、可选 R2；
   - README 说明本地开发和部署；
   - 必须实际部署到 Cloudflare，返回最终 URL；
   - 若缺少 Cloudflare 账号授权/Account ID/域名，向用户询问并引导登录，不要伪造部署。
   - 建议绑定自定义域名；`*.workers.dev` 在中国大陆经常不可用。若暂无域名，先用 workers.dev 交付并明确风险与实测结果。

### 明确不做（v1）

- 不做点播搜索/播放（只预留模型/导航/类型）；
- 不做付费、广告、公开注册、公开分享；
- 不做视频上传存储、转码平台；
- 不做跨设备收藏同步（后续可用 D1 按 user_id 增加）。

## 5. 数据模型建议

- `users(id, username UNIQUE, password_hash, salt, role, disabled, created_at, updated_at, last_login_at)`
- `sessions(token_hash PRIMARY KEY, user_id, expires_at, created_at, user_agent?)`
- `sources(id, type, name, format/adapter, input_kind, remote_url?, enabled, priority, is_default, version, updated_by, updated_at, last_status)`
- `source_versions(id, source_id, r2_key, sha256, channel_count, url_count, created_at, created_by)`
- `audit_log(id, actor_id, action, target, detail, created_at)`
- 收藏、音量等仍在浏览器：`localStorage` 命名空间 + schema version；不要存 token 到 localStorage。

## 6. 安全要点

- 密码用随机盐 + PBKDF2/Argon2 等，不可明文；
- 会话 Cookie：HttpOnly + Secure + SameSite；CSRF 防护；登录限速；
- 不能有默认管理员密码；首个管理员通过一次性 secret/setup code；
- 修改/删除源要记录审计日志；禁止删除最后一个管理员；
- 源 URL 仅允许 http/https；要防 SSRF（内网、localhost、link-local、保留网段、Cloudflare 内部地址等应拒绝）；下载限制超时/大小；
- 不把上游 URL、管理员配置、任何 secret 放在前端静态资源里；
- 证书有效、redirect 不受信任；播放器错误不要泄露敏感信息；
- 公开的第三方直播源有版权/条款风险；仓库自身也标注仅个人学习、禁止商用。建议私人使用、必要时加 Cloudflare Access。

## 7. 请求量估算（用于提示与配额设计）

- 6 秒分片：约 1,200 次/小时/观看者
- 4 秒分片：约 1,800 次/小时/观看者
- 2 秒分片：约 3,600 次/小时/观看者
- 免费计划 100,000/天；付费 $5/月 10,000,000/月
- 正常自用可先免费，稳定后建议付费并设置 spending limit；防止公开泄露后刷量

## 8. 关键风险与 Go/No-Go 检查

1. **Cloudflare 出口能否访问上游**：必须先部署一个最小 Worker 测试 3 条流（例如 CCTV-1、CCTV-5、湖南卫视）。Cloudflare 出口 IP/地区可能被源站 403/限速，首页/列表可用不代表分片可用。
2. **大陆访问质量**：自定义域名优先；如只能用 workers.dev，要实测 Mac/Windows 所在网络是否可打开。
3. **Codec/容器**：浏览器 MSE 支持 H.264/AAC 较好；部分 H.265、AC3、MP2、非 HLS progressive TS 可能不能播放，需前端提示或后续 ffmpeg/转码，v1 不要假装全支持。
4. **源易失**：公开源会失效；管理员要能刷新/切换，播放要能回退线路。
5. **法律/条款**：私人自用，不要公开分享或商用；Cloudflare 可能对滥用限流/封禁。
6. **CPU 限制**：PBKDF2 密码哈希在 Free 10 ms CPU 可能不够，优先 Paid；部署后观察 Workers Logs 的 CPU/异常。

## 9. 验收清单（主会话必须实测）

- [ ] 部署后的 URL 可在浏览器打开，返回真实页面而非占位；
- [ ] 首位管理员可登录；错误密码被拒绝；未登录访问管理/播放 API 被拒绝；
- [ ] 管理员能新建用户、禁用用户；禁用后该用户不能继续使用有效会话；
- [ ] admin 角色校验在 Worker 端生效，不是仅隐藏 UI；
- [ ] 初始 431 频道源已加载；管理员能看到源配置、频道数、启用状态；
- [ ] 管理员能添加/切换/更新一个直播源并看到变化（至少能用文本或 URL 导入）；
- [ ] 普通用户能按分组/搜索找到频道，鼠标点击后实际播放；至少验证 3 个频道（建议 CCTV-1、CCTV-5、湖南卫视/海南卫视）的播放列表和分片经过 Worker；
- [ ] 未登录或签名过期、随意改 URL 参数无法当开放代理；
- [ ] 收藏刷新页面后还在；localStorage 清空会重置（明确预期）；
- [ ] 至少限制并发或请求速率 + 全局预算/关闭开关；
- [ ] Wrangler 重新部署可复现；secrets 未入库；
- [ ] 最终向用户汇报部署 URL、测试结果、已知限制和需要用户知道的管理员初始登录方式。
   - 管理员密码只通过安全方式/一次性信息给用户，不要写入仓库或公开日志。

## 10. 建议步骤

1. 检查 Cloudflare/Wrangler 授权并确认域名；如果缺失，请向用户索取/引导登录；
2. 先做最小 PoC：Static 页面 + Worker proxy，测 3 条 HLS；
3. 建 D1 schema 与 auth，再做直播源 CRUD、默认导入、token 签名、前端播放器；
4. 加收藏、搜索、并发限制/预算、审计；
5. 部署并完成验收清单，向用户报告。
