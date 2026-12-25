# MyTV 0.15.1 音乐后端 · B 站部署与回滚手册

> 适用范围：只上线 B（`mytv-beta`，`dev` 分支）。A（`mytv-live`，`main` 分支）本次不动。
> 本文是操作手册，不代表已经执行部署；所有 ECS、Cloudflare 与 D1 变更均需另行确认后执行。

## 0. 组件、路径与当前状态

| 组件 | B 环境配置 | 说明 |
|---|---|---|
| ECS 解析服务 | `mytv-lx-resolver.service`，`127.0.0.1:17895` | 运行用户 `mytv-resolver`；代码 `/opt/mytv-lx-resolver`；env `/etc/mytv-lx-resolver/env`；状态 `/var/lib/mytv-lx-resolver`，脚本在 `scripts/` |
| ECS 部署模板 | `deploy/mytv-lx-resolver.service` | `systemctl reload` 通过 `ExecReload=/bin/kill -HUP $MAINPID` 发送 `SIGHUP`，触发注册表重载 |
| 注册表示例 | `deploy/registry.example.json` | 真实 `registry.json` 只放在 ECS 状态目录，不入库 |
| 私有 Bridge Worker | `mytv-lx-bridge-beta` | 模板在 `deploy/lx-bridge/`；`workers_dev=false`、`preview_urls=false`；VPC 绑定 `LX_VPC` 指向 ECS 回环 17895 |
| VPC service | `mytv-lx-resolver-beta` | 通过 B 专用 Cloudflare Tunnel 访问 `127.0.0.1:17895`，不创建公开 hostname |
| Pages B 绑定 | 根 `wrangler.beta.jsonc` | **当前故意未添加** `LX_RESOLVER`；必须先在 Cloudflare 部署 Bridge Worker，再添加 `{ "binding": "LX_RESOLVER", "service": "mytv-lx-bridge-beta" }` |
| D1 | `mytv-cloudflare-beta` | 新迁移 `migrations/0015_music.sql`，只新增 `music_*` 表 |
| Pages B | `mytv-beta`（`https://mytv-beta.pages.dev`） | 由 `dev` 构建，构建命令 `npm run build:pages:beta`，读取 `wrangler.beta.jsonc` |

### 解析服务接口

- `GET /health`：免鉴权。
- `GET /scripts`、`POST /resolve`、`POST /search`、`POST /entity`、`POST /lyric`：必须带 `Authorization: Bearer <LX_TOKEN>`。
- 服务只监听 `127.0.0.1`；默认端口 B `17895`，A 未来独立部署时才用 `17894`，且使用独立账号、目录、状态和 token。

### Bridge Worker 接口

- Pages B 通过 service binding 调用内部入口 `https://lx-resolver.internal/v1/<op>`，并带 `x-mytv-user`。
- 只允许七个操作：`/v1/health`、`/v1/scripts`（`GET`），以及 `/v1/resolve`、`/v1/search`、`/v1/entity`、`/v1/audio-info`、`/v1/lyric`（`POST`）。
- Bridge 映射到 ECS：`/health`、`/scripts`、`/resolve`、`/search`、`/entity`、`/audio-info`、`/lyric`；每次调用都注入 Worker Secret `LX_TOKEN`，不把 Pages 侧 Authorization 或 Cookie 透传给 ECS。
- 校验 `x-mytv-user`（`[A-Za-z0-9._:-]{1,128}`）、JSON 请求体、`Content-Encoding`、查询串与路径白名单；请求体上限 `1 MiB`，上游超时 `20 s`，响应体上限 `4 MiB`；只保留安全 JSON 响应头，不记录直链、查询串、token 或请求正文。
- 当前 ECS 自身 JSON 请求上限为 `256 KiB`；超过时 ECS 返回 `413`，Bridge 会安全地保留该错误。不要依赖 Bridge 的 1 MiB 上限发送更大的业务请求。

## 1. 发布前：保护现场与备份

在仓库根目录（`dev`）执行；不要运行会指向 A 的 `npm run deploy`。

```bash
git status --short --branch
git fetch origin
git log -1 --oneline --decorate
```

1. 记录当前 B Pages 提交、线上 `/sw.js` 的版本/缓存修订、Bridge 版本（若已有）和 ECS 服务状态。
2. 备份 B D1，并记录 Time Travel 书签：

```bash
npx wrangler d1 export mytv-cloudflare-beta \
  --remote \
  --config wrangler.beta.jsonc \
  --output /tmp/mytv-beta-before-0015.sql

npx wrangler d1 migrations list DB --remote --config wrangler.beta.jsonc
```

