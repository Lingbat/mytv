# MyTV 0.9.5.5 七库静态复测

## 新版复核结果

与 0.9.5 基线对照，普通静态准入从 4 个入口（2 个不同 ID）增至 11 个入口（6 个不同 ID）。另有 24 个入口（23 个不同 ID）可由管理员复核，不会自动安装。第三方源码未运行，所有准入普通项均有受限请求头的静态线索，真实搜索和播放仍待验证。

| 仓库 | 入口 | 普通准入 | 待审核 | 显式成人且结构通过 | 结构不符 | 超限 |
|---|---:|---:|---:|---:|---:|---:|
| Beihaisir/HGhub-plugins | 1 | 0 | 1 | 0 | 0 | 0 |
| davncl-star/hghub-hongguo-plugins | 54 | 0 | 0 | 0 | 53 | 1 |
| leizhicheng00000/hghub-multi-source | 64 | 5 | 14 | 26 | 18 | 1 |
| leohenshuai/hghub-plugins | 22 | 0 | 1 | 18 | 2 | 1 |
| poisonhs/HGhub-Plugin | 33 | 4 | 0 | 9 | 20 | 0 |
| Rensr0/hghub-plugins | 7 | 0 | 7 | 0 | 0 | 0 |
| skfunghk/hghub-plugins | 12 | 2 | 1 | 6 | 3 | 0 |
| 合计 | 193 | 11 | 24 | 59 | 96 | 3 |

分级与结构是两个独立维度。源码声明普通 33 项、成人 104 项、未声明 56 项。表中按第一个判定结果互斥计数，结构不符和超限的条目也可能声明成人。重复插件 ID 不代表不同站点。本次复测使用下方固定提交的 GitHub 归档，在内存中只对清单引用的 JS 做静态分析。没有运行第三方代码，也未收录源码。

### 普通准入

- poisonhs/HGhub-Plugin · kxyy.source, dhvideo.source, auete.source, vivy.source
- skfunghk/hghub-plugins · anime1.source, girigiri.source
- leizhicheng00000/hghub-multi-source · anime1.source, auete.source, dhvideo.source, girigiri.source, kxyy.source

### 待审核

- Beihaisir/HGhub-plugins · yandex
- leohenshuai/hghub-plugins · xingya
- Rensr0/hghub-plugins · hhkan, duoduo, 101movies, djw123, djdq, aiyushort, kankanya
- skfunghk/hghub-plugins · local.kanju
- leizhicheng00000/hghub-multi-source · 4kav, anfuns, aowu, apple, duanjutt, hdmoli, hjkk, jdys, jpyy, saohuo, tiantian, wwgz, xiaohys, xingya

## 以下为 0.9.5 历史基线

下文记录旧版本准入与宿主能力。新版以本页上方的复测、[协议对照](hpp-protocol-gap.md)与[发布说明](0.9.5.5-release-notes.md)为准。

## 结论与边界

本次在 MyTV 0.9.5.x 基线 `8a6c59e111f32cb00cbc4d3bbe3eb2e5f87fa439` 上，只读盘点七个公开 GitHub 仓库的固定提交。共核对 **7 个仓库、193 个清单入口，193 个 JS 文本全部读取成功，缺失 0 个**。

- **官方协议声明**：193 个入口的静态 `meta` 均解析成功，193 个均为 `protocol: 1`，没有其他协议值。上游 README 对 HPP 1.0 / HGhub 的自述只作为背景，本盘点没有官方参考客户端做协议一致性认证。
- **MyTV 本地准入**：47 个入口通过严格模块结构校验，其中 43 个因源码 `mature: true` 被普通安装入口拒绝，只有 **4 个入口可安装为普通插件**。这 4 个入口对应两个重复 ID：`anime1.source` 与 `girigiri.source`，分别出现在 `leizhicheng00000/hghub-multi-source` 和 `skfunghk/hghub-plugins`。四者静态扫描都提示 `Origin` / `Referer` 请求头，当前代理只允许 `Accept` 与 `Content-Type`，因此仍没有端到端可播放样本。
- **依赖面**：最大缺口是 `hg.storage`（88 个入口涉及）、`hg.crypto`（40）、`hg.settings`（14）、`hg.env`（12）、`hg.cookies`（9）、`hg.webview`（6）与缺失的 `hg.codec.decodeText`（1）。请求头线索集中在 `Referer`（164）、`User-Agent`（159）、`Origin`（38）、`Accept-Language`（32）、`Range`（31）与 `Cookie`（11）。这些是文本扫描线索，不是运行结果。
- **许可**：只有 `davncl-star/hghub-hongguo-plugins` 提供根 `LICENSE`（GPL-3.0）并在 `package.json` 声明 `GPL-3.0-only`。其余六库未发现标准许可文件，且存在自定义限制或禁止复制声明。未将任何外部插件源码、媒体或测试夹具复制进本仓库。

