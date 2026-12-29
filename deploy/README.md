# MyTV 解析服务部署模板（0.15.1）

本目录只存放部署模板和说明。**不要提交第三方 LX / MusicFree 脚本，也不要把 `LX_TOKEN`、Cloudflare 账号密码或真实 Tunnel/Service ID 写入仓库。**

完整 B 站发布顺序、D1 迁移、Bridge Worker、Pages 绑定、验收与回滚见 [`docs/music-0.15.1-deploy.md`](../docs/music-0.15.1-deploy.md)。

## 1. 端口与环境隔离

| 环境 | 监听地址 | 端口 | 说明 |
|---|---|---|---|
| B（beta） | `127.0.0.1` | `17895` | `deploy/mytv-lx-resolver.service` 默认值 |
| A（正式） | `127.0.0.1` | `17894` | 未来另行部署；在 A 自己的 `/etc/mytv-lx-resolver/env` 设置 `PORT=17894`，不得复用 B 的用户、目录、状态或 token |

服务只监听回环地址；由 Worker / 私有 Bridge 通过 `Authorization: Bearer $LX_TOKEN` 调用，`GET /health` 免鉴权。服务名固定为 `mytv-lx-resolver`，运行用户为 `mytv-resolver`。

## 2. 目录与权限

```text
/opt/mytv-lx-resolver/                         # 代码（只读；Node ≥24）
/etc/mytv-lx-resolver/env                      # root:root 0600，包含 LX_TOKEN / LX_STATE_DIR / PORT
/var/lib/mytv-lx-resolver/                     # 状态目录，服务用户可读/可进入
  registry.json                                # root:mytv-resolver 0640
  scripts/                                     # root:mytv-resolver 0750，第三方脚本不入库
    lx-main.js
    mf-qishui.js
```

`LX_STATE_DIR`、`registry.json`、`scripts/` 和脚本文件不允许是符号链接；脚本文件名只能是 `scripts/` 内相对 `.js` 路径，禁止 `..`、绝对路径和反斜杠。建议由 root 写入注册表和脚本，`mytv-resolver` 只读。

## 3. 用户、env 与注册表

```bash
getent passwd mytv-resolver >/dev/null || sudo useradd \
  --system --home-dir /nonexistent --shell /usr/sbin/nologin mytv-resolver

sudo install -d -o root -g mytv-resolver -m 0750 /opt/mytv-lx-resolver
sudo install -d -o root -g mytv-resolver -m 0750 /etc/mytv-lx-resolver
sudo install -d -o root -g mytv-resolver -m 0750 /var/lib/mytv-lx-resolver
sudo install -d -o root -g mytv-resolver -m 0750 /var/lib/mytv-lx-resolver/scripts
```

在交互式终端输入已在密码管理器生成的 token，避免真实值进入 shell 历史：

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

- `LX_TOKEN` 只放在 ECS 的 0600 env 文件和 Bridge Worker Secret 中，不入库、不下发浏览器、不写日志。
- `/health` 不要求 token；其余接口必须携带 `Authorization: Bearer <LX_TOKEN>`。
- 复制 `registry.example.json` 为 `/var/lib/mytv-lx-resolver/registry.json`，逐个替换为人工审核后的真实脚本：
  - `sha256`：`sha256sum /var/lib/mytv-lx-resolver/scripts/<file>` 的结果；
  - `protocol`：`lx` 或 `musicfree`；
  - `platform`：单平台或多平台逗号分隔（LX 多源可写 `kw,kg,tx,wy,mg,qs`）；
  - `priority`：数字越大越优先；
  - `allowHosts`：脚本上游 API 和最终媒体 CDN 的白名单（支持 `*.example.com`，禁止回环/私网/元数据地址）；留空仅表示允许所有公网域名，生产应显式配置；
  - `enabled: false` 的脚本仍会校验文件、sha256、priority 和 allowHosts，但不参与解析。

## 4. 部署代码与 systemd