预期：`0015_music.sql` 是唯一待应用迁移；若列表显示其他未应用迁移，先停下核对，不要盲目执行。

3. 生成独立高熵 `LX_TOKEN`（至少 32 字节，建议 48 字节十六进制），放入密码管理器，后续只写入 ECS 的 0600 env 文件和 Bridge Worker Secret：

```bash
openssl rand -hex 48
```

4. 审核本次要放进 ECS `scripts/` 的第三方 LX / MusicFree 脚本。第三方脚本不入库、不进 Pages 构建产物；记录版本、SHA-256 和人工审核的 `allowHosts`。

## 2. 部署 ECS 解析服务（B）

以下在 ECS 上以有 sudo 权限的管理员执行。先确认 Node 路径；模板默认 `/usr/bin/node`，版本要求 Node 24+：

```bash
node --version
command -v node
```

### 2.1 用户与目录

```bash
getent passwd mytv-resolver >/dev/null || sudo useradd \
  --system --home-dir /nonexistent --shell /usr/sbin/nologin mytv-resolver

sudo install -d -o root -g mytv-resolver -m 0750 /opt/mytv-lx-resolver
sudo install -d -o root -g mytv-resolver -m 0750 /etc/mytv-lx-resolver
sudo install -d -o root -g mytv-resolver -m 0750 /var/lib/mytv-lx-resolver
sudo install -d -o root -g mytv-resolver -m 0750 /var/lib/mytv-lx-resolver/scripts
```

推荐权限边界：`/opt/mytv-lx-resolver`、`registry.json` 和 `scripts/` 对 `mytv-resolver` 只读；`/etc/mytv-lx-resolver/env` 为 `root:root 0600`。systemd 以 root 读取 `EnvironmentFile` 后再降权到 `mytv-resolver`，所以服务账号无需直接读取 env 文件。

### 2.2 部署代码与依赖

在 ECS 上从已审核的仓库副本复制运行目录，不复制 `.git`、`dist` 和本机 `node_modules`：

```bash
cd /path/to/mytv-checkout
sudo rsync -a --exclude .git --exclude dist --exclude node_modules ./ /opt/mytv-lx-resolver/
sudo chown -R root:mytv-resolver /opt/mytv-lx-resolver
cd /opt/mytv-lx-resolver
sudo npm ci --omit=dev
sudo chown -R root:mytv-resolver /opt/mytv-lx-resolver
```

如果 ECS 的 Node 位于其他路径（例如 `/usr/local/bin/node`），记下 `command -v node` 的输出，安装 unit 时同步修改 `ExecStart`，然后执行 `sudo systemd-analyze verify`。

### 2.3 写入 env 文件

在 ECS 交互式终端输入已生成的 token，避免把真实值写进 shell 历史或仓库：

```bash
printf 'LX_TOKEN: '
read -r -s LX_TOKEN
printf '\n'
export LX_TOKEN
sudo sh -c 'umask 077; printf "LX_STATE_DIR=/var/lib/mytv-lx-resolver\nPORT=17895\nLX_TOKEN=%s\n" "$1" > /etc/mytv-lx-resolver/env' _ "$LX_TOKEN"
unset LX_TOKEN
sudo chown root:root /etc/mytv-lx-resolver/env
sudo chmod 0600 /etc/mytv-lx-resolver/env
```

`env` 只包含 `LX_STATE_DIR`、`PORT=17895`、`LX_TOKEN`。服务实际固定绑定 `127.0.0.1`，不需要 `HOST` 变量，也不要改为 `0.0.0.0`。

### 2.4 准备 registry 与脚本

把 `deploy/registry.example.json` 复制为 `/var/lib/mytv-lx-resolver/registry.json`，按真实脚本逐项替换；真实文件不提交到 Git：

- `file`：`scripts/` 内的相对 `.js` 路径；禁止绝对路径、`..`、反斜杠和符号链接。
- `sha256`：`sha256sum /var/lib/mytv-lx-resolver/scripts/<file>` 的结果。
- `protocol`：`lx` 或 `musicfree`。
- `platform`：单平台或逗号分隔的多平台（LX 多源可写 `kw,kg,tx,wy,mg,qs`）。
- `priority`：数字越大越优先。
- `allowHosts`：脚本上游 API 与最终媒体 CDN 的白名单；生产应显式配置，禁止回环、私网和元数据地址。留空仅表示不限制公网域名，不建议生产使用。

把审核过的脚本放入 `/var/lib/mytv-lx-resolver/scripts/`，并收紧权限：

