# MyTV 0.17.1 C6 音乐纯元数据隔离路径

## 1. 结论

本次只在本地隔离层新增音乐纯元数据查询，不接入生产路由、默认播放器、真实来源或账号配置。该路径默认关闭，只按稳定的 `mu_` 曲目 ID 查询本地合成目录，返回与现有 `MusicTrackDTO` 同形的字段，不包含媒体地址、请求头、插件脚本或旧 Resolver 调用。

**未验证真实音乐。** 没有请求任何真实音乐地址、媒体、清单、账号接口或生产环境，也没有启动真实 Chrome 做音乐播放。此结论仅覆盖本地合成元数据查询、拒绝路径、字段过滤与零网络单元验证。

## 2. 新建文件与边界

本次只新增以下三个文件。

| 文件 | 作用 |
| --- | --- |
| `scripts/direct-pilot/music-metadata.mjs` | 隔离音乐纯元数据模块，默认关闭，仅本地合成目录与严格白名单投影 |
| `scripts/direct-pilot/MUSIC_METADATA.md` | 本说明、旧 Resolver 风险核实、测试结果与缺口 |
| `tests/unit/pilot-music-metadata.test.ts` | 6 项离线单测，覆盖默认关闭、稳定 ID、拒绝、字段过滤和零网络 |

未修改 Worker、Resolver、Bridge、插件宿主、生产路由、迁移、构建配置或任何其他并行文件；未执行提交、推送、部署、云端探测或账号私密配置读取。

## 3. 复用曲目模型与本地合成目录

### 3.1 模型与稳定 ID

模块输出沿用 `src/worker/lib/music-store.ts` 的 `MusicTrackDTO` 字段形状：`id`、`protocol`、`platform`、`trackId`、`title`、`artist`、`album`、`artwork`、`durationMs`、`qualities`。

稳定 ID 复现同文件 `musicTrackId` 的算法：对 `[protocol, platform, platformId]` 的 JSON 字符串计算 SHA-256，取前 32 个十六进制字符并加 `mu_` 前缀。模块额外校验目录中的 `id` 必须等于按 `protocol`、`platform`、`trackId` 重新计算的值，避免目录条目伪造稳定 ID。入参字段名沿用 Worker 音乐接口的 `trackId` 习惯，表示公开稳定 ID（即 DTO 的 `id`）；输出 DTO 的 `trackId` 仍是来源侧曲目 ID。

### 3.2 本地合成目录

`SYNTHETIC_MUSIC_CATALOG` 只有两条明确标注为合成的记录，分别是 `lx` 与 `musicfree` 协议族下的合成平台、合成曲目与合成歌手。目录不含真实平台内容、第三方正文、真实地址、媒体或凭据。

### 3.3 严格白名单与默认关闭

- 默认关闭：不传参数调用 `createMusicMetadataPilot()` 时 `enabled === false`，查询返回 `music_metadata_disabled`（HTTP 语义 403）。只有显式 `{ enabled: true }` 或环境变量 `MYTV_PILOT_MUSIC_METADATA=1`（由 `musicMetadataConfigFromEnv` 精确匹配）才开启。其他真值字符串不开启。
- 入参白名单：请求必须是普通数据对象，且只允许一个自有数据属性 `trackId`；值必须匹配 `^mu_[0-9a-f]{32}$`。数组、非普通对象、继承属性、Symbol、额外自有属性、访问器属性、URL 形态输入、`headers`、`scriptId`、`musicInfo`、`quality`、`protocol` 等一律拒绝。访问器在拒绝前不会被执行。
- 选项白名单：工厂只接受普通对象中的 `enabled` 与可选 `catalog`；`fetch`、`resolver`、`executePlugin`、`headers` 等注入项一律拒绝。目录条目中的额外字段和访问器不会被读取或返回。
- 出参白名单：查询结果仅包含上述 10 个 DTO 字段，`artwork` 固定为空字符串，`qualities` 规范化并去重，文本去掉控制字符并截断，时长限制在安全整数范围。目录中的额外字段即使包含地址、请求头、脚本 ID 或原始元数据，也不会进入返回值。
- 错误类型：`MusicMetadataError` 提供 `status` 与 `code`。未启用为 `music_metadata_disabled`（403），非法入参为 `invalid_music_metadata_request`（400），未知稳定 ID 为 `music_track_not_found`（404），本地目录或选项非法为 500/400。

## 4. 旧 Resolver 风险核实

以下结论来自对现有源码的只读核实，不依赖生产请求。

