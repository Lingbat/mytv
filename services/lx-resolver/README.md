# MyTV LX 音源解析服务（0.15.0 技术验证原型）

本目录是 0.15 音乐模块的第一步：验证「服务端在沙箱中运行洛雪音乐（LX Music）JS 音源，并按 `musicUrl` 协议解析播放地址」。

> 仅技术验证原型，**不进入** Pages/Worker 构建产物；第三方 `.js` 音源脚本不入库，只在运行时由管理员导入并做 sha256 固定。
> 生产形态是 ECS 上独立进程（与 `mytv-hghub-service` 同机、不同端口/用户），由 MyTV Worker 通过内部认证接口调用。

## 1. 文件

| 文件 | 说明 |
|---|---|
| `lx-host.mjs` | QuickJS 沙箱宿主：实现洛雪官方 `window.lx` 协议（`EVENT_NAMES / request / on / send / utils / env / version / currentScriptInfo`） |
| `probe.mjs` | 探针 CLI：静态审查 + 沙箱初始化 + 可选 `--live` 真实搜索/取链与首字节探测 |
| `samples.example.json` | 取链矩阵用的四平台样曲元数据（酷我/网易/QQ/酷狗） |

## 2. 宿主沙箱

- 脚本只在 QuickJS（`@jitl/quickjs-singlefile-browser-release-sync` + `quickjs-emscripten-core`，与 HPP 运行时同一套依赖）中求值，无 `require`/`process`/`fs`/`fetch`/`Buffer` 全局。
- 宿主桥（仅以下能力）：
  - `lx.request(url, options, callback)`：回调式 HTTP，支持 `method/headers/body/form/json/timeout`；经宿主 `fetch`，强制 http/https、公网地址校验、域名白名单（`allowHosts`，支持 `*.suffix`）、单次调用请求次数上限、请求超时、响应大小上限、流式截断；
  - `lx.send('inited' | 'updateAlert' | 'showConfigView', data)` 与 `lx.on('request' | 'showConfigView', handler)`；
  - `lx.utils.crypto`（md5 / AES-128-ECB / RSA / randomBytes）、`lx.utils.buffer`（from / bufToString：utf-8、base64、hex、latin1）、`lx.utils.zlib`（inflate / deflate）；
  - `lx.version = '2.0.0'`、`lx.env = 'desktop'`、`lx.currentScriptInfo.rawScript`（`jiexiang`、`xinglan` 从脚本头读取 `@tx_cookie`/`@wy_cookie`）。
- 返回校验：`musicUrl` 必须是 ≤2048 字符的 `http(s)` 字符串（与官方桌面宿主一致）；`search`/`lyric`/`pic` 属脚本扩展动作，原样返回（官方桌面只把 `musicUrl` 列为在线平台标准动作）。
- 资源限制：脚本 ≤2 MiB、QuickJS 内存 64 MiB、栈 1 MiB、单次调用 30 s、初始化 5 s、请求默认 15 s、单次调用最多 16 个上游请求。
- 释放：`dispose()` 会清理未完成 HTTP Promise、guest 定时器、桥函数句柄并释放 QuickJS runtime（已修复对象结果 Promise 的句柄泄漏）。

> 安全的边界说明：QuickJS 提供的是独立 JS 运行时，不与宿主堆共享对象；生产服务仍需以独立进程/非特权用户运行，并把 `allowHosts` 固定为人工审核的运行时域名清单（很多脚本动态拼接域名，不能只靠静态正则）。

## 3. 探针用法

```sh
# 离线：静态审查 + QuickJS 初始化（不联网）
node services/lx-resolver/probe.mjs --dir /private/tmp/lx-scripts

# 实时：真实搜索/取链 + 直链首字节探测（需联网；脚本内配置的上游接口与 CDN）
node services/lx-resolver/probe.mjs \
  --dir /private/tmp/lx-scripts \
  --live \
  --samples services/lx-resolver/samples.example.json \
  --out /private/tmp/lx-probe-live.json
```

`probe.mjs` 不记录完整播放直链与查询参数，只记录域名、路径、状态、字节数、耗时与脱敏错误。

## 4. 已验证结论（0.15.0）

- 10 个候选脚本在 QuickJS 宿主中 **全部成功初始化**并干净释放；`changqing`、`fish` 为混淆代码。
- 7/10 脚本至少有一个平台可真实取链并读到首字节（HTTP 206），各平台可用脚本与延迟、失败原因见 `docs/music-0.15.0-validation.md`。
- **搜索不是标准能力**：仅 `suyin`（kw/mg）与 `huanyin`（mg）声明 `search`，且只有 `suyin` 酷我搜索可用 → MyTV 必须自建共享曲库/元数据层，洛雪脚本只负责 `musicUrl` 取链。
- **低音质不一定更可靠**：`suyin` 酷我 128k/flac 返回 410，而 320k 返回 206 → 需要「直链首字节校验 + 音质级健康 + 自动回退」。
- **脚本耗时差异大**：同一平台从 ~0.1 s 到 16 s+，需要健康排序、单脚本超时与快速失败。

## 5. 下一步（0.15.1 方向）

1. 把 `lx-host.mjs` 提升为 ECS 独立服务（`POST /resolve`、`POST /search`、`GET /health`），Worker 经内部认证调用；
2. 脚本登记表（id/name/version/sha256/来源 URL/enabled/priority/审核域名/所需配置 Key），管理员后台上传/启用/回滚；
3. 解析缓存：URL TTL 10–20 分钟（含负缓存 30–60 s）与健康统计，直链不下发浏览器（Worker 转 `/p/<token>`）；
4. 全站共享曲库 D1 表（`music_sources`/`music_tracks`/`music_playlists`）+ 元数据提供方（先补齐搜索/专辑/歌手/歌词）。
