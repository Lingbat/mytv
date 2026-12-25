# MyTV 0.15.6 音乐可靠性、统一播放器与长播验收记录

日期：2026-12-26（Asia/Shanghai）
基线：`dev` `e3af8c1`（0.15.5）。
状态：**本地开发完成；未提交、未推送、未部署；未触碰 `main`、A 站/A D1 与凭据。**

## 1. 范围

本轮按 0.15.6a → b1 → b2 → c1a → c1b → c2 → d → e 串行推进，覆盖：

1. 歌词乱码与「当前格式不支持」真实故障修复。
2. 电台/音乐共用 AudioDock：合并播放/暂停、收藏/喜欢、紧凑音量、音乐模式与队列、歌词入口与画中画歌词条。
3. 音乐页信息架构：导航命名、搜索视图、喜欢/收藏二级 Tab、实体喜欢/收藏、爱心样式、紧凑 hero。
4. 首页真实数据：新用户空态、新歌/最近入库、真实全站喜欢榜、共享歌单、随机播放与实体元信息。
5. 长播模式：有上限退避重试、跨 120 秒/1 小时租约续期、网络/页面恢复、Screen Wake Lock、电台直播意外 ended 恢复。

## 2. 关键实现结果

### 2.1 故障修复（0.15.6a）

- Resolver/MusicFree host 支持 LRC、KRC（`krc1` XOR+压缩）、QRC（XML/Base64/gzip）、UTF-8/UTF-16/GB18030、Latin-1 乱码防线；无法恢复的二进制不再直接展示成乱码。
- 保留前端 LRC 多时间戳、翻译对齐、`activeLyricIndex` 播放时间轴高亮。
- `/resolve` 按实际 MIME/文件头/清单识别 HLS 与渐进音频；Worker 将探测 MIME 写入加密播放资源并修正代理 Content-Type；AudioSession 不再把未知 kind、HLS 清单错误或可播放 MIME 的浏览器 code 4 一概判为“当前格式不支持”。
- 明确不支持编码返回 `unsupported_audio_codec`，ordinary 源错误按重试/`source_unavailable` 处理。

### 2.2 统一 AudioDock（0.15.6b1/b2）

- 主 Dock 与小窗均只保留一个 `data-audio-action="toggle-play"` 播放/暂停按钮；空格快捷键仍有效。
- 电台收藏走 `radioFav`，音乐喜欢走 `musicFav`；登录/同步不可用时禁用并提供提示。
- 音量改为音频图标静音按钮 + 短滑杆，保留 `aria-valuetext`。
- 音乐模式新增顺序/列表循环/单曲循环/随机循环按钮、播放队列面板（当前项高亮、选曲、Escape/关闭回焦）。
- 歌词按钮从音乐 hero 移至 Dock；非音乐页点击后进入 `/music` 并自动打开歌词面板；歌词关闭后回焦 Dock 按钮。
- Document Picture-in-Picture 与页面内小窗增加半透明单行当前歌词条，随 `currentTime` 更新；无歌词/失败时隐藏，不影响小窗控制。

### 2.3 音乐页 IA 与喜欢/收藏（0.15.6c1a/c1b）

- 左侧导航：首页 / 歌单 / 喜欢 / 收藏 / 最近；搜索作为全局搜索框进入的内部结果视图，不再占独立 Tab，旧 `search` 快照可恢复。
- `music-hero` 非首页压缩，搜索类型/平台/排序仅在搜索结果视图显示，消除切换 Tab 的大空行。
- 曲目按钮由 ⭐/★ 改为 ♥/♡ 喜欢样式；“喜欢”二级 Tab：歌曲/歌手/专辑/歌单；“收藏”二级 Tab：收藏夹/歌曲/歌手/专辑/歌单。
- 新数据层（`musicEntityLike` + `musicCollectionItem` 实体成员）支持 artist/album/playlist 喜欢、加入多收藏夹、聚合去重、旧 `musicFav` 与旧收藏夹记录兼容，继续满足 8 KiB/账号同步边界。
- 实体卡片重构为非嵌套按钮结构，卡片与详情均支持喜欢和加入收藏夹；未知元信息显示占位。

### 2.4 首页真实榜单与元信息（0.15.6c2）