审计脚本只对固定提交的 `raw.githubusercontent.com` 公开文本做只读 GET，源码仅在内存中做分词与静态解析，不导入、不执行、不探测上游站点、不下载媒体。扫描结果不落仓库文件。

## 固定提交

| 仓库 | 默认分支 | 固定提交 | 入口清单 | 清单条目 | 已读取 | 缺失 |
| --- | --- | --- | --- | ---: | ---: | ---: |
| `Beihaisir/HGhub-plugins` | `main` | `5b662d7322c1fb1dec62e143c17fb90d32377ea0` | `manifest.json` | 1 | 1 | 0 |
| `davncl-star/hghub-hongguo-plugins` | `main` | `dfe37a21f9b3827344f7e6a5c88b741912a488b7` | `dist/manifest.json` | 54 | 54 | 0 |
| `leizhicheng00000/hghub-multi-source` | `main` | `0bb7c1110f717d8b20f47fd0e0b4e619173ae4f3` | `plugins/_index.json` | 64 | 64 | 0 |
| `leohenshuai/hghub-plugins` | `main` | `620b205c04f917ac152e9cc22f0e907d807bd17c` | `manifest.json` | 22 | 22 | 0 |
| `poisonhs/HGhub-Plugin` | `main` | `e31f5e6c8786775edebc39b1035a2ddddb7043c2` | `manifest/manifest.json` | 33 | 33 | 0 |
| `Rensr0/hghub-plugins` | `main` | `6a5659aa738acef1cadfc2b6cff6c65eecef8deb` | `manifest.json` | 7 | 7 | 0 |
| `skfunghk/hghub-plugins` | `main` | `6ddcba2ac9a0d159ecf8833a0424a17480d094ea` | `manifest.json` | 12 | 12 | 0 |

`leizhicheng00000/hghub-multi-source` 的 `plugins/_index.json` 是数组格式，入口文件字段为 `file`。`davncl-star/hghub-hongguo-plugins` 的清单在 `dist/`，URL 相对于 `dist/`。`poisonhs/HGhub-Plugin` 的 URL 为 `../plugins/...`，按清单所在目录解析。其余对象格式清单使用 `plugins[].url`。

## 入口清单

以下为固定清单的全部入口 ID，按清单顺序列出。