```bash
sudo chown root:mytv-resolver /var/lib/mytv-lx-resolver/registry.json
sudo chmod 0640 /var/lib/mytv-lx-resolver/registry.json
sudo chown -R root:mytv-resolver /var/lib/mytv-lx-resolver/scripts
sudo find /var/lib/mytv-lx-resolver/scripts -type d -exec chmod 0750 {} \;
sudo find /var/lib/mytv-lx-resolver/scripts -type f -exec chmod 0640 {} \;
```

启动或 `SIGHUP` 重载时，服务会重新校验整个注册表和脚本；校验失败会保留上一版有效注册表并记录脱敏错误。

### 2.5 安装并启动 systemd

```bash
sudo install -o root -g root -m 0644 deploy/mytv-lx-resolver.service /etc/systemd/system/mytv-lx-resolver.service
sudo systemd-analyze verify /etc/systemd/system/mytv-lx-resolver.service
sudo systemctl daemon-reload
sudo systemctl enable --now mytv-lx-resolver.service
sudo systemctl status mytv-lx-resolver.service --no-pager
```

### 2.6 ECS 回环自检

```bash
curl -sS http://127.0.0.1:17895/health
sudo ss -ltnp | grep ':17895'
```

预期 `/health` 返回 `service: "mytv-lx-resolver"`，监听地址只有 `127.0.0.1:17895`。再检查鉴权接口：

```bash
printf 'LX_TOKEN: '
read -r -s LX_TOKEN
printf '\n'
curl -sS -H "Authorization: Bearer $LX_TOKEN" http://127.0.0.1:17895/scripts
unset LX_TOKEN
```

修改 `registry.json` 或脚本后，用 `systemctl reload`（发送 `SIGHUP`）而不是重启二进制：

```bash
sudo systemctl reload mytv-lx-resolver.service
sudo journalctl -u mytv-lx-resolver.service -n 80 --no-pager
```

只有更新 `server.mjs`/宿主代码、env 或 systemd unit 时才执行 `sudo systemctl restart mytv-lx-resolver.service`。

## 3. 创建私有 VPC service 与 Bridge Worker（B）

> 顺序要求：**先部署 `mytv-lx-bridge-beta`，再修改根 `wrangler.beta.jsonc` 添加 `LX_RESOLVER`**。Pages 构建会校验 service binding；若先加绑定而后部署 Bridge，B 的 Pages 构建会失败。

### 3.1 B 专用私有 Tunnel 与 VPC service

复用或创建 B 专用、无公开 hostname 的 Cloudflare Tunnel 连接器；连接器运行在 ECS 上，目标只指向回环 `127.0.0.1:17895`。若复用 B 现有私有 Tunnel，直接取其 UUID；若新建，在 Cloudflare 创建 remotely-managed tunnel 并在 ECS 安装 cloudflared，不配置公开 ingress hostname。不要为 ECS 创建公网 hostname，也不要把 A 的 tunnel/service 混入。

以仓库锁定的 Wrangler 4.176.0 为例（先 `npx wrangler whoami` 确认账号）。执行前在当前 shell 导出 `BETA_TUNNEL_ID` 为 B 私有 Tunnel UUID；若同名 service 已存在，先 `list` 核对，不要重复创建：

```bash
npx wrangler vpc service list
npx wrangler vpc service create mytv-lx-resolver-beta \
  --type http \
  --tunnel-id "$BETA_TUNNEL_ID" \
  --ipv4 127.0.0.1 \
  --http-port 17895

npx wrangler vpc service list
```

把创建返回的 `service_id` 记录为 `LX_VPC_SERVICE_ID`，并用 `npx wrangler vpc service get "$LX_VPC_SERVICE_ID"` 确认 type 为 HTTP、目标端口为 17895、只挂在 B 的私有 tunnel 上。`vpc` 在当前 Wrangler 中仍是 open beta，部署前以实际 CLI 帮助和输出核对。

### 3.2 复制并配置 Bridge Worker 模板

`deploy/lx-bridge/` 只是可审查模板，不要直接把它作为 Pages 项目。复制到独立的部署目录，再把示例配置复制为 `wrangler.beta.jsonc`：

```bash
cp -R deploy/lx-bridge /tmp/mytv-lx-bridge-beta
cp /tmp/mytv-lx-bridge-beta/wrangler.beta.example.jsonc /tmp/mytv-lx-bridge-beta/wrangler.beta.jsonc
cd /tmp/mytv-lx-bridge-beta
```

