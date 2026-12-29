# MyTV 音乐解析服务（0.15.1，0.15.4 增补实体能力，0.15.5a 增补音频信息探测）

独立 Node 进程，在 QuickJS 沙箱中运行 **洛雪 LX** 与 **MusicFree** 双协议音源，供 MyTV Worker 通过内部 Bearer Token 调用。服务只监听回环地址、只返回临时解析结果，不保存音频文件，也不把第三方脚本放进仓库或 Pages 构建产物。

0.15.4 起支持 MusicFree 实体搜索（专辑 `album` / 歌手 `artist` / 歌单 `sheet`，`playlist` 别名归一为 `sheet`）与实体详情 `POST /entity`，并在 `/scripts` 暴露插件声明的搜索/音质能力与可用动作。0.15.5a 增补限流量音频信息探测 `POST /audio-info`，用于识别实际 MIME、编码、码率、采样率、声道、位深、文件大小与时长。

## 1. 文件

| 文件 | 说明 |
|---|---|
| `lx-host.mjs` | LX 协议 QuickJS 宿主（`window.lx` / `lx.request` / crypto / buffer / zlib） |
| `musicfree-host.mjs` | MusicFree CommonJS QuickJS 宿主（`module.exports`、最小 `axios` / `Buffer` / `process` 兼容层） |
| `server.mjs` | Node 原生 http 服务：鉴权、注册表校验、解析/音频探测/搜索/歌词、缓存、健康统计、脱敏日志 |
| `audio-probe.mjs` | 音频信息探测的纯解析工具：MP3/FLAC/WAV/OGG/MP4/ADTS 与 HLS 清单解析、数值定界 |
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
  }, {
    "id": "mf-qishui", "name": "汽水音乐", "protocol": "musicfree",
    "platform": "qishui", "version": "1.9.64",
    "enabled": true, "priority": 200, "allowHosts": ["*.example.com"],
    "sha256": "...", "health": { "success": 0, "failure": 0 },
    "actions": ["search", "getMediaSource", "getLyric", "getCover", "getAlbumInfo", "getArtistWorks", "getMusicSheetInfo"],
    "supportedSearchType": ["music", "album", "artist", "sheet"],
    "supportedQualities": ["standard", "high", "super"],
    "defaultSearchType": "music"
  }]
}
```

- `health` 为本进程内存统计（成功/失败/连续失败/延迟/最近 HTTP 状态），重启清空；`config` 不返回。
- `musicfree` 脚本条目额外返回能力字段（按插件实际导出计算，首次 `/scripts` 时懒加载一次并按脚本缓存，重载清空）：
  - `actions`：白名单内插件实际导出的动作（`search` / `getMediaSource` / `getLyric` / `getCover` / `getAlbumInfo` / `getArtistWorks` / `getMusicSheetInfo` / `getPlaylistInfo`），缺失的动作不会出现在数组里。
  - `supportedSearchType`：插件声明的搜索类型，始终为去重后的小写数组（兼容字符串或字符串数组声明，`playlist` 归一为 `sheet`；未声明时为 `[]`，调用方可按「未声明=沿用旧行为」处理）。
  - `supportedQualities`：插件声明的音质，始终为去重后的小写数组；优先读标准字段 `supportedQualities`，兼容 `supportedQuality` / `supportedQualitys` / `qualities` / `qualitys`，也接受字符串声明。
  - `defaultSearchType`：仅当插件声明了合法字符串时返回（`playlist` 同样归一为 `sheet`）。
  - 插件加载失败（如缺少 `cheerio` 等模块）时 `/scripts` 仍返回 `200`，该条目能力数组为空，不返回错误详情或 `config`。
- `lx` 脚本条目保持原有字段，不在此处执行 LX 初始化。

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
- `musicfree` / `mg` 的 `mf-migu` 在单首解析时为缺少 `copyrightId` 的曲目按需补全。使用同一插件的歌曲搜索，只接受 `id`、`contentId`、`songId` 中至少一项同字段精确匹配且无冲突的结果。曲名与歌手仅用于搜索候选。版权字段取自匹配结果或曲目已有的咪咕 `_src` 元数据。补全后仍由插件执行 `getMediaSource` 及其播放权限检查。详见 [0.16.5 来源矩阵与 B Resolver 交接](../../docs/music-0.16.5-resolver.md)。

### `POST /audio-info`

请求：

```json
{
  "protocol": "lx",
  "platform": "kw",
  "scriptId": "lx-main",
  "quality": "auto",
  "musicInfo": { "id": "..." }
}
```

- `scriptId` 可选，行为与 `/resolve` 相同：作为首选脚本，失败时按健康度回退到其它匹配脚本；`quality` 默认 `auto`，沿用 `/resolve` 的音质校验与回退规则；`musicInfo` 必须为对象。
- 服务内部先以 `verify:false` 调用解析能力拿到临时音源与请求头，再在服务端做独立的限流量探测；请求头、直链、`scriptId`、`musicInfo` 均不出现在响应中。
- 成功返回：

```json
{
  "ok": true,
  "protocol": "lx",
  "platform": "kw",
  "quality": "128k",
  "kind": "progressive",
  "mime": "audio/mpeg",
  "codec": "mp3",
  "bitrateKbps": 128,
  "sampleRateHz": 44100,
  "bitDepth": null,
  "channels": 2,
  "fileSizeBytes": 1048576,
  "durationMs": null,
  "probeSource": "mp3"
}
```

- `quality` 为实际解析成功（含回退）的音质；`kind` 为 `progressive` 或 `hls`。所有数值字段都是有限、非负的安全整数或 `null`，不会伪造缺失值。
- **渐进式音频**：发 `GET`，`Range: bytes=0-131071`（最多 128 KiB）并强制 `Accept-Encoding: identity`。同一请求即使上游忽略 Range，也最多读取并保留 128 KiB。`fileSizeBytes` 优先取 `Content-Range` 的总长度，200 响应可用 `Content-Length` 回退；响应 `Content-Type` 会归一为标准 MIME。
- 支持并解析：
  - **MP3**：跳过 ID3v2（含 v2.4 footer），解析 MPEG-1/2/2.5 Layer I/II/III 的码率、采样率与声道模式；
  - **FLAC**：解析 `STREAMINFO` 的采样率、声道、位深与总采样数，换算时长；
  - **WAV**：解析 RIFF `fmt ` 的声道、采样率、位深与 `byteRate`；
  - **OGG**：解析 Ogg 首页包中的 Vorbis / Opus 识别头（采样率、声道、编码，Vorbis 可含 nominal bitrate）；
  - **AAC ADTS**：解析采样率、声道与编码；
  - **MP4/M4A**：仅在 128 KiB 样本内的 `ftyp`/`moov`（faststart）中解析编码、采样率、声道、时长与 `esds` 声明码率；若 `moov` 在样本外，保留 `audio/mp4` MIME、未知编码为空字符串且数字字段为 `null`，不会为了找 `moov` 再拉取文件尾部；
  - **HLS**：`Content-Type` 为 mpegurl 或解析结果 `kind=hls` 时，按清单拉取，单个清单上限 256 KiB。主清单优先按 `AVERAGE-BANDWIDTH`（缺省回退 `BANDWIDTH`）选择最高码率变体，再拉取对应媒体清单，解析 `CODECS`、声明码率与所有 `#EXTINF`；只有存在 `#EXT-X-ENDLIST` 时才汇总 `durationMs`，直播/事件清单一律为 `null`。HLS 的 `mime` 固定为 `application/vnd.apple.mpegurl`，`fileSizeBytes` 必须为 `null`，采样率/位深/声道无法确定时为 `null`。