- **`Beihaisir/HGhub-plugins`（1）**：`yandex`
- **`davncl-star/hghub-hongguo-plugins`（54）**：`zhenguojian.hongguo`、`zhenguojian.qingkong`、`zhenguojian.agedm`、`zhenguojian.cg51`、`zhenguojian.4kav`、`zhenguojian.apple`、`zhenguojian.avtoday`、`zhenguojian.hanime`、`zhenguojian.hdmoli`、`zhenguojian.hkdoll`、`zhenguojian.huangguo`、`zhenguojian.jpyy`、`zhenguojian.madou`、`zhenguojian.pornhub`、`zhenguojian.wwgz`、`zhenguojian.xhamster`、`zhenguojian.xingya`、`zhenguojian.beabox`、`zhenguojian.chaoliu`、`zhenguojian.heitao`、`zhenguojian.ikanbot`、`zhenguojian.jinguoduanju`、`zhenguojian.missav`、`zhenguojian.supjav`、`zhenguojian.jable`、`zhenguojian.xvideos`、`zhenguojian.spankbang`、`zhenguojian.eporner`、`zhenguojian.thumbzilla`、`zhenguojian.redgifs`、`zhenguojian.fyptt`、`zhenguojian.tikporn`、`zhenguojian.rouvideo`、`zhenguojian.swag`、`zhenguojian.huangdou`、`zhenguojian.huangju`、`zhenguojian.yeguo`、`zhenguojian.dsd`、`zhenguojian.guipian`、`zhenguojian.hanxiaoquan`、`zhenguojian.maoguo`、`zhenguojian.fanguo`、`zhenguojian.guanguo`、`zhenguojian.heguo`、`zhenguojian.xingguo`、`zhenguojian.huaguo`、`zhenguojian.niuguo`、`zhenguojian.wangguo`、`zhenguojian.faguo`、`zhenguojian.piguo`、`zhenguojian.wuguo`、`zhenguojian.dramasq`、`zhenguojian.tubesafari`、`zhenguojian.ixxx`
- **`leizhicheng00000/hghub-multi-source`（64）**：`4kav`、`91porn`、`anfuns`、`anime1.source`、`aowu`、`apple`、`auete.source`、`av321.source`、`av591.source`、`avjb`、`avtoday`、`bfzy.source`、`bl911`、`cg91.source`、`chengguo.source`、`dbku.source`、`dhvideo.source`、`dpw.source`、`duanju55.source`、`duanjutt`、`duobo`、`gimy.source`、`girigiri.source`、`haijiao`、`hanime`、`hanime16.source`、`haose`、`hdmoli`、`heiliao.source`、`hhkan.source`、`hjkk`、`hkdoll`、`hl365.source`、`hlws.source`、`huangguo`、`j18`、`javtiful.source`、`jdys`、`jisu.source`、`jpyy`、`juzong.source`、`kxyy.source`、`lovebox.source`、`madou`、`manko.source`、`mfdmgw.source`、`mrds`、`mwxk62`、`netflixgc.source`、`pianku.source`、`porna91`、`pornhub`、`pornlulu`、`porny`、`rou`、`saohuo`、`tangxin`、`tiantian`、`wwgz`、`xhamster`、`xiaohys`、`xingya`、`xx9`、`yingxi.source`
- **`leohenshuai/hghub-plugins`（22）**：`91porn`、`avjb`、`avtoday`、`bl911`、`duobo`、`hanime`、`haose`、`hkdoll`、`huangguo`、`j18`、`madou`、`mrds`、`mwxk62`、`porna91`、`pornhub`、`pornlulu`、`porny`、`rou`、`tangxin`、`xhamster`、`xingya`、`xx9`
- **`poisonhs/HGhub-Plugin`（33）**：`tangxin.vlog`、`av321.source`、`hanime16.source`、`juzong.source`、`hlws.source`、`chengguo.source`、`jisu.source`、`kxyy.source`、`dhvideo.source`、`auete.source`、`netflixgc.source`、`cg91.source`、`av591.source`、`huangguo.source`、`dbku.source`、`yingxi.source`、`hhkan.source`、`heiliao.source`、`hl365.source`、`pianku.source`、`dpw.source`、`lovebox.source`、`duanju55.source`、`mfdmgw.source`、`zy155.source`、`iqiyizy.source`、`ikunzy.source`、`lz.source`、`zy360.source`、`fhapi.source`、`zuida.source`、`vivy.source`、`yeguo.source`
- **`Rensr0/hghub-plugins`（7）**：`hhkan`、`duoduo`、`101movies`、`djw123`、`djdq`、`aiyushort`、`kankanya`
- **`skfunghk/hghub-plugins`（12）**：`javtiful.source`、`manko.source`、`local.kanju`、`gimy.source`、`cg91.source`、`hlws.source`、`anime1.source`、`girigiri.source`、`ppp.source`、`huangdou.source`、`chengguo.source`、`supjav.source`

## 源码分级

分级只取源码静态字面量 `meta.mature`。缺少布尔值不能被当作普通内容，也不能从清单的启停或名称推断。

| 仓库 | 普通 `mature:false` | 成人 `mature:true` | 缺少或非法 | 清单分级字段说明 |
| --- | ---: | ---: | ---: | --- |
| `Beihaisir/HGhub-plugins` | 0 | 0 | 1 | 清单无 `mature` 字段 |
| `davncl-star/hghub-hongguo-plugins` | 0 | 24 | 30 | 清单无 `mature` 字段，README 自述构建注入 `updateUrl` 与 `mature`（catalog 12 源），实际 24 个成人、30 个未写布尔值 |
| `leizhicheng00000/hghub-multi-source` | 16 | 32 | 16 | `_index.json` 有 `mature`，与源码 64 项一致 |
| `leohenshuai/hghub-plugins` | 0 | 21 | 1 | 清单无 `mature` 字段 |
| `poisonhs/HGhub-Plugin` | 14 | 19 | 0 | 清单无 `mature` 字段 |
| `Rensr0/hghub-plugins` | 0 | 0 | 7 | 清单无 `mature` 字段 |
| `skfunghk/hghub-plugins` | 3 | 8 | 1 | 清单无 `mature` 字段 |
| **合计** | **33** | **104** | **56** | 全部 193 项均有静态字面量 `meta`，无动态或缺失 `meta` 的条目 |

