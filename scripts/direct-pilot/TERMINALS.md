# MyTV 0.17.2 D3 终端验收

本文记录 0.17.2 D3 的本地隔离终端验收脚本、运行结果、能力矩阵和未验证边界。目标对应路线图 R5/R6 与 AT-06：窄屏移动终端、桌面键盘、PWA/独立窗口，以及 Safari 和 Android 真机条件核对。脚本只接受已安装 Google Chrome，禁止将 Playwright bundled Chromium 计作 Chrome。

## 1. 范围与安全边界

- 只使用 `dev` 工作树中的本地隔离夹具与合成媒体；不连接生产环境，不提交、推送、合并或部署。
- 不读取或修改账号、Cookie、D1 备份、私密来源配置或系统设置；不下载浏览器、驱动、插件或媒体。
- 媒体仅来自本次运行生成的 `127.0.0.1` 临时 HTTPS 夹具（WAV、合成 HLS 与合成密钥），保持匿名；不请求任何外部媒体或第三方正文。
- 临时回环证书通过 Chrome 的 `--ignore-certificate-errors-spki-list` **精确 SPKI 白名单**信任。脚本不传 `--ignore-certificate-errors`，浏览器上下文不设置 `ignore_https_errors=True`，不会关闭外部证书校验。
- 不启用云端代理或探测，不伪造请求头，不绕过授权。测试页 CSP、Cookie 作用域、陷阱 Origin 和媒体账本均复用 `demo.py`/`media.py`/`qa.py` 的既有隔离机制。
- 本次只新增：
  - `scripts/direct-pilot/terminal_qa.py`
  - `scripts/direct-pilot/TERMINALS.md`

## 2. 运行方式

```sh
python3 scripts/direct-pilot/terminal_qa.py
```

脚本复用：

- `demo.py`：隔离演示后端、上下文安装、面板挂载、清理与依赖检查；
- `panel_test.py`：面板状态读取、等待、布局溢出检查、点击/播放断言；
- `media.py`/`qa.py`：临时三 Origin HTTPS 夹具、合成媒体、浏览器请求跟踪、账本与出站计数。

脚本在当前环境需要能够启动已安装的 Google Chrome 和 `adb`。如果沙箱阻止本地子进程或 `adb` 守护进程，脚本会把对应检查报告为失败或 `unknown`，不会把查询失败当作数值 0。

### 2.1 Chrome 来源约束

- `terminal_qa.py` 只接受已安装 Google Chrome：显式传入的 Google Chrome 路径、系统 Google Chrome 路径，或 Playwright 的已安装 `chrome` channel。
- 无头移动模拟与桌面键盘已移除 Playwright bundled Chromium 的 `{}` 回退。`--app` PWA 窗口也不再读取 `playwright.chromium.executable_path`，只使用已安装 Google Chrome 可执行文件。
- 如果本机缺少已安装 Chrome 或启动失败，脚本以 `chrome_unavailable` / `chrome_unavailable_for_app_window` 明确失败，不执行 bundled Chromium，也不会产生 Chrome 通过项。
- 结果输出会标注实际来源与版本，例如 `BROWSER Chrome: mobileSource=system-chrome mobileVersion=... keyboardSource=system-chrome pwaSource=system-chrome pwaVersion=... bundledFallback=disabled`，并单列检查“Chrome来源为已安装二进制而非bundled Chromium”。
- 本次回归三处表面均使用 `system-chrome`，版本为 `158.0.8127.108`，`bundledFallback=False`。

## 3. 验收项（本次全部通过）

本次本地隔离运行结果为 **35/35 PASS**。

### 3.1 移动浏览器模拟（12 项）

使用已安装 Google Chrome 的移动上下文：`390x844`、`is_mobile=True`、`has_touch=True`、`device_scale_factor=2`、`service_workers=block`。这是 Chrome 的浏览器移动模拟，不是 iOS Safari 或 Android 真机，也不使用 bundled Chromium。

