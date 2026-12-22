# MyTV 0.9.1 HPP 普通插件静态兼容性盘点

## 审计边界与快照

- 清单：`MyTV-HGhub-preview-64.json`，SHA-256 `955eb3e2562af54dd303e63903bb38ead6938927368be5a0596c8682fad83fd1`，共 64 项，其中普通（`mature: false`）32 项、成人（`mature: true`）32 项；清单标记为启用的共 22 项，普通插件中 17 项标记启用。
- 上游源码快照：`leizhicheng00000/hghub-multi-source` 的 `main` 在本次解析为提交 `0bb7c1110f717d8b20f47fd0e0b4e619173ae4f3`。固定提交的只读 jsDelivr 镜像用于取回源码文本，未落盘、未导入、未执行任何第三方插件代码。
- 详细矩阵覆盖 32 个普通插件。32 个成人插件不进入详细矩阵，MyTV 安装入口要求源码显式声明 `mature: false`，因此它们在现有安装策略下直接拒绝。

## 0.9.1 准入与宿主契约

`src/worker/lib/hpp-meta.ts` 的 `readHppRuntimeMeta` 采用纯静态扫描，不加载模块。当前接受 256 KiB 以内的纯声明模块，允许顶层的静态 `const`（字面量、数组或对象字面量、正则等），允许字面量 `export const meta`，并允许默认函数声明或块体箭头工厂。顶层函数、动态初始化的 `const`、`let`、循环、导入和额外导出均会阻塞。默认函数内部引用模块 `meta`、`eval`、`Function`、`import` 或 `export` 也会被拒绝。`meta` 必须显式提供合法的 `id`、`name`、`version`、`protocol: 1` 与布尔型 `mature`。

`src/hpp/runtime-core.ts` 当前提供给 QuickJS 客体的宿主面为 `hg.http.fetch`、只读解析型 `hg.html.parse`、`hg.PluginError`、无副作用的 `hg.log.*`，以及只读的 `hg.endpoint.current` 和 `hg.endpoint.url`。当前 `endpoint.current` 恒为 `null`，`endpoint.url()` 在没有已选线路时会抛出 `UNSUPPORTED`，14 个普通插件均采用 `hg.endpoint && hg.endpoint.current` 保护并回退默认站点。

`hg.http.fetch` 仍只接受 `GET`、`HEAD`、`POST`，响应类型为 `json`、`text`、`arrayBuffer`，请求头仅允许 `accept` 与 `content-type`。0.9.1 新增接受 `cache`、`retry`、`maxBytes` 作为兼容提示，分别受取值上限限制，其中 `maxBytes` 不能突破宿主硬上限。`query`、`redirect` 等其他选项仍会被拒绝。元数据中的 `meta.defaultHeaders` 目前只做校验，不会由宿主自动合并进请求。运行预算包括单次 HTTP 5 秒、单次运行 8 秒、每次最多 12 个请求、默认响应 2 MiB 以及累计响应 8 MiB，响应状态仅接受 200。

## 结论摘要