## JS 样本

样本覆盖七库，共 12 个，每个仓库至少 1 个。`S/D/P` 表示 `search.search`、`media.getDetail`、`media.resolvePlayback`，`H` 表示 `home.getSections`，`C` 表示 `catalog` 分类或列表，`E` 表示 `endpoints.list`。这些方法命中只证明源码存在对应入口，不证明上游可用或可播放。

| 仓库 | 样本路径 | 字节 | 分级 | MyTV 准入分类 | 模块形态 | 能力 | 静态依赖线索 |
| --- | --- | ---: | --- | --- | --- | --- | --- |
| `Beihaisir/HGhub-plugins` | `plugins/yandex.js` | 25683 | 缺少 | `missing-or-invalid-mature` | 默认函数，静态 `const` 3，无顶层阻塞 | SDP + HE | 缺 `hg.webview`；`Accept-Language`、`Referer`、`User-Agent`、`X-Requested-With`；声明 `features:webview` |
| `davncl-star/hghub-hongguo-plugins` | `dist/hongguo.js` | 352200 | 缺少 | `code-too-large` | 默认函数，动态 `const` 5，顶层阻塞 2 | SDP + HC | 缺 `hg.crypto.aesDecrypt`、`digest`、`randomBytes`、`randomUUID` 及 `hg.storage.delete/get/keys/set`；多种签名头和请求头；`credentials`、`redirect`；`requires:feature:cenc` |
| `davncl-star/hghub-hongguo-plugins` | `dist/4kav.js` | 15714 | 缺少 | `module-structure` | 默认函数，动态 `const` 1，顶层阻塞 1 | SDP + HCE | 缺 `hg.storage.delete/get/keys/set`；`Referer`、`User-Agent`；`credentials` |
| `leizhicheng00000/hghub-multi-source` | `plugins/4kav.js` | 9853 | 缺少 | `missing-or-invalid-mature` | 默认函数，静态 `const` 3，无顶层阻塞 | SDP + HCE | 无缺失宿主接口；`Accept-Language`、`Referer`、`User-Agent` |
| `leizhicheng00000/hghub-multi-source` | `plugins/huangguo.js` | 32247 | 缺少 | `module-structure` | 默认函数，含 `transformResource` | SDP + HC | 缺 `hg.crypto.aesDecrypt/aesEncrypt/hmac/randomBytes`、`hg.settings.get`；`Cookie`、`Referer`、`User-Agent` |
| `leohenshuai/hghub-plugins` | `plugins/91porn.js` | 55727 | 成人 | `module-structure` | 默认函数，动态 `const` 1 | SDP + HCE | 缺 `hg.cookies.clear`、`hg.env*`、`hg.storage*`、`hg.webview*`；`Origin`、`Range`、`Referer`、`User-Agent`；声明 `webview` |
| `poisonhs/HGhub-Plugin` | `plugins/auete.source.js` | 12805 | 普通 | `module-structure` | 块体箭头，动态 `const` 3 | DP + HC | 无缺失宿主接口；`Range`、`Referer`、`User-Agent` |
| `poisonhs/HGhub-Plugin` | `plugins/yeguo.source.js` | 28691 | 成人 | `module-structure` | 默认函数，动态 `const` 4 | SDP + HCE | 缺 `hg.crypto.aesDecrypt/digest`；`User-Agent`；`credentials` |
| `Rensr0/hghub-plugins` | `plugins/hhkan/hhkan.js` | 31688 | 缺少 | `missing-or-invalid-mature` | 默认函数，无动态 `const` 或顶层阻塞 | SDP + HCE | 缺 `hg.cookies.set`、`hg.crypto.digest`、`hg.storage.get/set`；`Cookie`、`Origin`、`Referer`、`User-Agent`；响应类型线索 `bytes` |
| `Rensr0/hghub-plugins` | `plugins/101movies/101movies.js` | 18492 | 缺少 | `missing-or-invalid-mature` | 默认函数，无动态 `const` 或顶层阻塞 | SDP + HCE | 缺 `hg.storage.get/set`；`Origin`、`Referer`、`User-Agent`；`credentials`、`query`；响应类型线索 `bytes` |
| `skfunghk/hghub-plugins` | `plugins/javtiful.source.js` | 13923 | 成人 | `adult-declared` | 块体箭头，无动态 `const` 或顶层阻塞 | SDP + HC | 无缺失宿主接口；`Referer`、`X-Requested-With` |
| `skfunghk/hghub-plugins` | `plugins/anime1.source.js` | 9898 | 普通 | `admitted-normal` | 块体箭头，无动态 `const` 或顶层阻塞 | SDP + HC | 无缺失宿主接口；`Origin`、`Referer`；当前仍会命中受限请求头 |