从仓库根目录复制运行时文件到 `/opt/mytv-lx-resolver`（不要复制 `.git`、`dist`、本机 `node_modules`），然后在目标机安装生产依赖：

```bash
cd /path/to/mytv-checkout
sudo rsync -a --exclude .git --exclude dist --exclude node_modules ./ /opt/mytv-lx-resolver/
sudo chown -R root:mytv-resolver /opt/mytv-lx-resolver
cd /opt/mytv-lx-resolver
sudo npm ci --omit=dev
sudo chown -R root:mytv-resolver /opt/mytv-lx-resolver
```

模板默认 `ExecStart=/usr/bin/node`。若 ECS 的 Node 位于其他路径，先修改 unit 中的 `ExecStart` 并以 `command -v node` 核对，再安装：

```bash
sudo install -o root -g root -m 0644 deploy/mytv-lx-resolver.service /etc/systemd/system/mytv-lx-resolver.service
sudo systemd-analyze verify /etc/systemd/system/mytv-lx-resolver.service
sudo systemctl daemon-reload
sudo systemctl enable --now mytv-lx-resolver.service
sudo systemctl status mytv-lx-resolver.service --no-pager
```

- B：保持 env 中 `PORT=17895`。
- A：未来另行部署时使用独立账号/目录/状态/token，并在自己的 env 文件设置 `PORT=17894`；不要复用 B 的配置。
- 修改 `registry.json` 或脚本后校验重载：`sudo systemctl reload mytv-lx-resolver`（发送 `SIGHUP`）。重载会完整校验注册表和脚本；校验失败会保留上一个有效版本并记录脱敏错误。
- 只有更新代码、env 或 unit 时才执行 `sudo systemctl restart mytv-lx-resolver`。
- 滚动日志：`journalctl -u mytv-lx-resolver -f`。日志不打印完整直链、查询串、Authorization、脚本 config 或音乐元数据正文。

## 5. 部署后自检（仅回环，不对外开放）

```bash
curl -sS http://127.0.0.1:17895/health
sudo ss -ltnp | grep ':17895'
```

预期监听只有 `127.0.0.1:17895`，`/health` 返回 `service: "mytv-lx-resolver"`。再验证鉴权接口：

```bash
printf 'LX_TOKEN: '
read -r -s LX_TOKEN
printf '\n'
curl -sS -H "Authorization: Bearer $LX_TOKEN" http://127.0.0.1:17895/scripts
unset LX_TOKEN
```

`/scripts` 中各脚本的 `sha256`、`enabled`、`priority`、`allowHosts` 应与注册表一致。

## 6. Bridge Worker 与 Pages 绑定

- B 的私有 Bridge Worker 模板位于 [`deploy/lx-bridge/`](lx-bridge/README.md)，名称为 `mytv-lx-bridge-beta`。
- **部署顺序**：先部署 Bridge Worker 并设置其 `LX_TOKEN` Secret，再把 `{ "binding": "LX_RESOLVER", "service": "mytv-lx-bridge-beta" }` 加到仓库根 `wrangler.beta.jsonc` 的 `services`，否则 B 的 Pages 构建会因绑定不存在而失败。
- 当前根 `wrangler.beta.jsonc` **故意没有** `LX_RESOLVER`；在 Bridge 实际部署前不要提前添加。A 的 `wrangler.jsonc` 永远不要添加 B 的绑定。
- Bridge 的完整 VPC/Tunnel 命令、D1 迁移、页面验收与回滚见 `docs/music-0.15.1-deploy.md`。

## 7. 禁止事项

- 不要提交任何第三方 `.js` 脚本、真实 `LX_TOKEN`、云账号密码或私密配置。
- 不要把服务监听到 `0.0.0.0`，不要给 ECS/Bridge 开公开路由或预览 URL。
- 不要把 `LX_TOKEN` 写入 `wrangler.beta.jsonc`、前端构建变量或仓库。
- 不要用 `npm run deploy` 发布 B；该脚本面向 A/main。