1. **模块准入**：32 个普通插件中 2 个通过当前 `readHppRuntimeMeta`，分别是 `anime1.source` 与 `girigiri.source`；30 个未通过。未通过的 30 项中，15 项仅因源码 `meta` 缺少显式 `mature: false`，另 15 项存在顶层函数、动态 `const`、`let`、`for` 或默认函数引用 `meta` 等模块结构阻塞，其中 `bfzy.source` 同时缺少 `mature`。
2. **能力覆盖**：29 项提供 `search.search`、`media.getDetail`、`media.resolvePlayback` 三项入口。`auete.source`、`dpw.source`、`duanjutt` 仅提供详情与播放解析，不提供搜索。`dpw.source` 的源码注释明确说明站内搜索需要图形验证码。部分插件还声明 `home`、`catalog`、`endpoints` 等扩展组，但 MyTV 只探测 S/D/P 三项。
3. **运行期阻塞**：即使只看通过模块准入的 2 项，它们在源码中仍向 `hg.http.fetch` 传入 `Origin` 和 `Referer`，会被当前请求头白名单拒绝。因此 32 个普通插件在未改写和未调整策略的情况下，尚无完成端到端实测的插件。全部 32 项都有至少一个运行期阻塞。
4. **宿主 API 缺口**：17 项使用当前未提供的宿主 API，集中在 `hg.codec.*`（base64Decode 11 项、utf8Decode 9 项、hexEncode 4 项、utf8Encode 4 项）、`hg.crypto.*`（digest 6 项、aesDecrypt 4 项、aesEncrypt 1 项、hmac 1 项、randomBytes 1 项、randomUUID 1 项）、`hg.storage.*`（get 5 项、set 5 项、delete 3 项）、`hg.settings.get`（2 项）与 `hg.cookies.set`（1 项）。`hg.html.parse` 已被 25 项使用，0.9.1 已提供受限只读解析实现，仍需要在后续集成中验证复杂选择器和实际页面兼容性。
5. **请求头与选项**：全部 32 项源码都会传入至少一个白名单外请求头，按项统计为 `Referer` 28、`User-Agent` 27、`Range` 6、`Cookie` 4、`Origin` 3、`X-Requested-With` 2、`Accept-Language` 1。`cache`、`retry`、`maxBytes` 已作为兼容提示接受，剩余仍被拒绝的选项为 `query`（3 项）与 `redirect`（1 项）。`apple` 与 `tiantian` 在元数据声明 `allowInsecureHttp: true`，但本工作树现有 Worker 路由仍强制 HTTPS，需在最终集成时确认路由是否同步调整。
6. **元数据默认头**：25 项声明 `User-Agent`、13 项声明 `Referer`、4 项声明 `Accept-Language` 作为 `meta.defaultHeaders`。宿主当前不注入这些头，依赖默认头绕过 WAF 或语言判定的站点可能在真实请求中失败。
7. **版本与标识**：32 项的清单 `id`、`name`、`version` 均与源码 `meta` 一致，清单版本分布为 `1.0.1` 16 项、`1.0.0` 6 项、`1.0.3` 3 项、`1.1.0` 3 项、`1.0.4` 2 项、`2.0.0` 1 项、`4.1.0` 1 项；源码体积范围 6,350 至 32,247 字节，均低于 256 KiB 代码上限。16 项源码未声明布尔型 `mature`，清单中的 `mature: false` 不能替代源码显式字段。
8. **许可**：32 个插件源码和元数据均未发现许可证、SPDX、版权或许可声明。聚合仓库根目录的 `LICENSE` 与 `LICENSE.md` 均为 404，README 也没有许可声明。矩阵中的“未声明”表示无法从本次可读材料确认授权，不能据此推定可再分发或商用。

## 逐项矩阵