样本 SHA-256：

```text
Beihaisir/HGhub-plugins plugins/yandex.js 0e178215bf24ef8891b54d6c472f70238eca7880c9d172f52885f5ceccc7fa2e
davncl-star/hghub-hongguo-plugins dist/hongguo.js 580d12d09eade27986b653f40aeed4f29577b2a315a36eb6d9317a2ed09d6564
davncl-star/hghub-hongguo-plugins dist/4kav.js 733068b1c7dd67d6f8bcf40a1f02e8ce2d0c96611e01f4b13c78d4822ee2c8a3
leizhicheng00000/hghub-multi-source plugins/4kav.js 46363f55a0cd592817997e0160824b133b4ff59eed5eb50b50d171b43532d3a1
leizhicheng00000/hghub-multi-source plugins/huangguo.js 57a987366553acca704b25608d4892f52e107f50bd91fc6d0d7ab4549e8fb408
leohenshuai/hghub-plugins plugins/91porn.js 53b5beb244eac20212f0f535e0b0825e4a77706b14dd4832ffa39e97c73b87cd
poisonhs/HGhub-Plugin plugins/auete.source.js 1edad3058830b5b3180cd0ee89a6260a2faaed9b26af92b47a72b8a422aaa351
poisonhs/HGhub-Plugin plugins/yeguo.source.js 8f40cb3f39d19ea514fc659af2d30e8dbeb6aa9a7a3a21dd60e054ebd6cc2d6e
Rensr0/hghub-plugins plugins/hhkan/hhkan.js 2ef71a2f063d419df830cd3f8607dd0b8c28a3892a4acec2846b382de6829c93
Rensr0/hghub-plugins plugins/101movies/101movies.js dba6911ee1e6de0d0892daf7c68669d86e54db50c7e65ac3680e6747b5b24fb3
skfunghk/hghub-plugins plugins/javtiful.source.js c032d0f13c706514c47f2bfb6da8953304f439726c9f8c8b1c3fc1266f967cc9
skfunghk/hghub-plugins plugins/anime1.source.js a0f2ae26c865c99df696a873527206f75c585275b2498c65e93d07fa51cca2b8
```

## 官方协议、本地准入与依赖

### 协议声明

193 个入口均有静态字面量 `export const meta`，`meta.protocol` 全部严格等于数字 `1`。各仓库 README 对 HPP 1.0 的描述如下，仅作上游自述记录。

| 仓库 | `protocol:1` / 条目 | 源码 `meta` 静态解析 | 上游 README 自述 |
| --- | ---: | ---: | --- |
| `Beihaisir/HGhub-plugins` | 1 / 1 | 1 / 1 | HPP 1.0 单文件源 |
| `davncl-star/hghub-hongguo-plugins` | 54 / 54 | 54 / 54 | HPP 单档插件集，HGhub 0.0.13 / protocol 1 |
| `leizhicheng00000/hghub-multi-source` | 64 / 64 | 64 / 64 | HGhub 0.0.5 的 64 个 HPP 单文件插件 |
| `leohenshuai/hghub-plugins` | 22 / 22 | 22 / 22 | HGhub 片源合集 |
| `poisonhs/HGhub-Plugin` | 33 / 33 | 33 / 33 | 清单自述 HPP 1.0 单文件数据源 |
| `Rensr0/hghub-plugins` | 7 / 7 | 7 / 7 | HGhub 第三方片源插件，单文件 ES 模块 |
| `skfunghk/hghub-plugins` | 12 / 12 | 12 / 12 | HGhub 0.0.4+ 插件集 |

### MyTV 本地准入规则

`src/worker/lib/hpp-meta.ts` 的 `readHppRuntimeMeta` 是静态准入权威，要求 UTF-8 源码不超过 256 KiB。顶层只允许静态字面量常量、受限的命名静态辅助函数或块体箭头辅助函数、字面量 `export const meta`，以及默认函数或块体箭头工厂。顶层表达式、调用副作用、可变绑定、动态初始化、额外导出、生成器、表达式体箭头、默认函数或辅助函数引用模块 `meta` / `eval` / `Function` 等均被拒绝。