编辑 `wrangler.beta.jsonc`，把 `vpc_services[0].service_id` 的占位符替换为上面的真实 `service_id`。保留：

- `"name": "mytv-lx-bridge-beta"`
- `"workers_dev": false`
- `"preview_urls": false`
- `"vpc_services"` 绑定名 `LX_VPC`

不要把真实 token、账号密码或生产 service ID 写进仓库模板。

### 3.3 本地检查、部署与设置 Secret

```bash
node --check src/index.mjs
npx wrangler deploy --dry-run --config wrangler.beta.jsonc
npx wrangler deploy --config wrangler.beta.jsonc
npx wrangler secret put LX_TOKEN --config wrangler.beta.jsonc
npx wrangler deployments list --name mytv-lx-bridge-beta
```

`wrangler secret put` 只通过交互式输入接收 token，不要把 token 放在命令行参数里。部署完成后确认：

- Worker 名为 `mytv-lx-bridge-beta`；
- `workers_dev` 与 `preview_urls` 均为 `false`，没有公开路由；
- 只有 B 的 VPC service 绑定，且部署目录具备 `LX_VPC`；
- 记录当前 Worker 版本 ID，作为回滚目标。

Bridge 没有公开入口，不能用公网 `curl` 验收；后续通过 B Pages 认证请求做端到端验收。模板及本地单测见 `deploy/lx-bridge/README.md` 与 `tests/unit/lx-bridge.test.ts`。

## 4. 应用 B D1 迁移

仅在已确认账号指向 B、且已完成第 1 节备份后执行：

```bash
npx wrangler d1 migrations list DB --remote --config wrangler.beta.jsonc
npx wrangler d1 migrations apply DB --remote --config wrangler.beta.jsonc
npx wrangler d1 migrations list DB --remote --config wrangler.beta.jsonc

npx wrangler d1 execute DB --remote --config wrangler.beta.jsonc \
  --command "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'music_%' ORDER BY name;"
```

预期表为 `music_tracks`、`music_playlists`、`music_playlist_items`。迁移只新增表和索引，不修改既有表；A 的 `mytv-cloudflare-live` 不执行。

## 5. 添加 Pages B 绑定并发布

### 5.1 确认 Pages Worker 调用契约

在添加绑定前，确认 B 的 Pages Worker 已按 Bridge 契约调用（当前本地 0.15.1 代码已实现，发布前仍需复核构建产物）：

- service binding 请求地址为 `https://lx-resolver.internal/v1/<op>`；
- 带合法的 `x-mytv-user`；
- 不把 `LX_TOKEN` 或 `LX_RESOLVER_TOKEN` 下发到浏览器；
- 未配置绑定且未配置回退时，`/api/music/*` 应返回 `503 music_resolver_unavailable`。

若页面侧仍在调用未带 `/v1` 的旧路径或缺少 `x-mytv-user`，先完成客户端适配再添加绑定，否则 Bridge 会按路径/用户校验返回 404/401，B 音乐页会不可用。

### 5.2 修改根 `wrangler.beta.jsonc`（Bridge 已存在后才做）

在现有 `services` 数组保留 `HGHUB_BRIDGE`，再添加：

```jsonc
"services": [
  { "binding": "HGHUB_BRIDGE", "service": "mytv-hghub-bridge-beta" },
  { "binding": "LX_RESOLVER", "service": "mytv-lx-bridge-beta" }
]
```

不要把 `LX_RESOLVER` 加到根 `wrangler.jsonc`（A 配置）；也不要先用占位绑定触发 B Pages 构建。

### 5.3 本地验证并发布 B

```bash
npm run typecheck
npm test -- --maxWorkers=3
npm run build:pages:beta
git diff --check
```

确认本地 `dist/pages/_worker.js` 已包含音乐模块且未包含任何第三方脚本或 token。然后只推送 `dev` 触发 B 的 Pages 构建：

```bash
git push origin dev
```

不要执行 `npm run deploy`（该脚本面向 A/main），不要推 `main`。

### 5.4 线上验收

1. `https://mytv-beta.pages.dev/sw.js`：核对版本与 PWA 缓存修订已更新。
2. 登录 B，打开 `/music`：
   - 搜索返回曲目且不泄露 `meta`、`script_id` 或解析直链；
   - 选择曲目播放，经 `/p/<token>` 代理返回 `206`，至少推进 30 秒；
   - 暂停/恢复、Dock、收藏、最近收听、共享歌单不回归。
