# MyTV LX Bridge Worker 模板（0.15.1）

本目录是私有 Bridge Worker `mytv-lx-bridge-beta` 的可审查模板，**不包含真实 token、账号密码、Tunnel ID 或 VPC service ID**。它只用于模板复制；不要把它当成 Pages 项目，也不要直接部署模板中的占位配置。

## 1. 文件

| 文件 | 说明 |
|---|---|
| `wrangler.beta.example.jsonc` | Worker 配置示例：`workers_dev=false`、`preview_urls=false`、VPC service 占位绑定 `LX_VPC` |
| `src/index.mjs` | Worker 入口：路径白名单、用户校验、请求/响应上限、20 秒超时、Bearer token 注入，并调用同目录出站观察器 |
| `src/egress-telemetry.mjs` | 默认关闭的 `mytv.egress.v1` 单行事件观察器，仅 `MYTV_EGRESS_WINDOW` 格式合法时输出顶层字段 |
| 仓库内 `tests/unit/lx-bridge.test.ts`、`tests/unit/lx-bridge-egress-telemetry.test.ts` | 纯本地 fetch mock 单测，不访问网络 |

## 2. 请求契约与安全边界

- 只通过 Pages 的 service binding 访问，内部入口为 `https://lx-resolver.internal/v1/<op>`；Worker 不配置公开路由。
- 只允许以下路径，且方法固定：

| Bridge 入口 | 方法 | ECS 对应路径 |
|---|---|---|
| `/v1/health` | `GET` | `/health` |
| `/v1/scripts` | `GET` | `/scripts` |
| `/v1/resolve` | `POST` | `/resolve` |
| `/v1/search` | `POST` | `/search` |
| `/v1/entity` | `POST` | `/entity` |
| `/v1/audio-info` | `POST` | `/audio-info` |
| `/v1/lyric` | `POST` | `/lyric` |

- 所有请求必须带 `x-mytv-user`，格式为 `[A-Za-z0-9._:-]{1,128}`；Bridge 会把它转发给 ECS。
- `POST` 仅接受未压缩的 JSON 对象，请求体上限 `1 MiB`；`GET` 不允许携带请求体；拒绝查询串、非白名单路径、非 `lx-resolver.internal` 主机。
- Bridge 自己注入 `Authorization: Bearer ${env.LX_TOKEN}`；忽略调用方传入的 `Authorization` 和 `Cookie`，不把它们转发给 ECS。
- ECS 请求超时 `20 s`；响应体上限 `4 MiB`；只透传 `200/400/404/413/502` 的安全 JSON 响应（502 用于保留解析失败码以触发跨协议回退），其他上游状态（重定向、401/403、其它 5xx）统一转换为脱敏错误。
- 错误响应统一为 `{ "ok": false, "code": "...", "message": "..." }`；不把上游详情、token 或直链返回给调用方。
- Worker 默认不写日志。仅当 `MYTV_EGRESS_WINDOW` 精确匹配 `^w-[0-9a-f]{12}$` 时，`src/egress-telemetry.mjs` 输出固定七字段 `mytv.egress.v1` 单行 JSON，未设置或非法值保持静默。该观察点只记录固定计数，不记录直链、查询串、请求头、响应头、请求正文、用户数据或 token，且不能证明整个网络侧零媒体。采集边界见 [EGRESS_WINDOW.md](../../scripts/direct-pilot/EGRESS_WINDOW.md)。Cloudflare 侧不要额外开启会泄露请求正文的日志。

> 说明：当前 ECS 服务自身的 JSON 请求体上限是 `256 KiB`，超过时 ECS 会返回 `413`。Bridge 的 `1 MiB` 是外层硬上限，实际业务请求以较小值为准。

## 3. 首次部署（仅 B）

先完成 `docs/music-0.15.1-deploy.md` 的 ECS 解析服务部署与 B 专用私有 Tunnel/VPC service 创建，再执行：

执行前在当前 shell 导出 `BETA_TUNNEL_ID` 为 B 私有 Tunnel UUID；若已存在同名 service，先核对后复用，不要重复创建。

```bash
npx wrangler whoami
npx wrangler vpc service list
npx wrangler vpc service create mytv-lx-resolver-beta \
  --type http \
  --tunnel-id "$BETA_TUNNEL_ID" \
  --ipv4 127.0.0.1 \
  --http-port 17895
```

把返回的 B 专用 VPC `service_id` 记录为 `LX_VPC_SERVICE_ID`（可用 `npx wrangler vpc service get "$LX_VPC_SERVICE_ID"` 复核），然后复制模板到仓库外的独立部署目录：

```bash
cp -R deploy/lx-bridge /tmp/mytv-lx-bridge-beta
cp /tmp/mytv-lx-bridge-beta/wrangler.beta.example.jsonc /tmp/mytv-lx-bridge-beta/wrangler.beta.jsonc
cd /tmp/mytv-lx-bridge-beta
```