`meta` 必须有合法的 `id`、`name`、三段数字 `version`、`protocol: 1` 与布尔型 `mature`。安装入口进一步要求 `mature: false`。`davncl-star/hghub-hongguo-plugins` 的 GPL-3.0 许可与其余仓库的分级、协议无关，不能替代源码准入。

| 仓库 | 严格模块通过 | 可安装普通 | 成人已声明 | 模块结构拒绝 | 仅缺或非法 `mature` | 超过 256 KiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `Beihaisir/HGhub-plugins` | 0 | 0 | 0 | 0 | 1 | 0 |
| `davncl-star/hghub-hongguo-plugins` | 0 | 0 | 0 | 53 | 0 | 1 |
| `leizhicheng00000/hghub-multi-source` | 23 | 2 | 21 | 26 | 14 | 1 |
| `leohenshuai/hghub-plugins` | 18 | 0 | 18 | 2 | 1 | 1 |
| `poisonhs/HGhub-Plugin` | 1 | 0 | 1 | 32 | 0 | 0 |
| `Rensr0/hghub-plugins` | 0 | 0 | 0 | 0 | 7 | 0 |
| `skfunghk/hghub-plugins` | 5 | 2 | 3 | 6 | 1 | 0 |
| **合计** | **47** | **4** | **43** | **119** | **24** | **3** |

`模块结构拒绝` 是解析器第一阻塞分类，其中部分条目同时也缺少 `mature`，不能与分级表直接相加。`仅缺或非法 mature` 的 24 项模块结构可通过，只缺显式分级。超限的 3 项为 `davncl-star/.../dist/hongguo.js`（352200 B）、`leizhicheng00000/.../plugins/duobo.js`（389882 B）与 `leohenshuai/.../plugins/duobo.js`（389882 B）。

### 宿主接口与请求依赖

MyTV 当前 QuickJS 宿主面只有 `hg.http.fetch`、`hg.html.parse`、`hg.codec`（UTF-8、Base64、十六进制编解码）、`hg.PluginError`、无副作用 `hg.log.*` 与 `hg.endpoint`。`endpoint.current` 恒为 `null`，`endpoint.url()` 抛出 `UNSUPPORTED`。HTTP 只接受 `GET`、`HEAD`、`POST`，请求头只允许 `accept`、`content-type`，响应类型只允许 `json`、`text`、`arrayBuffer`，且上游状态必须为 200。`fetch` 选项只允许 `url`、`method`、`headers`、`body`、`responseType`、`timeoutMs`、`signal`、`cache`、`retry`、`maxBytes`。

下表“接口入口数”按每个仓库内涉及该根接口的唯一条目计数。请求头与选项数字是静态文本线索的条目命中数，注释或字符串也可能误命中，因此只能作为能力缺口线索。