| 风险点 | 源码位置 | 实际行为与严格直连影响 |
| --- | --- | --- |
| `/resolve` 默认校验 | `services/lx-resolver/server.mjs:2510-2515` | `verify` 未传入时默认 `true`。Worker 的 `resolveMusicPlayback` 在 `src/worker/lib/music-store.ts:2916-2922` 调用 `/resolve` 时没有传 `verify:false`，因此走默认校验。 |
| Resolver 直链探测 | `services/lx-resolver/server.mjs:2389-2399`、`services/lx-resolver/server.mjs:586-591` | `verify=true` 时进入 `probeStream`，对解析出的直链发送 `GET`，并通过 `withRangeHeader`（518-526）附加 `Range: bytes=0-4095`，同时手动跟随逐跳重定向（593-608）。这是云端媒体请求，不符合零云端媒体动作。 |
| `/audio-info` 强制探测 | `services/lx-resolver/server.mjs:2570-2588`、`2604-2617` | `audioInfo` 虽以 `verify:false` 调用内部 `resolve`，随后仍无条件调用 `probeAudioSource`，因此无法用 `verify:false` 避免媒体读取。Worker 在 `src/worker/lib/music-store.ts:3093-3099` 调用该接口。 |
| 渐进音频样本读取 | `services/lx-resolver/server.mjs:882-890`、`714-743`、`787-796`；`services/lx-resolver/audio-probe.mjs:8` | `probeAudioSource` 对渐进音频发起 `GET` 并请求 `Range: bytes=0-131071`（128 KiB），读取响应字节用于解析 MIME、编解码、码率等字段。 |
| HLS 清单读取 | `services/lx-resolver/server.mjs:820-877`、`898`；`services/lx-resolver/audio-probe.mjs:9` | `audioInfo` 的 HLS 分支通过 `probeHlsAudio` 读取主清单或媒体清单（上限 256 KiB），同样计入云端媒体请求。 |

`verify:false` 只跳过 `probeStream`，不能把 Resolver 变成纯元数据适配器：`/audio-info` 仍会探测媒体，插件宿主在解析过程中也可能发起自身无法按响应类型判定的上游请求。`docs/architecture/contracts.md` 已要求元数据解析与媒体探测拆分，并规定 `strict-direct` 下 Worker、Bridge、Resolver、HGhub 及其插件对媒体入口不得执行 `HEAD`、`GET`、`Range` 或预热。

因此，本模块不导入 `services/lx-resolver`、不调用 `/resolve` 或 `/audio-info`，源码中也不存在 HTTP 客户端或网络调用入口。测试通过替换全局 `fetch` 并静态扫描模块源码验证零网络，同时确认没有 Resolver 客户端或插件执行路径。

## 5. 本地验证结果

以下命令均只在本机执行，不访问真实网络。

```sh
node --check scripts/direct-pilot/music-metadata.mjs
npx vitest run tests/unit/pilot-music-metadata.test.ts --maxWorkers=1
npm run typecheck
git diff --check
```

结果：

- `node --check`：通过。
- `pilot-music-metadata.test.ts`：1 个测试文件、6 项测试全部通过。覆盖默认关闭与环境变量精确开启、稳定 `mu_` ID 与 `MusicTrackDTO` 字段、错误 ID/额外字段/URL 形态/访问器/注入选项拒绝、输出字段过滤与 `artwork` 清空、全局 `fetch` 零调用和模块导入/源码静态扫描。
- `npm run typecheck`：通过。
- `git diff --check`：通过。

测试使用的 `example.test` 仅作为保留示例域名形态的拒绝输入，不发起请求，也不是真实地址。

## 6. 缺口与未验证项

1. **真实音乐未验证**：没有真实曲目、真实平台元数据、真实版权信息或真实搜索/实体接口结果，也没有调用任何旧 Resolver 或插件宿主。
2. **无媒体与浏览器验证**：本任务只验证纯元数据查询，未启动隔离真实 Chrome 播放媒体，未验证首音、拖动、预取、续签、断网或退后台。未来若扩展媒体验证，只允许获准的公开匿名 HTTPS 来源由隔离真实 Chrome 直连，禁止云端代理/探测、伪造头、绕过权限或忽略外部证书。
3. **未接入生产与页面**：模块默认关闭且没有 Worker 路由、PWA、D1 或播放计划接线；不构成生产变更、版本发布或上线授权。
4. **功能范围有限**：不提供搜索、歌词、封面、播放地址、音频探测、音质协商、账号收藏或缓存；这些路径仍需与纯元数据能力分开评审。
5. **来源与许可未知**：本地目录是合成数据，不能作为任何真实音乐来源覆盖率、可用性或授权状态的分母。
