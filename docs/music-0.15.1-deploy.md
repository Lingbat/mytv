# MyTV 0.15.1 音乐后端 · B 站部署与回滚手册

> 仅作 0.15.1 集成后上线 B（`mytv-beta`）的操作手册。A（`mytv-live`）另行确认，不随本手册部署。
> 目前尚未执行任何 ECS/Cloudflare 变更；所有命令由用户审核后执行。

## 0. 组成

| 组件 | 位置 | 说明 |
|---|---|---|
| ECS 解析服务 | `mytv-lx-beta.service`，`127.0.0.1:17895` | `services/lx-resolver/server.mjs`（Node 24 + QuickJS）；状态目录 `/var/lib/mytv-lx-beta` |
| Cloudflare Bridge Worker | `mytv-lx-bridge-beta` | VPC/Tunnel 到 ECS 17895；Bearer `LX_TOKEN`；不公开路由 |
| Pages 绑定 | `wrangler.beta.jsonc` | `services: [{ "binding": "LX_RESOLVER", "service": "mytv-lx-bridge-beta" }]` |
| D1 | `mytv-cloudflare-beta` | 新迁移 `migrations/0015_music.sql`（仅新增表） |
| Pages | `mytv-beta.pages.dev` | 由 `dev` 推送触发构建 |

## 1. 发布前

1. 备份 B D1（导出 SQL + 记录 Time Travel 书签）：
   ```sh
   npx wrangler d1 export mytv-cloudflare-beta --remote --config wrangler.beta.jsonc --output /tmp/mytv-beta-before-0015.sql
   ```
2. 记录当前 Pages 提交、Bridge 版本与线上 `/sw.js` 版本，便于回滚。
3. 生成独立 `LX_TOKEN`（≥32 字节，不进 Git/wrangler 文件）：
   ```sh
   openssl rand -hex 32
   ```
4. 准备音源脚本（不入库，仅 ECS 状态目录）：LX 首选 `hebijunge/musicfree-plugins/plugins/lx.plugin.js`（六源合一 v1.7.3），备用 `pdone/lx-music-source` 的 `suyin`、`xinghai`、`qingliang`；MusicFree 先接 `maoerfm`、`qishui`（已实测可用），再评估 `kugou`/`migu`/`qq`/`netease`/`kuwo`/`bilibili` 与 `maotoumao` 官方 `Navidrome`/`WebDAV`/歌词插件。

## 2. ECS 解析服务（B）

```sh
# 以 root 准备运行用户与目录
useradd --system --home /var/lib/mytv-lx-beta --shell /usr/sbin/nologin mytv-lx-beta
install -d -m 0750 -o mytv-lx-beta -g mytv-lx-beta /var/lib/mytv-lx-beta /var/lib/mytv-lx-beta/scripts
install -d -m 0750 -o root -g mytv-lx-beta /etc/mytv-lx-beta
# 写入 /etc/mytv-lx-beta/service.env（0640 root:mytv-lx-beta）：
#   LX_TOKEN=<上面生成的值>
#   LX_STATE_DIR=/var/lib/mytv-lx-beta
#   PORT=17895
#   HOST=127.0.0.1
```

- 把 `services/lx-resolver/`（`lx-host.mjs`、`musicfree-host.mjs`、`server.mjs`、`package.json`/依赖 `quickjs-emscripten-core` 与 `@jitl/quickjs-singlefile-browser-release-sync`）部署到 `/opt/mytv-lx-beta`，Node ≥ 24。
- 将审核过的脚本放入 `/var/lib/mytv-lx-beta/scripts/`（只读，属主 root 或运行用户，禁止符号链接），按 `deploy/registry.example.json` 生成 `/var/lib/mytv-lx-beta/registry.json`（记录 `id/name/protocol/platform/version/file/sha256/enabled/priority/allowHosts/config`）。
- systemd 使用 `services/lx-resolver/deploy/mytv-lx-beta.service` 模板（不写密钥），`systemctl daemon-reload && systemctl enable --now mytv-lx-beta`。
- 自检：
  ```sh
  curl -s http://127.0.0.1:17895/health
  curl -s -H "Authorization: Bearer $LX_TOKEN" http://127.0.0.1:17895/scripts
  ```
