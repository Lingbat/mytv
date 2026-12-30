# MyTV 0.17.2 正式试点构建 UI 验收

[试点说明](README.md) · [本地集成夹具](APP_DEMO.md)

## 1. 范围与证据口径

- 验收对象是最新重建的 `dist/pages-pilot` 正式编译页面。先执行 `node scripts/build-pages.mjs --beta --direct-pilot` 重建独立试点，`formal_ui_qa.py` 本身不构建，只通过 Playwright 提供静态文件，并在运行前后核对构建哈希未变化。
- `src/worker/lib/direct-matrix.ts` 第 133 行标签已改为“v2 直连直播试点”，`source_version: pilot/r1` 与 `content_entry: live` 等四维键保持不变。
- 使用安装版真 Chrome（本次 `158.0.8127.108`，headless），复用 `app_demo.py` 的本地回环固定身份/业务 API 夹具与 Chrome 启动、证书固定方式；不加载、不注入旧的 `/__app_pilot_mount.js` 或 `app-integration.js`。
- **以下管理员接口均为同源 API 模拟，不代表真实 Worker/后端**：`GET /api/admin/pilot-config`、`GET /api/admin/pilot-matrix`、`POST /api/v2/playback/plans`。矩阵模拟响应由临时 esbuild 打包真实 `buildDirectMatrixPayload()` 与 `readDirectEgressSnapshot()` 后生成，不复制 Python 矩阵常量；计划拒绝模拟 `503 strict_direct_unavailable`。
- 严格限制为精确回环站点 Origin：其他 HTTP(S) 请求在路由层中止，WebSocket 统一关闭，`/p/`、`/sw.js` 和旧集成路径不转发；不加载外部媒体，也不播放真实媒体。
- 本次最新重建产物哈希：`index.html 3e68ef2f…`、`assets/app.js 1eeb41c6…`、`assets/direct-pilot.js 890c4c18…`、`_worker.js ec9cb8c5…`；运行期间未变化。

## 2. 运行

```sh
node scripts/build-pages.mjs --beta --direct-pilot
python3 -B scripts/direct-pilot/formal_ui_qa.py
```

脚本先检查 `dist/pages-pilot` 存在且 `assets/app.js` 末尾为正式直连导入，临时打包加载真实 TS 矩阵/egress 源码并校验结构，再执行真 Chrome 验收；通过时输出 JSON 证据，失败返回非零。

## 3. 本次核实结果

| 场景 | 模拟/动作 | 结果 |
| --- | --- | --- |
| 默认关闭 | 管理员身份；配置 404、矩阵 404 | `/live` 无直连控件，原播放器保留；`/admin` 无矩阵入口且矩阵调用 0 |
| 普通用户 | `role=user`；模拟接口拒绝 | 页面未探测试点接口，无直连控件/管理入口；直接调用模拟配置与矩阵均 `403 admin_required` |
| 管理员矩阵 | 配置 `{adminMatrix:true,live:null}`；点击 `#pilot-matrix-open` | 对话框实际打开，响应 `200` 由真实 TS 源码临时生成；DOM 40 行全 `unknown`，`pilot-r1` 5 行显示“v2 直连直播试点”，四维行键如 `pilot/r1\|live\|desktop-chrome\|mse-script-hls` |
| 控制面 egress | 真实 `readDirectEgressSnapshot()` 随矩阵 mock 返回 | `#pilot-matrix-egress` 唯一实例且可见，`data-egress-state=ready`、熔断闭合；显示“控制面观测（单实例）”“观测范围：仅单实例控制面处理器” |
| 未知媒体口径 | 检查 egress DOM 文案与属性 | 网络层为“未采集”，媒体请求与媒体字节均为“未知（未采集）”，明确不写成 0；plan/renew/stop 控制面计数器均为 0 |
| 直播知情同意 | 模拟 `live` 配置（保留域合成来源与摘要）；勾选前 | 同意框未勾选，开始按钮禁用，`plans` 调用 0；同意文案包含 IP 暴露与不会自动回退说明 |
| 计划拒绝 | 勾选同意后点击开始 | 仅发出 1 次带 CSRF 的 `POST /api/v2/playback/plans`；模拟 `503 strict_direct_unavailable` 后显示“直连播放失败…不会自动回退代理…”，重试按钮可用，无媒体请求 |
| SPA 离开 | 点击 `#nav-admin` 进入 `/admin` | 页面标记保留（未整页刷新），直连控件移除 0，`plans` 仍为 1，无续租/回退请求 |
| 控制台与隔离 | 全场景观察 | 页面错误 0、CSP 违规 0、意外控制台错误 0；原始控制台错误仅来自模拟 HTTP 404/403/503 的网络日志；无活跃 Service Worker，非回环/非站点/WebSocket/代理/旧挂载计数均为 0 |

说明：`consoleWarnings=1` 来自 Playwright `service_workers="block"` 阻止注册 Service Worker，不是业务错误。所有结果只证明正式编译前端的交互与隔离，不能作为真实后端、真实直播或上线验收。

## 4. 未覆盖与缺口

- 未验证真实 Worker 路由、D1 迁移、真实登录/CSRF 或真实上游探针；配置、矩阵与计划拒绝仍为同源 API 模拟。
- 未验证 Cloudflare Pages 绑定、部署后资源、真实媒体播放/零中转计量及移动真机；这些需在获准环境单独验收。