- `probeSource` 使用稳定短标识：`headers`（仅响应头/MIME）、`mp3`、`flac`、`mp4`、`wav`、`ogg`、`adts`、`hls-master`、`hls-media`。当某格式未声明码率，但 `fileSizeBytes` 与时长（容器解析值，或 `musicInfo.durationMs` 回退）均可得时，按 `fileSizeBytes * 8 / durationMs` 估算 kbps，并在 `probeSource` 后追加 `+estimated`（例如 `flac+estimated`）；已由容器/帧头声明的码率不会被估算值覆盖。
- **网络与安全边界**：音频探测只允许 `http/https`，每一跳（含重定向与 HLS 变体清单）都复用 `allowHosts` 白名单、公网 DNS 校验和现有最大重定向次数；每次请求有超时，响应按字节硬上限读取；非 `identity` 的 `Content-Encoding` 直接拒绝，不尝试解压。错误码与 `/resolve` 等接口一致并返回脱敏消息，不包含上游完整 URL、查询串、请求头、`scriptId` 或 `musicInfo`。
- 常见失败：请求非法 `400`、超限请求体 `413`、无匹配脚本 `404`、上游/探测失败 `502`、超时 `504`。

### `POST /search`

请求：`{ protocol, platform?, scriptId?, keyword, page?, type? }`，`type` 支持 `music` / `album` / `artist` / `sheet` / `playlist`（`playlist` 归一为 `sheet`，默认 `music`）。

- `music`（歌曲）保持原有返回结构不变：

```json
{
  "ok": true,
  "items": [{
    "protocol": "musicfree", "platform": "qishui", "scriptId": "mf-qishui",
    "platformId": "123", "title": "...", "artist": "...", "album": "...",
    "artwork": "https://...", "durationMs": 269000, "qualities": [],
    "meta": { }
  }],
  "hasMore": true
}
```

- `album` / `artist` / `sheet` 使用独立实体规范化，不要求音乐曲目的 `album` / `durationMs` 等字段：

```json
{
  "ok": true,
  "items": [{
    "protocol": "musicfree", "platform": "qishui", "entityType": "album",
    "scriptId": "mf-qishui", "platformId": "123", "title": "...",
    "artist": "...", "artwork": "https://...", "description": "...",
    "trackCount": 12, "meta": { }
  }],
  "hasMore": true
}
```