- 设备信号：`navigator.maxTouchPoints=1`、`pointer: coarse`、`hover: none`、视口 `390x844`。
- 390/360/320 三档视口：控制面板无横向溢出，面板宽度分别为 342/312/272 CSS px。
- 面板 21 个可见按钮/输入控件触控目标均不小于 44 CSS px。
- 实际触摸操作：播放直播、开启分屏且主副屏同时推进、关闭副屏、播放音乐、暂停、继续、停止。
- 浏览器层无页面错误、无 CSP 违例、无外部或陷阱请求；多次运行观察到 16–17 个匿名媒体请求，随 HLS 播放时序有小幅波动。

### 3.2 桌面键盘（12 项）

使用已安装 Google Chrome 桌面视口与真实键盘事件，不通过 JavaScript 调用控制器方法，也不使用 bundled Chromium。

- `Tab` 顺序覆盖 22 个可聚焦控件：10 个播放按钮、停止、定位秒数输入、定位、下一项、暂停、继续、查看下一项、预取、两个副屏按钮、关闭副屏、脱敏状态 `<summary>`。
- 22/22 个键盘焦点均匹配 `:focus-visible`。
- `Enter` 播放原音频，`Space` 播放直播，焦点保持在触发按钮。
- 键盘开启/关闭直播副屏后，焦点仍保持在对应按钮。
- 键盘播放音乐、暂停、继续、停止均生效，状态文本与媒体状态一致，焦点不丢失。
- 浏览器层无页面错误、无 CSP 违例、无外部或陷阱请求；多次运行观察到 16–17 个匿名媒体请求，随 HLS 播放时序有小幅波动。

### 3.3 PWA 模式（8 项）

使用已安装 Google Chrome 的 `--app=<隔离站点>` 窗口和临时用户目录；窗口实际进入 `display-mode: standalone`，不是普通标签页，也不安装永久 PWA，可执行文件不来自 Playwright bundled Chromium。

- `matchMedia('(display-mode: standalone)') = true`，`display-mode: browser = false`。
- 窗口外框 `1100x760`，页面视口 `1100x672`（无浏览器地址栏/标签栏的应用窗口形态）。
- 面板挂载成功、初始不自动播放、无横向溢出。
- 合成 HLS 视频可播放并停止；无页面错误、无 CSP 违例、无外部或陷阱请求，多次运行均观察到 8 个匿名媒体请求。
- **边界**：临时夹具没有注册 Service Worker（`navigator.serviceWorker.controller = false`），也没有执行安装、离线缓存、更新或持久化配置。本次验证的是 Chrome 应用窗口的真实 `standalone` 显示模式，不等同于已安装 PWA 的完整生命周期验收。

### 3.4 隔离与匿名交叉证据（2 项）

- 媒体账本：多次运行 41–42 个媒体请求；均携带 Cookie 0、携带 Authorization 0、媒体 Origin 拒绝 0、缺少站点 CORS 0。
- Node 控制面出站计数：状态 `known`，初始/最终均 0，增量 0；未发生云端媒体出站。

### 3.5 Chrome 来源约束（1 项）

- 无头移动/键盘上下文与 PWA `--app` 窗口均来自已安装 Google Chrome，结果分别打印来源与版本。
- 本次回归实测：`headless=system-chrome@158.0.8127.108`、`pwa=system-chrome@158.0.8127.108`、`bundledFallback=False`。
- 另以单元模拟确认：Chrome 缺失时无头启动仅保留 `channel=chrome` 尝试并抛出 `chrome_unavailable`，`--app` 抛出 `chrome_unavailable_for_app_window`，两条路径均不访问 bundled 可执行文件。

### 3.6 Safari 独立自动化会话实测（阻断）

`terminal_qa.py` 自身只做非侵入式版本探测，`automationReady` 输出 `unknown`。本次另行在不执行 `safaridriver --enable`、不修改 Safari 设置、不读取或关闭个人标签的前提下，启动临时本地端口的 `safaridriver` 并请求独立 W3C Safari 会话，同时准备本地隔离夹具。