| 仓库 | 未提供宿主接口（入口数） | 受限请求头线索（条目数） | 受限 `fetch` 选项线索 | 声明 `features` / `requires` | 仓库或测试依赖 |
| --- | --- | --- | --- | --- | --- |
| `Beihaisir/HGhub-plugins` | `hg.webview` 1 | `Referer` 1、`User-Agent` 1、`Accept-Language` 1、`X-Requested-With` 1 | 无 | `webview` 1 | 无 `package.json` 扫描项 |
| `davncl-star/hghub-hongguo-plugins` | `hg.storage` 54、`hg.crypto` 14、`hg.settings` 8、`hg.cookies` 3、`hg.env` 2、`hg.codec` 1、`hg.webview` 1 | `Referer` 52、`User-Agent` 54、`Accept-Language` 22、`Origin` 11、`Cookie` 4、`Authorization` 3 等 | `credentials` 42、`redirect` 2 | `webview` 1；`feature:cenc` 1、`feature:transform.segment` 1 | `package.json` 无 dependencies，Node `>=20`，含构建、单测、QuickJS、真机 smoke 脚本 |
| `leizhicheng00000/hghub-multi-source` | `hg.storage` 12、`hg.crypto` 12、`hg.settings` 3、`hg.env` 2、`hg.cookies` 1 | `Referer` 56、`User-Agent` 53、`Range` 11、`Origin` 9、`Accept-Language` 5、`Cookie` 4 | `credentials` 5、`query` 3、`redirect` 3 | `transform.segment` 1 | 入口均为单文件，无顶层 `import`；仓库内 app/harmony 产物未作为独立依赖纳入本审计 |
| `leohenshuai/hghub-plugins` | `hg.storage` 8、`hg.crypto` 4、`hg.env` 4、`hg.settings` 2、`hg.cookies` 1、`hg.webview` 1 | `Referer` 21、`User-Agent` 22、`Origin` 6、`Range` 6、`Accept-Language` 4 | `credentials` 6、`redirect` 2 | `webview` 1、`transform.segment` 1 | 无 `package.json`；README 自述部分移植自 `CoderL98/hghub-plugins` |
| `poisonhs/HGhub-Plugin` | `hg.storage` 7、`hg.crypto` 4 | `Referer` 20、`User-Agent` 20、`Range` 9、`Origin` 4、`Authorization` 1、`Cookie` 1 | `credentials` 2、`query` 3、`redirect` 1 | 无 | 无 `package.json` |
| `Rensr0/hghub-plugins` | `hg.storage` 5、`hg.crypto` 4、`hg.cookies` 3、`hg.env` 3、`hg.webview` 2 | `Referer` 6、`User-Agent` 6、`Origin` 3、`Cookie` 1、`Range` 1、`X-Requested-With` 1 | `query` 4、`credentials` 2、`charset` 1 | `webview` 1 | `plugins/hhkan/package.json` 仅测试 `devDependencies.jsdom: ^31.0.1`，无运行时依赖 |
| `skfunghk/hghub-plugins` | `hg.storage` 2、`hg.crypto` 2、`hg.cookies` 1、`hg.env` 1、`hg.settings` 1、`hg.webview` 1 | `Referer` 8、`Origin` 5、`Range` 3、`User-Agent` 3、`X-Requested-With` 2、`Cookie` 1 | `credentials` 1、`form` 1 | `api:crypto.hmac` 1 | 无 `package.json` |

补充事实：

- 193 个入口的顶层均未发现 `import`。
- 全量静态扫描命中 303 个动态顶层 `const` 名称，分布在 118 个入口；60 个入口存在顶层阻塞语句，主要是 `statement`（55 次，含 `globalThis` 等）、`for`（6 次）与 `let`（2 次）。这些入口与模块结构拒绝高度相关。
- 14 个入口使用 `transformResource`（`davncl-star` 3、`leizhicheng00000` 5、`leohenshuai` 4、`Rensr0` 2），当前工作树未发现对应运行器实现。声明 `webview` 的 4 个入口也没有 `hg.webview`。`feature:cenc`、`hg.env` 与 `hg.codec.decodeText` 同样不在当前宿主接口表内。
- 全量请求头静态线索前六为 `referer` 164、`user-agent` 159、`origin` 38、`accept-language` 32、`range` 31、`cookie` 11。另有多种站点自定义签名头，均不在当前请求头白名单。
- 全量 `fetch` 受限选项线索为 `credentials` 58、`query` 10、`redirect` 8、`charset` 1、`form` 1。

## 许可

仓库级许可来自固定提交根目录的公开文件与 `package.json`。源码内许可字段检查显示，193 个入口均未在 `meta` 或文件头声明许可。

| 仓库 | 仓库级许可或声明 | 源码内许可 | 建议 |
| --- | --- | --- | --- |
| `Beihaisir/HGhub-plugins` | 未发现 `LICENSE` / `COPYING` / `package.json` 许可字段，README 未给标准许可 | 未声明 1 / 1 | 按未授权处理，不复制源码、说明文字或资源，只保留链接与只读审计记录 |
| `davncl-star/hghub-hongguo-plugins` | 根 `LICENSE` 为 GPL-3.0，`package.json` 为 `GPL-3.0-only` | 未声明 54 / 54 | 复制或衍生分发前先做 GPLv3 copyleft 与上游移植来源审查，保留许可与 NOTICE，不将整仓代码直接并入 MyTV；`vendor/thl-sign.js` 等第三方材料需单独溯源 |
| `leizhicheng00000/hghub-multi-source` | 未发现标准许可文件或许可字段；README 含签名材料与打包说明，不应引用任何凭据 | 未声明 64 / 64 | 按未授权处理，只读清单与链接，不复制插件、APK/HAP、签名材料或脚本 |
| `leohenshuai/hghub-plugins` | 未发现标准许可文件或许可字段；README 自述包含对 `CoderL98/hghub-plugins` 的移植 | 未声明 22 / 22 | 按未授权处理，不复制源码；若要引入，需同时核对原作者及移植部分许可 |
| `poisonhs/HGhub-Plugin` | 未发现标准许可文件；README 有自定义免责声明，禁止商业、盈利用途及在特定地区传播 | 未声明 33 / 33 | 自定义条款不构成开源许可，不复制源码或打包分发 |
| `Rensr0/hghub-plugins` | 未发现标准许可文件，`plugins/hhkan/package.json` 无 license，README 明确禁止传播、分享、复制 | 未声明 7 / 7 | 按禁止复制处理，仅保留外部来源链接与静态事实，不复制源码或测试夹具 |
| `skfunghk/hghub-plugins` | 未发现标准许可文件；README 标注仅供个人学习与自用，版权归站点 | 未声明 12 / 12 | 按未授权处理，不复制源码；README 仅描述两个点的旧内容，与 12 项清单不一致，不能据此判断授权范围 |

