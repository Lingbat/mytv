# MyTV 音乐解析服务（0.15.1）

独立 Node 进程，在 QuickJS 沙箱中运行 **洛雪 LX** 与 **MusicFree** 双协议音源，供 MyTV Worker 通过内部 Bearer Token 调用。服务只监听回环地址、只返回临时解析结果，不保存音频文件，也不把第三方脚本放进仓库或 Pages 构建产物。

## 1. 文件

| 文件 | 说明 |
|---|---|
| `lx-host.mjs` | LX 协议 QuickJS 宿主（`window.lx` / `lx.request` / crypto / buffer / zlib） |
| `musicfree-host.mjs` | MusicFree CommonJS QuickJS 宿主（`module.exports`、最小 `axios` / `Buffer` / `process` 兼容层） |
| `server.mjs` | Node 原生 http 服务：鉴权、注册表校验、解析/搜索/歌词、缓存、健康统计、脱敏日志 |
| `probe.mjs` | LX 脚本探针 CLI（静态审查 + 离线初始化 + 可选 `--live` 首字节探测） |
| `samples.example.json` | 取链矩阵用样曲元数据（仅示例，不含第三方脚本） |
| `deploy/`（仓库根目录） | `registry.example.json`、systemd 模板和 ECS 部署说明 |

## 2. 运行方式

```bash
LX_STATE_DIR=/var/lib/mytv-lx-resolver \
LX_TOKEN='<至少 32 字节高熵随机串>' \
PORT=17895 \
node services/lx-resolver/server.mjs
```

- 默认监听 `127.0.0.1:${PORT:-17895}`；B 用 `17895`，A 用 `17894`。
- `LX_TOKEN` 不入库；`/health` 免鉴权，其余接口要求 `Authorization: Bearer <LX_TOKEN>`。
- 启动和 `SIGHUP` 重载都会重新读取并校验 `LX_STATE_DIR/registry.json` + `scripts/`：
  - 拒绝路径穿越、绝对路径、反斜杠、符号链接（含中间目录）和越界真实路径；
  - 校验 `id` 唯一、`protocol`、`platform`、`enabled`、`priority`、`allowHosts`、脚本大小与 `sha256`；
  - 重载校验失败时保留上一版有效注册表。

`registry.json` 的脚本项字段：`id`、`name`、`protocol`（`lx`/`musicfree`）、`platform`（单平台或 `kw,kg,...`）、`file`（`scripts/` 内相对路径）、`version`、`enabled`、`priority`（越大越优先）、`allowHosts`、`sha256`，可选 `config`（只传给脚本，不出现在 `/scripts` 和日志）。示例见 `deploy/registry.example.json`。

## 3. HTTP 契约

### `GET /health`（免鉴权）

```json
{ "ok": true, "service": "mytv-lx-resolver", "version": "0.15.1", "uptimeMs": 1234, "scripts": 2 }
```

### `GET /scripts`

```json
{
  "ok": true,
  "scripts": [{
    "id": "lx-main", "name": "LX 六源合一", "protocol": "lx",
    "platform": "kw,kg,tx,wy,mg,qs", "version": "1.7.3",
    "enabled": true, "priority": 200, "allowHosts": ["*.example.com"],
    "sha256": "...", "health": { "success": 3, "failure": 1, "lastStatus": 206 }
  }]
}
```

`health` 为本进程内存统计（成功/失败/连续失败/延迟/最近 HTTP 状态），重启清空；`config` 不返回。

### `POST /resolve`

请求：

```json
{
  "protocol": "lx",
  "platform": "kw",
  "scriptId": "lx-main",
  "quality": "320k",
  "musicInfo": { "id": "..." },
  "verify": true
}
```

- `scriptId` 可选，作为首选脚本；首选脚本禁用、不匹配或失败时，继续按健康度回退到其它匹配的已启用脚本。
- 候选脚本按健康状态排序：连续失败脚本降级，再按 `priority`、成功率、平均延迟排序。
- 音质优先用户选择；脚本/直链失败后按协议音质阶梯回退（LX 例：`320k → 192k → 128k`）。
- `verify` 默认 `true`：对返回直链发 `Range: bytes=0-4095` 探测，接受 HTTP 200/206；手动校验重定向每一跳的协议、私网与 `allowHosts`。返回 `kind` 为 `hls`（`.m3u8` 或 mpegurl content-type）或 `progressive`。
- 成功：`200 { ok:true, protocol, platform, scriptId, quality, url, kind, headers, ms }`（缓存命中额外 `cached:true`、`ms:0`）。
- 失败：`4xx/5xx { ok:false, code, message }`，`code` 为 `invalid_request` / `no_source` / `resolve_failed` / `timeout` / `upstream_unreachable` 等；错误信息与日志会脱敏，不包含完整直链或查询串。
- 正缓存 TTL 10 分钟，负缓存 TTL 30 秒；注册表重载会清空缓存与健康统计。