| # | id（清单状态） | 版本/字节 | 实际模块结构 | 0.9.1 准入 | S/D/P 与声明 | 实际宿主 API（另均用 http.fetch） | 运行期阻塞 | 许可 |
|---:|---|---|---|---|---|---|---|---|
| 1 | 4kav（普通/启用） | 1.0.3/1.0.3 · 9853B | 3 静态 const；default=function | 缺 mature:false | S/D/P | hg.PluginError, hg.endpoint, hg.endpoint.current, hg.html.parse | headers:accept-language+referer+user-agent | 未声明 |
| 2 | anfuns（普通/停用） | 1.0.1/1.0.1 · 7465B | 3 静态 const；default=function | 缺 mature:false | S/D/P | hg.PluginError, hg.endpoint, hg.endpoint.current, hg.html.parse | headers:referer+user-agent | 未声明 |
| 3 | anime1.source（普通/停用） | 1.1.0/1.1.0 · 9898B | 5 静态 const；default=arrow-block | 通过 | S/D/P | hg.PluginError, hg.html.parse | headers:origin+referer | 未声明 |
| 4 | aowu（普通/停用） | 1.0.1/1.0.1 · 10107B | 3 静态 const；default=function | 缺 mature:false | S/D/P | hg.PluginError, hg.codec.base64Decode, hg.codec.hexEncode, hg.codec.utf8Decode, hg.codec.utf8Encode, hg.cookies.set, hg.crypto.aesDecrypt, hg.crypto.digest, hg.endpoint, hg.endpoint.current, hg.html.parse | hg.codec.base64Decode; hg.codec.hexEncode; hg.codec.utf8Decode; hg.codec.utf8Encode; hg.cookies.set; hg.crypto.aesDecrypt; hg.crypto.digest; headers:cookie+referer+user-agent | 未声明 |
| 5 | apple（普通/停用） | 1.0.1/1.0.1 · 6350B | 3 静态 const；default=function | 缺 mature:false | S/D/P（allowInsecureHttp） | hg.PluginError, hg.endpoint, hg.endpoint.current | headers:user-agent; insecure-http-literal | 未声明 |
| 6 | auete.source（普通/启用） | 1.0.0/1.0.0 · 12805B | 5 静态 const；动态 const: norm、trim、pageNo；顶层: function mediaIdOf、function pathOf、function mediaTypeOf；default=arrow-block | 动态 const: norm、trim、pageNo；顶层语句: function mediaIdOf、function pathOf、function mediaTypeOf | -/D/P | hg.PluginError, hg.codec.base64Decode, hg.codec.utf8Decode, hg.html.parse, hg.log.warn | hg.codec.base64Decode; hg.codec.utf8Decode; headers:range+referer+user-agent | 未声明 |
| 7 | bfzy.source（普通/停用） | 1.0.4/1.0.4 · 14409B | 4 静态 const；动态 const: HIDDEN_CATS、norm；顶层: function mediaType、function plainText、function toItem 等 8 项；default=arrow-block | 动态 const: HIDDEN_CATS、norm；顶层语句: function mediaType、function plainText、function toItem 等 8 项；缺 mature:false | S/D/P | hg.PluginError | headers:referer | 未声明 |
| 8 | dbku.source（普通/启用） | 1.0.1/1.0.1 · 22197B | 10 静态 const；动态 const: CAT_TYPE、FILTER_TTL_MS、norm 等 5 项；顶层: function safeDecode、function toMs、function showPath 等 6 项；default=function | 动态 const: CAT_TYPE、FILTER_TTL_MS、norm 等 5 项；顶层语句: function safeDecode、function toMs、function showPath 等 6 项；默认函数引用 meta/eval/Function | S/D/P | hg.PluginError, hg.codec.base64Decode, hg.codec.utf8Decode, hg.html.parse | hg.codec.base64Decode; hg.codec.utf8Decode; headers:referer+user-agent | 未声明 |
| 9 | dhvideo.source（普通/启用） | 1.0.0/1.0.0 · 14835B | 8 静态 const；动态 const: norm、trim、pageNo；default=arrow-block | 动态 const: norm、trim、pageNo | S/D/P | hg.PluginError, hg.crypto.digest, hg.html.parse, hg.log.info, hg.storage.get, hg.storage.set | hg.crypto.digest; hg.storage.get; hg.storage.set; headers:origin+referer+user-agent; fetchOption:redirect | 未声明 |
| 10 | dpw.source（普通/启用） | 1.1.0/1.1.0 · 16282B | 9 静态 const；动态 const: norm、trim、pageNo；顶层: function appOf、function externalStream、function safeJson 等 7 项；default=function | 动态 const: norm、trim、pageNo；顶层语句: function appOf、function externalStream、function safeJson 等 7 项 | -/D/P | hg.PluginError, hg.codec.base64Decode, hg.html.parse | hg.codec.base64Decode; headers:referer+user-agent+x-requested-with; fetchOption:query | 未声明 |
| 11 | duanju55.source（普通/启用） | 1.0.0/1.0.0 · 16526B | 8 静态 const；动态 const: TYPE_IDS、CLASS_SET、norm 等 5 项；顶层: function imageOf、function safeJson、function playerConfig 等 6 项；default=function | 动态 const: TYPE_IDS、CLASS_SET、norm 等 5 项；顶层语句: function imageOf、function safeJson、function playerConfig 等 6 项 | S/D/P | hg.PluginError, hg.html.parse | headers:referer+user-agent | 未声明 |
| 12 | duanjutt（普通/停用） | 1.0.1/1.0.1 · 6619B | 3 静态 const；default=function | 缺 mature:false | -/D/P | hg.PluginError, hg.endpoint, hg.endpoint.current, hg.html.parse | headers:referer+user-agent | 未声明 |
| 13 | gimy.source（普通/启用） | 1.0.0/1.0.0 · 8188B | 4 静态 const；default=arrow-block | 默认函数引用 meta/eval/Function | S/D/P | hg.PluginError, hg.html.parse | headers:referer+user-agent | 未声明 |
| 14 | girigiri.source（普通/停用） | 1.0.0/1.0.0 · 8946B | 3 静态 const；default=arrow-block | 通过 | S/D/P | hg.PluginError | headers:origin+referer | 未声明 |
| 15 | hdmoli（普通/启用） | 2.0.0/2.0.0 · 9557B | 3 静态 const；default=function | 缺 mature:false | S/D/P | hg.PluginError, hg.codec.base64Decode, hg.endpoint, hg.endpoint.current, hg.html.parse | hg.codec.base64Decode; headers:referer+user-agent | 未声明 |
| 16 | hhkan.source（普通/停用） | 1.0.3/1.0.3 · 20402B | 12 静态 const；动态 const: CAT_TYPE、norm、trim 等 4 项；顶层: function cleanTitle；default=function | 动态 const: CAT_TYPE、norm、trim 等 4 项；顶层语句: function cleanTitle | S/D/P | hg.PluginError, hg.crypto.digest, hg.html.parse, hg.storage.delete, hg.storage.get, hg.storage.set | hg.crypto.digest; hg.storage.delete; hg.storage.get; hg.storage.set; headers:cookie+range+referer+user-agent | 未声明 |
| 17 | hjkk（普通/停用） | 1.0.1/1.0.1 · 8688B | 4 静态 const；default=function | 缺 mature:false | S/D/P | hg.PluginError, hg.codec.base64Decode, hg.codec.utf8Decode, hg.endpoint, hg.endpoint.current, hg.html.parse | hg.codec.base64Decode; hg.codec.utf8Decode; headers:referer+user-agent | 未声明 |
| 18 | huangguo（普通/启用） | 4.1.0/4.1.0 · 32247B | 7 静态 const；default=function | 缺 mature:false | S/D/P（settings×3） | hg.PluginError, hg.codec.utf8Encode, hg.crypto.aesDecrypt, hg.crypto.aesEncrypt, hg.crypto.hmac, hg.crypto.randomBytes, hg.settings.get | hg.codec.utf8Encode; hg.crypto.aesDecrypt; hg.crypto.aesEncrypt; hg.crypto.hmac; hg.crypto.randomBytes; hg.settings.get; headers:cookie+referer+user-agent | 未声明 |
| 19 | jdys（普通/启用） | 1.0.1/1.0.1 · 7876B | 3 静态 const；default=function | 缺 mature:false | S/D/P | hg.PluginError, hg.codec.base64Decode, hg.codec.utf8Decode, hg.codec.utf8Encode, hg.crypto.aesDecrypt, hg.endpoint, hg.endpoint.current, hg.html.parse | hg.codec.base64Decode; hg.codec.utf8Decode; hg.codec.utf8Encode; hg.crypto.aesDecrypt; headers:referer+user-agent | 未声明 |
| 20 | jisu.source（普通/启用） | 1.0.1/1.0.1 · 11674B | 6 静态 const；动态 const: HIDDEN_CHANNELS、norm、trim 等 4 项；顶层: function coverOf；default=arrow-block | 动态 const: HIDDEN_CHANNELS、norm、trim 等 4 项；顶层语句: function coverOf | S/D/P | hg.PluginError, hg.html.parse | headers:range+referer; fetchOption:query | 未声明 |
| 21 | jpyy（普通/停用） | 1.0.1/1.0.1 · 8377B | 4 静态 const；default=function | 缺 mature:false | S/D/P | hg.PluginError, hg.codec.hexEncode, hg.crypto.digest, hg.crypto.randomUUID, hg.endpoint, hg.endpoint.current | hg.codec.hexEncode; hg.crypto.digest; hg.crypto.randomUUID; headers:referer+user-agent | 未声明 |
| 22 | juzong.source（普通/启用） | 1.0.1/1.0.1 · 16521B | 10 静态 const；动态 const: norm、pageNo、trim；顶层: function mediaTypeOf、function unescapePercent、function base64Text；default=arrow-block | 动态 const: norm、pageNo、trim；顶层语句: function mediaTypeOf、function unescapePercent、function base64Text；默认函数引用 meta/eval/Function | S/D/P | hg.PluginError, hg.codec.base64Decode, hg.codec.utf8Decode, hg.html.parse, hg.log.warn, hg.storage.delete, hg.storage.get, hg.storage.set | hg.codec.base64Decode; hg.codec.utf8Decode; hg.storage.delete; hg.storage.get; hg.storage.set; headers:range; fetchOption:query | 未声明 |
| 23 | kxyy.source（普通/启用） | 1.0.0/1.0.0 · 15865B | 10 静态 const；动态 const: norm、trim、pageNo；顶层: function unwrapBody；default=arrow-block | 动态 const: norm、trim、pageNo；顶层语句: function unwrapBody | S/D/P | hg.PluginError, hg.html.parse, hg.log.warn, hg.storage.delete, hg.storage.get, hg.storage.set | hg.storage.delete; hg.storage.get; hg.storage.set; headers:range+referer+user-agent | 未声明 |
| 24 | mfdmgw.source（普通/启用） | 1.0.1/1.0.1 · 20497B | 10 静态 const；动态 const: CAT_MAP、norm、trim 等 4 项；顶层: function imageOf、function safeJson、function coverOf 等 6 项；default=function | 动态 const: CAT_MAP、norm、trim 等 4 项；顶层语句: function imageOf、function safeJson、function coverOf 等 6 项 | S/D/P | hg.PluginError, hg.html.parse | headers:referer+user-agent | 未声明 |
| 25 | netflixgc.source（普通/停用） | 1.0.1/1.0.1 · 15678B | 8 静态 const；动态 const: HIDDEN_CATS、norm、trim 等 4 项；顶层: function unwrapBody；default=arrow-block | 动态 const: HIDDEN_CATS、norm、trim 等 4 项；顶层语句: function unwrapBody | S/D/P | hg.PluginError, hg.codec.base64Decode, hg.codec.utf8Decode, hg.html.parse, hg.log.warn | hg.codec.base64Decode; hg.codec.utf8Decode; headers:range+referer+user-agent+x-requested-with | 未声明 |
| 26 | pianku.source（普通/启用） | 1.1.0/1.1.0 · 16955B | 9 静态 const；动态 const: norm、trim、pageNo；顶层: function appOf、function externalStream、function safeJson 等 5 项；default=function | 动态 const: norm、trim、pageNo；顶层语句: function appOf、function externalStream、function safeJson 等 5 项；默认函数引用 meta/eval/Function | S/D/P | hg.PluginError, hg.html.parse | headers:referer+user-agent | 未声明 |
| 27 | saohuo（普通/停用） | 1.0.1/1.0.1 · 8378B | 3 静态 const；default=function | 缺 mature:false | S/D/P | hg.PluginError, hg.endpoint, hg.endpoint.current, hg.html.parse | headers:referer+user-agent | 未声明 |
| 28 | tiantian（普通/停用） | 1.0.1/1.0.1 · 7599B | 4 静态 const；default=function | 缺 mature:false | S/D/P（allowInsecureHttp） | hg.PluginError, hg.codec.hexEncode, hg.crypto.digest, hg.endpoint, hg.endpoint.current | hg.codec.hexEncode; hg.crypto.digest; headers:cookie+user-agent; insecure-http-literal | 未声明 |
| 29 | wwgz（普通/停用） | 1.0.3/1.0.3 · 8605B | 3 静态 const；default=function | 缺 mature:false | S/D/P | hg.PluginError, hg.endpoint, hg.endpoint.current, hg.html.parse | headers:referer+user-agent | 未声明 |
| 30 | xiaohys（普通/启用） | 1.0.1/1.0.1 · 9725B | 3 静态 const；default=function | 缺 mature:false | S/D/P | hg.PluginError, hg.codec.base64Decode, hg.codec.hexEncode, hg.codec.utf8Decode, hg.codec.utf8Encode, hg.crypto.aesDecrypt, hg.crypto.digest, hg.endpoint, hg.endpoint.current, hg.html.parse | hg.codec.base64Decode; hg.codec.hexEncode; hg.codec.utf8Decode; hg.codec.utf8Encode; hg.crypto.aesDecrypt; hg.crypto.digest; headers:referer+user-agent | 未声明 |
| 31 | xingya（普通/停用） | 1.0.4/1.0.4 · 9976B | 3 静态 const；default=function | 缺 mature:false | S/D/P | hg.PluginError, hg.codec.base64Decode, hg.codec.utf8Decode, hg.endpoint, hg.endpoint.current, hg.settings.get, hg.storage.get, hg.storage.set | hg.codec.base64Decode; hg.codec.utf8Decode; hg.settings.get; hg.storage.get; hg.storage.set; headers:user-agent | 未声明 |
| 32 | yingxi.source（普通/启用） | 1.0.1/1.0.1 · 22781B | 11 静态 const；动态 const: CAT_TYPE、CAT_LABEL、LETTERS 等 6 项；顶层: for、function mediaTypeOf、function toMs；default=function | 动态 const: CAT_TYPE、CAT_LABEL、LETTERS 等 6 项；顶层语句: for、function mediaTypeOf、function toMs；默认函数引用 meta/eval/Function | S/D/P | hg.PluginError, hg.html.parse | headers:referer+user-agent | 未声明 |