- 驱动版本：`safaridriver --version` 返回 `Included with Safari 26.4 (21624.1.16.11.4)`。
- 临时驱动端口监听成功，`GET /status` 返回 HTTP 200，`ready = true`。
- `POST /session` 请求 `browserName = safari` 返回 HTTP 500，错误为 `session not created`：

  > Could not create a session: You must enable 'Allow remote automation' in the Developer section of Safari Settings to control Safari via WebDriver.

- 因会话未创建，未执行 Safari 导航、面板挂载、合成媒体播放或账本验收；未操作任何个人标签或数据。
- 未运行 `--enable`，未修改系统自动化设置，未安装依赖。临时 `safaridriver` 进程已退出，本地夹具已停止并清理。

## 4. 终端能力矩阵

| 终端/模式 | 本次状态 | 证据口径 | 未验证或限制 |
| --- | --- | --- | --- |
| 已安装 Chrome 桌面键盘 | **PASS** | `system-chrome@158.0.8127.108`，完整 Tab 顺序与 Enter/Space 操作，无 bundled 回退 | 未验证 macOS VoiceOver、其他键盘布局或浏览器控件快捷键 |
| 已安装 Chrome 移动触摸模拟 | **PASS（模拟）** | `system-chrome@158.0.8127.108` 的 `is_mobile + has_touch` 上下文，390/360/320 视口与触摸事件，无 bundled 回退 | 不是 iOS Safari/Android 真机；未验证真实触控硬件、软键盘和系统手势 |
| 已安装 Chrome 应用窗口 `standalone` | **PASS** | `system-chrome@158.0.8127.108`，临时用户目录 `--app` 窗口，`display-mode: standalone`，无 bundled 回退 | 非安装型 PWA；未验证安装提示、Service Worker、离线、更新与持久化 |
| macOS Safari | **BLOCKED（实测）** | Safari 26.4 与 `safaridriver` 存在；临时驱动 `GET /status` 为 ready，但独立会话 `POST /session` 返回 HTTP 500 `session not created` | Safari 设置中的“允许远程自动化”未启用；未创建会话，未验收本地夹具。本次未启用或修改系统设置 |
| iOS Safari | **UNKNOWN** | 当前环境无 iOS 真机/模拟器可用性证据 | 不得用 Chromium 移动模拟替代 |
| Android Chrome 真机 | **UNKNOWN** | `adb` 存在（1.0.41）；只读 `adb devices -l` 返回 `no_connected_device` | 无已连接/已授权真机，未连接设备或安装任何包 |
| 真实来源/真实网络媒体 | **UNKNOWN** | 本次未请求任何外部来源 | 仅验证本地合成媒体，不能替代真实上游 CORS、重定向、证书链和线上零出站验收 |

## 5. 明确未验证项

- iOS Safari、Android Chrome、真实触摸屏、手机横竖屏、安全区、虚拟键盘、来电/耳机/锁屏与后台恢复。
- PWA 安装流程、Home Screen 启动、Service Worker 缓存与更新、离线启动、持久化窗口状态。
- 桌面 Safari（当前被“允许远程自动化”设置实测阻断）、系统级辅助技术、其他浏览器内核以及原生 HLS/原生播放器路径。
- 真实第三方来源、授权/撤销、DRM、签名 URL、CDN 重定向、弱网切网和长时播放；这些均未在本次隔离合成验证中覆盖。

## 6. 结论

D3 本地隔离基线已覆盖并通过：**已安装 Google Chrome 的移动浏览器触摸模拟、桌面键盘可达性与焦点保持、`standalone` 应用窗口模式**。三处浏览器均实测来自 `system-chrome@158.0.8127.108`，bundled Chromium 回退已移除，Chrome 缺失时明确失败。同时确认隔离媒体匿名、零云端媒体出站且未触碰生产/账号/私有配置。

macOS Safari 独立自动化会话已实测，当前被 Safari 设置中的“允许远程自动化”关闭阻断，状态为 **BLOCKED**；iOS Safari、Android Chrome 真机及安装型 PWA 生命周期仍为 **UNKNOWN**。在获得真实设备与授权环境前，不将模拟结果解释为真机验收，也不扩大兼容矩阵的已通过范围。