### `POST /search`

请求：`{ protocol, platform?, scriptId?, keyword, page?, type? }`，`type` 支持 `music` / `album` / `artist`。

成功返回：

```json
{
  "ok": true,
  "items": [{
    "protocol": "musicfree", "platform": "qishui", "scriptId": "mf-qishui",
    "platformId": "123", "title": "...", "artist": "...", "album": "...",
    "artwork": "https://...", "durationMs": 269000, "meta": { }
  }],
  "hasMore": true
}
```

`meta` 保留原插件/脚本条目，供 Worker 存库后下次取链传入。MusicFree 的 `{isEnd,data}` 与 LX 的数组/`{list}` 都会规范化；LX 未指定 `platform` 时只尝试声明了 `search` 动作的源。

### `POST /lyric`

请求：`{ protocol, platform, scriptId?, musicInfo }`。

- 有歌词能力时：`200 { ok:true, lyric?, tlyric? }`。
- 没有脚本声明歌词能力时：`200 { ok:false, code:"not_supported" }`。
- 脚本声明了能力但执行失败时返回错误状态与脱敏错误码。

## 4. 沙箱与限制

### LX 宿主

- 只暴露 `window.lx` 协议：`request/on/send/utils/version/env/currentScriptInfo`；无 `require`/`process`/`fs`/`fetch`。
- 脚本 ≤2 MiB、QuickJS 内存 64 MiB、栈 1 MiB；初始化 5 s、单次调用 30 s、单请求 15 s、单次调用最多 16 个上游请求、响应 ≤4 MiB（可经构造参数覆盖）。
- 私网/回环/链路本地地址始终拒绝；`allowHosts` 支持精确域名和 `*.suffix`。域名白名单同时约束脚本上游请求、返回媒体直链和直链重定向跳转。脚本上游请求与直链探测均使用手动重定向并逐跳校验；生产服务还会校验 DNS 解析结果，拒绝解析到非公网地址的主机名。
- `dispose()` 清理定时器、待决 Promise、桥函数句柄并释放 runtime。

### MusicFree 宿主

- 支持 CommonJS 的 `module.exports` / `exports`，以及 `require("axios")`、`require("buffer")`、`require("process")` 的最小兼容层。
- `axios` 支持 `get/post/put/patch/delete/head/options/request/create`、`params`、`headers`、`data`（JSON/表单/字符串/Buffer）、`timeout`、`responseType: "arraybuffer"` 与 `validateStatus`；响应提供 `data/status/statusText/headers`，非 2xx 抛出带 `response` 的 Axios 风格错误。
- 全局提供 `Buffer.from/alloc/concat/isBuffer/byteLength`、`process`（`platform/arch/env/nextTick` 等）、`URL`/`URLSearchParams`、`setTimeout/clearTimeout/setInterval/clearInterval`、`console` 与 `getUserVariables()`（读取注册表 `config`）。
- 支持动作：`search`、`getMediaSource`、`getLyric`、`getCover`。`getMediaSource` 接受字符串或 `{url, headers, kind?}`，返回规范化 `{url, headers, kind}`。
- 与 LX 同样的脚本大小/内存/栈/超时/请求次数/响应大小/域名白名单限制，并在 `dispose()` 时清理所有挂起请求和定时器。
- **已知限制**：未实现 `cheerio`、`crypto-js`、`dayjs`、`he` 等第三方 npm 模块；加载使用这些依赖的插件（例如部分 B 站插件）会报 `module_not_supported`。优先使用已验证的汽水、猫耳FM 等不依赖这些模块的插件，或后续单独补齐经审计的兼容层。

## 5. 探针与单测

```sh
# 离线探针（不联网）
node services/lx-resolver/probe.mjs --dir /private/tmp/lx-scripts

# 服务单测（合成脚本 + 注入 fetch，不联网）
npx vitest run tests/unit/music-resolver.test.ts

# 语法检查
node --check services/lx-resolver/lx-host.mjs
node --check services/lx-resolver/musicfree-host.mjs
node --check services/lx-resolver/server.mjs
```

部署、端口隔离与 systemd 操作见仓库根目录 `deploy/README.md`。第三方脚本和 `LX_TOKEN` **不得入库**。