3. 接口层核对（需 B 登录会话、Cookie 与 CSRF，按页面流程发起）：
   - `GET /api/music/search?q=<关键词>&platform=kw` 返回 `200`；若返回 `503 music_resolver_unavailable`，检查 Pages 绑定、Bridge Secret 与 VPC/ECS 连通性；
   - `POST /api/play` 使用 `{"audioType":"music","itemId":"<mu_...>","streamId":"auto"}` 返回代理播放 URL，播放后调用 `POST /api/play/stop` 释放租约；
   - 电台、点播和其他既有功能回归。
4. 查看 `journalctl -u mytv-lx-resolver -n 100 --no-pager`：应只有脱敏的 `http_request`/`registry_reloaded` 等事件；日志中不得出现完整直链、查询串、Authorization 或 token。Bridge Worker 模板本身不写日志。

## 6. 回滚

按“先断开 B 调用，再回退 Bridge，最后停 ECS”的顺序执行；A 全程不动。

### 6.1 先回退 B Pages 绑定

1. 从根 `wrangler.beta.jsonc` 的 `services` 移除 `LX_RESOLVER`（保留 `HGHUB_BRIDGE` 以及 `d1_databases` 中的 `DB`）。
2. 重新构建/部署 B（`npm run build:pages:beta`，并由 `dev` 触发 Pages 构建）。
3. 确认 `/api/music/*` 返回 `503 music_resolver_unavailable`（若配置了 `LX_RESOLVER_URL` 回退，也一并移除其 Pages 服务端变量；不要把 token 暴露到前端）。

### 6.2 回退或删除 Bridge Worker

在独立部署目录中查看并回退到上一个已记录的稳定版本：

```bash
npx wrangler deployments list --name mytv-lx-bridge-beta
npx wrangler rollback <PREVIOUS_GOOD_VERSION_ID> \
  --name mytv-lx-bridge-beta \
  -m "rollback mytv-lx-bridge-beta"
```

只有在 B Pages 已移除 `LX_RESOLVER` 后才可停用/删除 Worker；确认不再需要 Bridge 时先删除 Worker，再删除 VPC service：

```bash
npx wrangler delete mytv-lx-bridge-beta
npx wrangler vpc service delete "$LX_VPC_SERVICE_ID"
```

如使用独立 cloudflared 连接器，确认没有其他 B 服务依赖后再停止它；不要停 A 的隧道或共享连接器。

### 6.3 回退 ECS 服务

```bash
sudo systemctl disable --now mytv-lx-resolver.service
```

如需恢复旧版代码/registry/scripts：先保留当前 `/var/lib/mytv-lx-resolver` 备份，再替换为上一版文件，执行：

```bash
sudo systemctl daemon-reload
sudo systemctl restart mytv-lx-resolver.service
sudo systemctl status mytv-lx-resolver.service --no-pager
```

仅回退注册表时，可在服务仍运行时恢复旧 `registry.json` 后执行 `sudo systemctl reload mytv-lx-resolver.service`（SIGHUP）；若注册表校验失败，服务会保留上一版有效快照。不要覆盖旧脚本而不保留 sha256 记录。

### 6.4 D1 与数据

`0015_music.sql` 只新增 `music_*` 表，代码回滚不要求删表。默认保留表和数据，避免误删；只有确认不影响既有站且已完成备份时，才另行评估是否清理。不要用回滚操作覆盖 B 现有非音乐表，也不要对 A 执行该迁移。

## 7. A 隔离与禁止事项

- A 使用 `mytv-live`、`main`、根 `wrangler.jsonc`、D1 `mytv-cloudflare-live`；A 的解析服务未来才使用独立端口 `17894`、独立用户/目录/状态/token/ Tunnel/VPC/Bridge。
- 本次不部署 A、不推 `main`、不运行 `npm run deploy`，不把 B 的 `wrangler.beta.jsonc`、D1、token 或状态目录复制到 A。
- 不要在根 `wrangler.beta.jsonc` 先写 `LX_RESOLVER`：先部署 Bridge Worker，再添加绑定。
- 不要将服务监听到 `0.0.0.0`，不要给 ECS 或 Bridge 创建公开 hostname/路由，不要将 bridge 设为 `workers_dev=true` 或 `preview_urls=true`。
- 不要提交第三方 LX/MusicFree 脚本、真实 `LX_TOKEN`、真实 Tunnel/Service ID、Cloudflare 账号密码或任何私密配置；不要记录直链、查询串、token 或请求正文。
- 变更后执行 `git diff --check`，并保留本次部署前的 D1 备份、Pages 版本和 Bridge 版本记录用于回滚。
