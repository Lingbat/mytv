# MyTV 0.14.2 电台在线目录本地验收

日期：2026-12-25（Asia/Shanghai）
范围：本地 `dev` 工作树；未提交、未推送、未部署，未触碰 `main`、B/A D1 或线上环境。

## 1. 交付范围

- `GET /api/radio/search`：认证后按需查询 Radio Browser，支持 `q`、`countryCode`、
  `language`、`genre`、`page`（1–20）、`limit`（≤24）；不导入完整目录。
- `GET /api/radio/facets`：返回国家 `{code,name}`、语言、分类筛选面。
- `GET /api/radio/art/:id`：同源受控台标代理；仅允许 `image/*`、最大 512KB、最多 2 次
  手动重定向并逐跳执行 `assertSafeUrl`，响应 `private, max-age=604800`。
- `GET /api/radio/catalog`：有台标源地址时返回同源 `/api/radio/art/<id>`，不再暴露原始
  台标地址。
- 新增 `0014_radio_directory.sql`：按需搜索缓存（3h）、分类缓存（24h）、目录台与目录线路表；
  目录台可经统一 `POST /api/play` 解析为 `radio:dir:<streamId>` 并走 `/p/<token>` 代理。
- 电台页面挂载时并行加载 catalog 与 facets；facets 失败不阻断本地目录。搜索词 ≥2 或任一
  地区/语言/分类筛选生效时，350ms 防抖请求在线目录并显示独立区块；初始不自动请求外部目录。
- 在线结果支持加载/空结果/超时/stale/不支持数量提示、台标代理、点击播放和当前台高亮；
  搜索词不写入 URL/localStorage，不输出日志。

## 2. 缓存、镜像与安全

- 镜像顺序读取；单镜像超时 3.5s，网络错误、HTTP 非 2xx、非数组或超限响应自动切换下一镜像。
- 全镜像失败时若有过期缓存返回 `stale:true`；无缓存返回 502。
- 只保留通过 `validateSourceUrl` 的 http/https 线路；`mms`、`rtsp`、`file`、私网地址等
  计入 `unsupportedCount`，不进入播放目录。
- 公共响应、D1 缓存载荷与日志不包含上游 URL、请求头、原始 favicon 或搜索词明文键。
- 目录台/线路在代理播放时重新校验仍存在；台标请求失败不泄露原地址。

## 3. 验收结果

| 项目 | 结果 |
|---|---|
| 后端目录测试 | 15/15 通过：空结果、缓存命中、镜像超时/500 回退、全失败 stale/502、unsupported 过滤、无 URL 泄漏、目录台播放、台标 MIME/大小/重定向/私网拦截、路由鉴权 |
| 电台页面测试 | 16/16 通过：facets 降级、防抖搜索参数、空/错误/超时、stale/unsupported、点击在线结果播放、筛选触发、竞态丢弃、销毁取消 |
| 本机 Chromium 电台链路 | 通过：本地 HLS 30s+、跨页不断播、视频/音频双向互斥、在线搜索按需触发、台标代理加载、在线结果播放、390px 布局 |
| `npm run typecheck` | 通过 |
| `npm test -- --maxWorkers=3` | 127 个测试文件、1,718 项全部通过 |
| `npm run build:pages:beta` | 本地构建通过，`wrangler.jsonc` 未改动，未部署 |

## 4. 状态

| 状态 | 结果 |
|---|---|
| 本地完成 | 0.14.0、0.14.1、0.14.2 |
| 已提交 | 否 |
| 已推送 | 否 |
| B 已部署 | 否 |
| A 线上实播 | 未做，本阶段未授权发布 |

未验证：0.14.3 账号收藏/最近收听/队列跨设备同步、0.14.4 续租/自动重连/健康检查、
0.14.5 真机锁屏/蓝牙键/遥控、0.14.6 长播与发布验收；真实 Radio Browser 线上镜像仅由单元
测试模拟回退语义，尚未在 B 线上做多地域/多时间窗口验收。