`src/index.mjs` 通过相对 ESM 导入 `./egress-telemetry.mjs`，未新增 npm 包。复制模板时必须保留整个 `src/`，或至少同时复制 `src/index.mjs` 与 `src/egress-telemetry.mjs`。Wrangler 以 `main=src/index.mjs` 为入口解析本地相对模块，只复制入口文件会导致模块缺失，`deploy --dry-run` 应确认没有缺模块错误。若获准在采集窗口启用 `MYTV_EGRESS_WINDOW`，只设置合规窗口代号且不写入仓库，未配置时保持关闭。

编辑 `wrangler.beta.jsonc`，把 `REPLACE_WITH_BETA_LX_VPC_SERVICE_ID` 替换成上面的 `service_id`。保留 `name=mytv-lx-bridge-beta`、`workers_dev=false`、`preview_urls=false`，并确认 `vpc_services` 使用绑定名 `LX_VPC`。

```bash
node --check src/index.mjs
node --check src/egress-telemetry.mjs
npx wrangler deploy --dry-run --config wrangler.beta.jsonc
npx wrangler deploy --config wrangler.beta.jsonc
npx wrangler secret put LX_TOKEN --config wrangler.beta.jsonc
npx wrangler deployments list --name mytv-lx-bridge-beta
```

`wrangler secret put` 会交互式提示输入 token；只输入与 ECS `/etc/mytv-lx-resolver/env` 相同的 `LX_TOKEN`，不要把它作为命令行参数、env 文件或 Git 内容。记录部署后的 Worker Version ID 供回滚使用。

部署后确认：

- Worker 名称为 `mytv-lx-bridge-beta`，没有公开路由、`workers.dev` 或 Preview URL；
- VPC binding 为 `LX_VPC`，目标只指向 B 的 HTTP 17895 service；
- Worker Secret `LX_TOKEN` 已设置，且没有出现在任何仓库文件或日志中。

## 4. 本地测试

在仓库根目录执行，使用纯本地 fetch mock，不访问网络：

```bash
node --check deploy/lx-bridge/src/index.mjs
node --check deploy/lx-bridge/src/egress-telemetry.mjs
npx vitest run tests/unit/lx-bridge.test.ts tests/unit/lx-bridge-egress-telemetry.test.ts
```

测试覆盖：路径/主机/方法白名单、查询串拒绝、`x-mytv-user` 校验、`/v1/*` 到 ECS 路径映射、Authorization/Cookie 隔离、1 MiB 请求上限、20 秒超时错误映射、4 MiB 响应上限及非 JSON 响应拒绝。出站观察测试另覆盖默认关闭、固定七字段、发包前阻止与上游拒绝的区分、不可测字节保持 `null`、日志异常不影响业务及不输出敏感字段。

## 5. Pages B 绑定时机

只有 `mytv-lx-bridge-beta` 已成功部署且 Secret 已设置后，才在仓库根 `wrangler.beta.jsonc` 的 `services` 中添加：

```jsonc
{ "binding": "LX_RESOLVER", "service": "mytv-lx-bridge-beta" }
```

保留已有的 `HGHUB_BRIDGE`。**不要在 Bridge 尚未部署时先加绑定**，否则 B Pages 构建会失败。A 的根 `wrangler.jsonc` 不添加该绑定。

Pages B 侧调用契约必须是 `https://lx-resolver.internal/v1/<op>` 并带 `x-mytv-user`；当前本地 0.15.1 客户端已按此实现，发布前仍需复核构建产物中的 Worker 调用。

## 6. 回滚

`MYTV_EGRESS_WINDOW` 默认关闭，可先移除该变量停止采集，不影响旧业务。需要回退 Worker 时再执行以下步骤。

1. 先从 B Pages 的 `wrangler.beta.jsonc` 移除 `LX_RESOLVER` 并重新部署 B Pages；确认 `/api/music/*` 返回 `503 music_resolver_unavailable`。
2. 在独立部署目录查看版本并回退：

```bash
npx wrangler deployments list --name mytv-lx-bridge-beta
npx wrangler rollback <PREVIOUS_GOOD_VERSION_ID> \
  --name mytv-lx-bridge-beta \
  -m "rollback mytv-lx-bridge-beta"
```

3. 只有 Pages 已不再绑定该 Worker 后，才考虑删除 Worker 或 VPC service：

```bash
# 仅在确认 B 已彻底断开并通过审批后执行
npx wrangler delete mytv-lx-bridge-beta
npx wrangler vpc service delete "$LX_VPC_SERVICE_ID"
```

不要在 A 上复用本模板的 `service_id`、`LX_TOKEN`、VPC service 或 Tunnel；A 未来单独审批、单独部署。