## 建议

1. **继续坚持普通内容与当前准入边界**。4 个可安装普通入口只对应 `anime1.source`、`girigiri.source` 两个重复 ID，适合作为下一轮经明确授权后的静态预览与真实上游验证候选。两者仍需要当前白名单外的 `Origin` / `Referer`，在这些请求头获得单独授权与安全审查前，不应修改代理白名单或宣称可播放。
2. **不把缺少分级自动解释为普通内容**。24 个入口模块结构可通过但缺少 `mature`，应由上游显式补布尔值后再重新静态检查。56 个缺少或非法分级的条目继续保持拒绝，不能通过 MyTV 配置伪造 ID、协议或分级。
3. **不要为模块结构拒绝放宽运行器**。119 个入口存在顶层动态执行、动态常量或副作用，常见写法是顶层 `globalThis`、计算常量与 `for`。优先让上游把逻辑收进默认工厂或静态辅助函数。若需要适配第三方代码，只能在授权范围内做逐条人工改写与独立审查，不能让 Worker 在导入或启动时执行任意顶层代码。
4. **保持 256 KiB 上限与现有运行时预算**。3 个超限样本均有超过 350 KiB 的分发文件，当前没有提升上限的证据。宿主接口缺口按真实需求排序：先评估只读 `hg.http.fetch` 的受限请求头与选项，再讨论 `hg.storage` / `hg.crypto` / `hg.codec.decodeText`，`hg.settings`、`hg.cookies`、`hg.env`、`hg.webview` 继续单独设计最小能力与授权隔离。
5. **把 CENC、WebView 与分片变换作为独立能力评审**。`feature:cenc`、`webview`、`transform.segment` / `transformResource` 涉及登录态、浏览器权限、媒体解密或分片改写，不能通过放宽 HPP 授权或默认 HPP 授权解决。未完成设计前保持不可用。
6. **许可风险优先于兼容性**。只有 `davncl-star/hghub-hongguo-plugins` 有明确 GPL-3.0-only 声明，仍未验证其所有移植与 vendor 文件的来源许可。其余六库没有标准开源许可，且 `poisonhs`、`Rensr0`、`skfunghk` 有明确限制。MyTV 应继续以外部源订阅 + 静态准入为主，不把任何第三方代码、媒体地址或测试夹具复制进仓库。
7. **清单不能替代源码声明**。`Beihaisir` 的 README 写 1.2.0 / 12.5 KB，固定 JS 实际为 1.6.0 / 25683 B。`davncl-star` 的 30 个分发 JS 缺少 `mature`，12 个清单名称与源码名称不一致。`skfunghk` 的 README 仍只描述少量旧源，清单实际 12 项。上游分发页与 README 只能作为线索，ID、版本、分级和能力必须继续从源码静态解析并与清单核对。

## 复跑与未验证项

脚本：`scripts/audit-seven-repos.mjs`。

```sh
node scripts/audit-seven-repos.mjs --json
node scripts/audit-seven-repos.mjs --no-license
```

脚本导出 `REPOS`、`normalizeManifest`、`classifyGrade`、`classifyProtocol`、`classifyAdmission`、`rootApi`、`riskApi`、`analyzeSource`、`inspectRepositoryMetadata`、`formatMarkdown` 与 `aggregate`，供后续复核和自动化复用。运行需要访问 `raw.githubusercontent.com`，不需要将任何上游源码保存到仓库。

未验证项：七库插件在第三方宿主上的实际运行、搜索与播放链路、真实上游可达性、官方协议参考客户端互操作性、MyTV 浏览器内运行、网络授权、隐私隔离、登录态和真实媒体首帧。遵守本次只读边界，未执行、导入、探活或复制任何外部插件。
