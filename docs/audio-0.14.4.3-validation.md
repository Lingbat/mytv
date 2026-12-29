# MyTV 0.14.4.3 电台停止态悬浮按钮交互验收

日期：2026-12-25（Asia/Shanghai）
范围：本地 `dev` 工作树，版本 `0.14.4.3`。只调整全局 `AudioDock` 的停止态展示与交互，不改 `AudioSession` 媒体/租约逻辑，不改电台目录与服务端接口，不推送、不部署 A/B。

## 1. 问题与目标

- 旧行为：`AudioSession.stop()` 会保留 `current` 并置 `status: 'idle'`，`AudioDock` 因此继续渲染整条底部横向播放器，停止后仍长期占用页面底部空间。
- 新行为：停止态（`status === 'idle'` 且仍有当前项）自动收成右下角悬浮胶囊；鼠标 Hover 展开紧凑控制面板，移出自动收起；触屏/键盘点击胶囊可固定展开，点击外部、`Esc` 或键盘焦点离开播放器后收起；点击播放或换台后立即恢复原来的底部全长条。

## 2. 交付内容

### 停止态 surface 状态机（`public/assets/audio-dock.js`）

- `dock` 新增 `data-surface="full|stopped"` 与 `data-stopped-open="true|false"`；停止态时 `spacer` 隐藏，不再为长条预留底部空间。
- 新增悬浮胶囊按钮 `.audio-dock-launcher`（`data-audio-action="restore"`、`aria-expanded`、`aria-controls` 指向控制面板与详情区），显示台标首字、电台名与灰色状态点；`aria-label` 为“展开已停止的音频播放器：<电台名>”。
- 停止态复用原有长条/详情节点作为紧凑面板：隐藏停止态无意义的“暂停 / 停止 / 展开完整控制”按钮，保留播放、上一台/下一台（队列表 >1 时）、浮动小窗、线路切换、音量与详情信息。
- 交互规则：
  - 鼠标 Hover 胶囊展开；指针离开且未固定时收起（通过 `matchMedia('(hover: none)')` 在触屏设备上跳过 Hover 自动展开，避免误触面板按钮）。
  - 点击/键盘激活胶囊固定展开，焦点移到“播放”按钮；再次点击、`Esc` 或点击播放器外部（`pointerdown`）收起。
  - 键盘打开的固定面板在焦点离开播放器（`focusout` 且 `relatedTarget` 不在 dock 内）时自动收起；面板内焦点移动不收起。
  - 页面级 `Esc` 可收起 Hover 展开但焦点不在播放器内的面板；空格全局播放/暂停行为保持不变。
  - 从播放/暂停/错误等非停止态进入停止态时重置固定/悬停状态，下次停止总是先显示胶囊；队列清空（`current === null`）时仍完全隐藏 Dock 与 spacer。

### 样式（`public/assets/audio-dock.css`）

- `.audio-dock[data-surface="stopped"]` 改为右下角锚定（`left:auto; right; bottom; transform:none; width:auto`），收起为 999px 圆角胶囊，展开为 `min(420px, calc(100vw - 24px))` 的紧凑卡片。
- 胶囊包含圆形台标首字、电台名（超长省略）与状态点，提供 hover/focus-visible 反馈与 `prefers-reduced-motion` 处理；移动端（≤720px）贴边 8px 且展开宽度为 `calc(100vw - 16px)`。
- `body:has(.audio-dock[data-surface="full"]:not([hidden]))` 才保留底部滚动留白；停止态不再撑高页面底部。
- 保持现有桌面/移动端播放态布局与 `.audio-dock-spacer`、`audio-mini-player` 样式不变。

### 浏览器回归脚本（本轮未能在本机复跑，见第 4 节）

- `scripts/check-radio-browser.py`：停止后断言 `data-surface="stopped"`、胶囊可见且长条不可见；Hover 胶囊展开后校验电台名与播放按钮；播放恢复 `data-surface="full"`；在线搜索停止与移动端停止同样校验胶囊收起与无横向溢出。
- `scripts/check-radio-library-browser.py`：移动端刷新恢复“已停止”队列时改为校验胶囊可见、Hover 后紧凑面板可见、下一台/播放按钮可见且无横向溢出。

### 版本与 PWA 缓存

- `package.json` / `package-lock.json`：`0.14.4.2 → 0.14.4.3`。
- `public/sw.js`：`PWA_VERSION = '0.14.4.3'`，`SHELL_CACHE` 修订 `r21 → r22`。
- 同步更新 `tests/unit/pwa.test.ts`、`tests/unit/hpp-app-integration.test.ts` 的版本与缓存断言。

### 单元测试（`tests/unit/audio-dock.test.ts`）

新增覆盖：
- 播放态保持 full surface、胶囊隐藏、长条与 spacer 可见。
- 停止态默认 `data-surface="stopped"`、`data-stopped-open="false"`、胶囊可见、长条/详情/spacer 隐藏、状态仍为“已停止”。
- Hover 展开 / 移出收起；点击胶囊固定并聚焦播放；`Esc` 收起并还焦点给胶囊；键盘打开后焦点移到内部保持、移出播放器自动收起。
- 外部 `pointerdown` 关闭固定面板；文档级 `Esc` 关闭 Hover 展开面板；停止态点击播放后恢复 full surface；再次停止重新从胶囊开始。
- 队列清空后 Dock 与胶囊全部隐藏、spacer 不留白。
- CSS 断言包含停止态选择器与悬浮胶囊样式。

## 3. 验收结果

| 项目 | 结果 |
|---|---|
| 类型检查 | `npm run typecheck` 通过 |
| 全量应用单测 | `npm test -- --maxWorkers=3`：134 个文件、1,830 项全部通过 |
| 本地 beta 构建 | `npm run build:pages:beta` 通过，`wrangler.jsonc` 未改动 |
| 差异检查 | `git diff --check` 通过 |
| 电台浏览器回归 | 脚本已按新交互更新；本机启动无头 Chromium 被沙箱拦截，申请沙箱外执行时自动审批配额耗尽，**本轮未复跑** |
| 电台库/队列浏览器回归 | 脚本已更新移动端刷新后“已停止→胶囊→Hover 展开”路径；同样**本轮未复跑** |

## 4. 未验证与边界

- 未在真实浏览器中复跑 `check-radio-browser.py` / `check-radio-library-browser.py`，原因：本机 Playwright Chromium 需沙箱外权限，自动审批返回配额上限（`You've hit your usage limit`）。停止态交互已由 `tests/unit/audio-dock.test.ts` 的 Fake DOM 用例与静态 CSS 规则覆盖；真实布局/触屏 Hover 模拟需审批恢复后补跑。
- 触屏设备依靠 `(hover: none)` 跳过 Hover 自动展开、以点击胶囊固定面板；该分支未在本机真实触屏设备上验证。
- 只改 `AudioDock` 表现层：`AudioSession.stop()` 仍保留 `current` 以便胶囊恢复播放，媒体释放、租约、续租、健康检查、小窗与空格快捷键逻辑均未改动。
- 本轮未推送远端、未部署 B 或 A；`0.14.4.2` 的 VOD 改动与 `0.14.4.3` 的 Dock 改动均只存在于本地 `dev`。

## 5. 状态

| 状态 | 结果 |
|---|---|
| 本地代码 | 已完成并提交到 `dev` |
| 已推送 | 否 |
| B 已部署 | 否 |
| A 已部署 | 否 |