## 重点项说明

- `anime1.source` v1.1.0，清单停用，S/D/P 齐全，模块契约通过。源码使用 `hg.html.parse`、`hg.PluginError` 与 `hg.http.fetch` 的 `cache` 兼容提示，但播放请求传入 `Origin` 和 `Referer`，当前会被请求头白名单拒绝。其元数据还声明 `User-Agent` 与 `Accept-Language` 默认头，宿主不会自动注入。
- `girigiri.source` v1.0.0，清单停用，S/D/P 齐全，模块契约通过。源码只依赖 HTTP、错误构造与 `cache` 提示，但请求中明确传入 `Origin` 和 `Referer`，当前同样会在请求参数校验阶段失败。元数据默认头也不会自动注入。
- `4kav`、`anfuns`、`aowu`、`apple`、`duanjutt`、`hdmoli`、`hjkk`、`huangguo`、`jdys`、`jpyy`、`saohuo`、`tiantian`、`wwgz`、`xiaohys`、`xingya` 的模块结构本身在 0.9.1 新规则下可通过，唯一准入阻塞是源码未显式声明 `mature: false`。它们仍分别受到请求头、加密编解码、存储、设置或无 HTTPS 路由等运行期问题影响。
- `auete.source`、`dpw.source`、`duanjutt` 仅实现 D/P，不实现搜索。`dpw.source` 与 `auete.source` 还使用顶层函数或动态初始化常量，`duanjutt` 主要卡在 `mature` 与请求头。
- 15 项模块结构失败的典型原因是把辅助函数放在顶层（如 `mediaTypeOf`、`safeJson`、`imageOf`）、使用 `const norm = ... => ...` 一类动态初始化、使用 `new Set` 或 `new Map`、出现顶层 `for`，或在默认函数中读取模块 `meta`。这些都需要改成工厂函数内部的局部定义或静态常量，不能通过宿主补丁绕过静态准入。