- `entityType` 为归一后的类型（`album` / `artist` / `sheet`）；`artist` / `artwork` / `description` 缺失时为空字符串，`trackCount` 仅在插件给出合法非负数字/数字字符串时出现。
- `meta` 保留原始插件条目（含 `meta` 子字段展开），供 Worker 存库后在 `/entity` 作为 `musicInfo` 回传。
- MusicFree 调 `search(keyword, page, type)`（`type` 已归一，歌单传 `sheet`）；LX 将 `type` 透传到 `info.type`。
- MusicFree 插件若声明了 `supportedSearchType` 且不包含请求的 type，会跳过该插件；所有候选都不支持时返回 `404 { ok:false, code:"no_source" }`。未声明 `supportedSearchType` 时视为兼容旧插件，仍调用 `search`。
- 无 `platform` 的 MusicFree 聚合搜索（最多取前 8 个候选）会按 `platform + entityType + platformId` 去重合并并限制 50 条；LX 未指定 `platform` 时只尝试声明了 `search` 动作的源。
- 单页规范化结果最多 50 条；上游返回超过 50 条或声明 `isEnd:false` / `hasMore:true` 时 `hasMore` 为 `true`。
- MusicFree 的 `{isEnd,data}`、`{data:[...]}`、`{data:{list/songs/items}}`、`{list}`、`{songs}`、`{tracks}`、`{musicList}` 与 LX 的数组/`{list}` 都会规范化。

### `POST /entity`

请求：

```json
{
  "protocol": "musicfree",
  "platform": "qishui",
  "scriptId": "mf-qishui",
  "entityType": "album",
  "entityId": "123",
  "page": 1,
  "musicInfo": { "id": "123", "title": "..." }
}
```

- `entityType` 支持 `album` / `artist` / `sheet` / `playlist`（`playlist` 归一为 `sheet`）；`page` 默认 `1`，必须是 `1..10000` 的正整数；`musicInfo` 可选，必须是对象。
- `entityInfo`：优先使用 `body.musicInfo`（保留全部原始字段），否则为 `{ id: entityId }`。
- 按类型调用 MusicFree 动作：
  - `album` → `getAlbumInfo(entityInfo, page)`
  - `artist` → `getArtistWorks(entityInfo, page, "music")`
  - `sheet` → `getMusicSheetInfo(entityInfo, page)`，插件没有该动作时回退 `getPlaylistInfo(entityInfo, page)`
- 成功返回（曲目使用与 `/search` 音乐相同的规范化结构，`meta` 保留原始条目）：

```json
{
  "ok": true,
  "protocol": "musicfree",
  "platform": "qishui",
  "entityType": "album",
  "entityId": "123",
  "items": [{
    "protocol": "musicfree", "platform": "qishui", "scriptId": "mf-qishui",
    "platformId": "t1", "title": "...", "artist": "...", "album": "...",
    "artwork": "https://...", "durationMs": 200000, "qualities": [], "meta": { }
  }],
  "hasMore": true
}
```

- 详情响应支持：数组、`{data:[...]}`、`{data:{list/songs/items/tracks/musicList}}`、`{musicList:[...]}`、`{list:[...]}`、`{songs:[...]}`、`{tracks:[...]}`、`{isEnd:boolean}`（优先按 `isEnd` / `hasMore` / `more` / `total` 推导 `hasMore`，缺省按本页条数 ≥20 推断）；单页最多 50 条，超出时截断并置 `hasMore:true`。
- 没有匹配脚本时返回 `404 { ok:false, code:"no_source" }`；有脚本但均未实现所需动作（或 `protocol=lx`）时返回 `200 { ok:false, code:"not_supported" }`；脚本声明/实现了动作但调用失败时按 `mapHostError` 映射（`timeout` 504、`upstream_unreachable`/`resolve_failed` 502 等）。
- 响应与日志会脱敏：不返回上游直链完整查询串、插件 `config` 或 `musicInfo` 内容，错误信息中的 URL 仅保留 `协议//主机/路径`。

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
- 支持动作：`search`、`getMediaSource`、`getLyric`、`getCover`、`getAlbumInfo`、`getArtistWorks`、`getMusicSheetInfo`、`getPlaylistInfo`（白名单；缺失动作不报错，只有实际调用且插件无该动作时由 resolver 按无能力处理）。`getMediaSource` 接受字符串或 `{url, headers, kind?}`，返回规范化 `{url, headers, kind}`。
- 读取插件导出的 `supportedSearchType`、`supportedQualities`（兼容 `supportedQuality` 等）、`defaultSearchType`，校验为字符串/字符串数组后写入 `host.meta` 与 `host` 对象；`/scripts` 据此暴露能力，不暴露 `config`。
- 详情动作约定：`getAlbumInfo(entityInfo, page)`、`getArtistWorks(entityInfo, page, "music")`、`getMusicSheetInfo(entityInfo, page)`、`getPlaylistInfo(entityInfo, page)`；插件返回的实体/曲目对象保留在 `meta` 中供后续取链或详情调用。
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
node --check services/lx-resolver/audio-probe.mjs
node --check services/lx-resolver/server.mjs
```

部署、端口隔离与 systemd 操作见仓库根目录 `deploy/README.md`。第三方脚本和 `LX_TOKEN` **不得入库**。