- `/api/music/recommendations` 向后兼容增加 `topLiked`：按 `account_items(kind='musicFav', payload IS NOT NULL)` 的真实行数聚合，JOIN `music_tracks` 过滤失效曲目，返回 `likeCount/rank`；不返回用户 ID、payload、meta、scriptId 或 URL。
- 新用户/空曲库首页显示欢迎引导、搜索入口与随机播放入口，无真实候选时按钮禁用；存在数据时展示“为你推荐/新歌速递/全站喜欢榜/共享歌单/最近收听/我的喜欢”真实区块。
- 随机播放从当前真实候选去重组成队列，使用 `AudioSession.setQueue(items, randomIndex, {autoplay:true, shuffle:true, repeat:'all'})`。
- 实体详情展示类型、平台/协议、歌手/创建者、曲目数、简介、封面及未知占位；曲目音频信息沿用 0.15.5 对话框。

### 2.5 长播放模式（0.15.6d）

- `AudioSession` 新增非持久化 `longPlay` / `setLongPlay(value)`；Dock 详情新增 `data-audio-action="long-play"` 开关，`dock[data-long-play]` 与 aria 同步。
- 普通模式保持 2 次/1s 重试；长播 6 次退避（1s/2s/4s/8s/15s/30s），明确格式不支持不重试。
- 租约按 TTL 0.6/上限 60s 续期；缺 expiry 时长播按 30s 保守续租；短暂失败按 2s/4s/8s/15s/30s 重试，401/403/lease_invalid 仍安全处理。
- `online` / `visibilitychange` / `pageshow` 在长播 error/reconnecting 时恢复；用户主动 pause/stop 不被自动恢复；destroy 清理监听。
- 支持时申请 Screen Wake Lock，暂停/停止/关闭长播/隐藏/销毁时释放；不支持或被拒不阻断播放。
- 电台长播意外 ended 走有上限重连/换线；音乐 ended 继续严格按顺序/列表循环/单曲/随机规则。

## 3. 集成版本与 PWA

- `package.json` / `package-lock.json`：`0.15.6`。
- `public/sw.js`：`PWA_VERSION = '0.15.6'`，`SHELL_CACHE ...-r28`。
- `tests/unit/pwa.test.ts`、`tests/unit/hpp-app-integration.test.ts` 修订断言同步为 r28。
- 未新增静态模块，`SHELL_ASSETS` 清单无需追加文件。

## 4. 验证结果

| 检查 | 结果 |
|---|---|
| `npm test -- --maxWorkers=3` | 142 个测试文件 / 2059 项测试通过 |
| `npm run typecheck` | 通过 |
| `npm run build:pages:beta` | 通过，生成 `dist/pages/` |
| `python3 scripts/check-music-browser.py` | 26 组 PASS（桌面 + 390px 移动端、歌词、喜欢/收藏、实体、队列、小窗、长播、首页榜单/空态/随机播放） |
| `node --check`（app/audio-dock/audio-session/music/music-collections/Resolver） | 通过 |
| `python3 -m py_compile`（三个浏览器脚本） | 通过 |
| `git diff --check` | 通过 |

## 5. 未验证项与后续

1. `scripts/check-radio-library-browser.py` 在本机沙箱内未能启动 Chromium（`bootstrap_check_in ... Permission denied (1100)`），提权自动审批因本机 CC Switch 官方登录暂停返回 403；该脚本仅完成语法检查，电台浏览器实跑需在可启动 Playwright 的环境补做。`scripts/check-radio-browser.py` 同环境未重跑；电台/长播核心逻辑已由 `audio-session`、`audio-dock` 单测覆盖。
2. 未在真实公网 MusicFree/酷狗/咪咕接口复测 KRC/QRC 歌词；结论来自真实插件实现只读核对与合成 fixture。
3. 未在 B 站真实登录、真实 D1 上验证 `topLiked` 分布、真实音源出口、弱网恢复、锁屏/Wake Lock 与 65–75 分钟连续播放；这些必须在部署 B 后单独记录，不能用本地 fake timer 结果替代真实长播验收。
4. 当前未执行 `git commit` / `git push` / B 部署 / A 发布；发布前需按既有流程确认 D1 无新迁移、Bridge/ECS Resolver 同步更新范围，并获得用户明确部署指令。