- Cloudflare Tunnel：在现有 cloudflared 旁新增一条到 `http://127.0.0.1:17895` 的私有 Tunnel（不暴露公网），并建立 VPC service（参考 `mytv-hghub-service/deploy/mytv-beta-tunnel.service`）。

## 3. Cloudflare Bridge Worker（B）

- 新建私有 Worker `mytv-lx-bridge-beta`（`workers_dev=false`、`preview_urls=false`），`vpc_services` 绑定到上面的 LX Tunnel；`LX_TOKEN` 设为 Worker Secret。
- 仅转发：
  - `POST https://lx.internal/v1/resolve` → ECS `POST /resolve`
  - `POST https://lx.internal/v1/search` → ECS `POST /search`
  - `POST https://lx.internal/v1/lyric` → ECS `POST /lyric`
  - `GET  https://lx.internal/v1/scripts` → ECS `GET /scripts`
  - `GET  https://lx.internal/v1/health` → ECS `GET /health`
- Bridge 侧：校验 `x-mytv-user` 为合法用户 ID、请求体 ≤1 MiB、JSON、超时 20 s、响应 ≤4 MiB；上游只允许 200/4xx 白名单；所有转发带 `Authorization: Bearer <LX_TOKEN>`；不记录完整直链/查询串。
- 在 `wrangler.beta.jsonc` 增加：`{ "binding": "LX_RESOLVER", "service": "mytv-lx-bridge-beta" }`，重新构建 B。A 不添加该绑定。
- 临时替代（可选）：不建 Bridge 时，给 B Pages 服务端环境设置 `LX_RESOLVER_URL`（HTTPS）与 `LX_RESOLVER_TOKEN`（Secret），Worker 客户端支持该回退；两者都不配置时 `/api/music/*` 返回 503 `music_resolver_unavailable`。

## 4. D1 迁移（B）

```sh
# 备份后应用 0015（仅新增表）
npx wrangler d1 migrations apply DB --remote --config wrangler.beta.jsonc
# 核对表
npx wrangler d1 execute mytv-cloudflare-beta --remote --config wrangler.beta.jsonc \
  --command "SELECT name FROM sqlite_master WHERE name LIKE 'music_%';"
```

## 5. 发布与验收

1. `git push` 到 `dev`（SSH Host `github-dayedaqing`）触发 `mytv-beta` 构建。
2. 线上核对 `https://mytv-beta.pages.dev/sw.js` 版本/缓存修订，登录后：
   - `GET /api/music/search?q=晴天` 返回曲目（含 `id: mu_...`）且 D1 `music_tracks` 入库；
   - `POST /api/play {audioType:"music", itemId:"mu_...", streamId:"auto"}` 返回 `/p/<token>`，经代理播放 206/可听；
   - `POST /api/play/stop` 释放租约；`/api/play/renew` 续租正常；
   - `/music` 页面搜索、播放、收藏/最近、共享歌单显示；电台与点播原功能回归。
3. 抽样记录：解析服务 `/health` 脚本数、每个平台首次成功脚本/音质/耗时、直链 206、30 秒推进。

## 6. 回滚

1. 先摘除 B Pages 的 `LX_RESOLVER` 绑定（或移除 `LX_RESOLVER_URL`/`LX_RESOLVER_TOKEN`），重新构建/部署；`/api/music/*` 会明确返回 503，不影响电台/点播。
2. 停用/停止 `mytv-lx-beta.service`，停止 LX Tunnel 与 `mytv-lx-bridge-beta`。
3. D1 `music_*` 表是新增表，回滚代码无需删表；确认无页面引用后可按备份决定是否清理。
4. 若只是音源脚本故障：在 `registry.json` 中 `enabled:false` 或降级 priority，`POST /scripts/reload`（或重启服务）即可；不要覆盖旧脚本文件，保留 sha256 记录用于回退。