## 复跑与验证命令

```bash
node scripts/audit-hpp-compatibility.mjs --mirror-commit 0bb7c1110f717d8b20f47fd0e0b4e619173ae4f3
node scripts/audit-hpp-compatibility.mjs --mirror-commit 0bb7c1110f717d8b20f47fd0e0b4e619173ae4f3 --json
npm run typecheck
npx vitest run tests/unit/hpp-meta.test.ts tests/unit/hpp-runtime.test.ts
git diff --check
```

分析脚本只读取清单和公开源码文本，使用 `esbuild` 在工作树内把本地 `hpp-meta.ts` 的静态解析函数打包到内存后调用，不执行任何第三方插件代码。脚本需要只读网络访问固定提交的源码，不写源码缓存文件。

## 未完成风险与后续边界

- 本次是静态盘点，没有实际点击安装、启用、搜索、详情、解析或播放，也没有请求站点做探活。真实站点的重定向、WAF、验证码、地区限制、响应状态码、跨域名媒体和时长预算均未验证。
- 即使模块准入通过，当前请求头白名单与 `meta.defaultHeaders` 不注入的组合可能影响实际请求。放开白名单会扩大 SSRF、隐私和出站流量面，需单独评审，不应为兼容预览直接放宽。
- `hg.html.parse` 是受限 HTML/CSS 子集，静态扫描未发现常见选择器外的明显 DOM API，但没有执行真实页面解析，不能排除选择器、编码、模板标签或页面改版带来的差异。
- 32 个成人插件没有纳入逐项源码矩阵，仅按安装策略判定为不可安装。后续如需盘点成人插件，应单独隔离样本和用途，不应把本报告的普通插件统计外推到它们。
- 所有普通插件的许可证均未声明，聚合仓库也没有 LICENSE。上线分发或再发布前必须回溯各插件来源仓库与作者授权，当前矩阵只能证明“未发现声明”，不能证明“已获授权”。
