# MyTV HGhub systemd 部署样例

此目录提供 Linux x86_64、systemd 239 可参考的 unit 和人工运维步骤。这里没有连接或修改服务器，也没有执行部署。

## 运行边界

- 程序以专用非 root 账号 `mytv-hghub` 运行，unit 的 `ExecStart` 参数顺序与当前 Go 服务一致：HGhub host 二进制、registry JSON。
- 服务当前固定监听 `127.0.0.1:17896`。它只供本机调用，不对公网开放；其他机器暂时不能直接访问。后续如需私网调用，先设计私网入口、访问控制和防火墙策略，不要把监听地址改成 `0.0.0.0`。
- HGhub 来源调用可能需要出站网络。unit 不启用网络命名空间，通过 IPAddressDeny 限制链路本地地址与阿里云元数据地址，其他出站流量仍允许，部署后需确认系统支持并执行这些规则。入口仍限于回环地址；这不是出站网络隔离。
- `ProtectSystem=strict` 让主机文件系统对服务只读；`PrivateTmp=true` 为 HGhub host 创建的临时状态提供私有可写 `/tmp`。部署时确认 `/opt/mytv-hghub/hghub`、`/opt/mytv-hghub/dev_host` 及 registry 中引用的来源文件可由服务账号读取/执行。

## 首次配置

以下命令是部署参考，需在目标 Linux 主机由管理员执行。先检查账号是否已存在，避免覆盖现有账号：

```sh
getent passwd mytv-hghub || sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin mytv-hghub
sudo install -d -o root -g mytv-hghub -m 0750 /etc/mytv-hghub
sudo install -d -o root -g root -m 0755 /opt/mytv-hghub
```

将兼容 Linux x86_64 的服务二进制放到 `/opt/mytv-hghub/hghub`，确保该文件和 `/opt/mytv-hghub/dev_host` 对服务账号可执行；将 registry 与其 `file` 引用的普通来源文件放在 `/etc/mytv-hghub/` 下。registry 的来源路径必须是相对路径，服务会校验文件、摘要、版本和 `mediaHosts`。

创建 token 环境文件。服务要求 `HGHUB_TOKEN` 至少 32 字节；下面生成 64 位十六进制 token，命令只在目标机本地执行：

```sh
sudo sh -c 'umask 077; printf "HGHUB_TOKEN=%s\n" "$(openssl rand -hex 32)" > /etc/mytv-hghub/service.env'
sudo chown root:root /etc/mytv-hghub/service.env
sudo chmod 0600 /etc/mytv-hghub/service.env
```

registry 和来源代码不应由服务账号写入。示例权限：

```sh
sudo chown root:mytv-hghub /etc/mytv-hghub/registry.json
sudo chmod 0640 /etc/mytv-hghub/registry.json
sudo chown -R root:mytv-hghub /etc/mytv-hghub/providers
sudo find /etc/mytv-hghub/providers -type d -exec chmod 0750 {} \;
sudo find /etc/mytv-hghub/providers -type f -exec chmod 0640 {} \;
```

按实际 `registry.json` 中的来源路径调整最后两条命令。确保目录不可由 `mytv-hghub` 写入，避免服务加载到被该账号替换的来源文件。`service.env` 含 bearer token，不要纳入版本控制、日志或工单正文。

安装 unit 并启动：

```sh
sudo install -o root -g root -m 0644 deploy/mytv-hghub.service /etc/systemd/system/mytv-hghub.service
sudo systemd-analyze verify /etc/systemd/system/mytv-hghub.service
sudo systemctl daemon-reload
sudo systemctl enable --now mytv-hghub.service
sudo systemctl status mytv-hghub.service
sudo journalctl -u mytv-hghub.service -n 100 --no-pager
```

服务的 health API 也要求 bearer token 和 `X-MyTV-User`，不能用匿名 GET 当作探活验证。应用层接口只接受 POST；从已授权的本机调用方按接口契约执行认证探测。不要把 token 直接放进命令行参数或 shell 历史。

## 更新、回滚和停用

更新前保存当前 unit、二进制和 registry 的版本副本，并记录 SHA-256。先将新文件放到临时路径核对架构、权限和 registry 摘要，再原子替换目标文件。切换 registry 与对应来源文件时保持同一版本的一致性；之后执行：

```sh
sudo systemctl restart mytv-hghub.service
sudo systemctl status mytv-hghub.service
sudo journalctl -u mytv-hghub.service -n 100 --no-pager
```

如果启动失败或探测不通过，恢复先前的二进制、registry、来源文件和 unit 副本，然后运行：

```sh
sudo systemctl daemon-reload
sudo systemctl restart mytv-hghub.service
sudo systemctl status mytv-hghub.service
```

回滚前后不要复用被撤销或泄露的 token；如 token 暴露，应先替换环境文件中的 token，再重启服务并同步更新合法调用方。停止并取消开机启动：

```sh
sudo systemctl disable --now mytv-hghub.service
```

## 限制

- unit 不配置公网监听、反向代理、私网路由或防火墙规则；服务仅绑定本机回环地址。私网接入是后续独立配置事项。
- unit 不负责创建 registry、来源文件、账号或 token，也不核验来源内容是否经过业务审批。
- systemd 沙箱降低本服务写入主机的能力，但允许服务所需的出站网络；它不等同于来源代码的网络隔离。
- 部署前应在目标发行版核对 systemd 239 对 unit 指令的解析，并人工确认文件权限、SELinux/AppArmor 策略及宿主机网络策略。此样例未在目标主机验证。

### 启动前检查

在安装了受信任服务二进制的 ECS 上执行 `sudo sh deploy/preflight.sh`。预检会运行服务的离线 `--check`，不启动宿主。输出只报告检查结果。二进制中的回环地址字符串仅作静态提示，启动后仍需用 `ss -ltn` 核对 17896 只监听 127.0.0.1，并检查实际生效的 systemd 配置及服务用户的文件访问权限。离线回归使用 `sh deploy/test-preflight.sh`。

### 私有隧道（示例）

使用专属的远程管理 Tunnel，VPC HTTP 服务目标 127.0.0.1:17896。连接器安装在 /opt/mytv-hghub-tunnel/cloudflared。systemd 读取 /etc/mytv-hghub-tunnel/run.env，目录为 root 0700，文件为 root 0600，仅含 TUNNEL_TOKEN。与 HGhub 的令牌独立。安装 mytv-tunnel.service 后检查 systemctl is-active mytv-tunnel mytv-hghub 和 PATH=/opt/mytv-hghub-tunnel:$PATH sh deploy/tunnel-check.sh。只允许对应环境的 Worker 访问该 VPC 服务。连接器不配置公开主机名。

内部 Worker 示例配置为 bridge/wrangler.beta.example.jsonc，HGHUB_TOKEN 通过 Worker Secret 注入。运行 `node --test bridge/worker.test.mjs`。在仓库根完成 Pages 构建后，运行 `node services/hghub/bridge/check-pages.mjs` 复测实际 Pages 产物到模拟 VPC 的请求。部署后核对 Worker 的 workers.dev、预览 URL 都关闭，且仅绑定指定 VPC。停用时先移除对应 Pages 项目的 HGHUB_BRIDGE 并重新部署，再停用此项目专用的两个 systemd 服务。

### 来源检查和域名审核

`sudo python3 /opt/mytv-hghub/check-sources.py` 顺序检查启用来源的首页首项、首条线路和首集解析。结果仅代表该样本。检测会调用上游，每次最多占一个执行槽，不下载媒体。源返回空、超时或拒绝均不能推断整个站点不可用。不设置定时任务。

对无法取得可用直连流的解析请求，若优先诊断为未登记媒体主机，服务仅在本机 journal 写入 mytv_candidate、来源、版本和域名。域名是未经验证的外部输入，不写入准入表。检查最近一天的候选时，以有权限的账号执行以下命令。

```sh
set -o pipefail
journalctl -u mytv-hghub --since '24 hours ago' -o cat --no-pager | /opt/mytv-hghub/hghub --review /etc/mytv-hghub/registry.json
```

只在命令整体成功时使用结果。pending 为空表示当前版本在所选日志中没有可汇总事件。observations 是观察次数，重试也会计入。不能据此确定独立用户数或播放失败率。

对已有并经授权取得的 HLS 清单，可用 `python3 deploy/inspect-manifest.py < sample.m3u8` 离线盘点绝对引用及 URI 属性。相对路径依赖实际响应地址，子清单及重定向需另行核查。工具不访问外网，不保存原文。禁止把签名链接、Cookie 或完整清单贴到工单或 Git。

逐项核对具体作品和线路、域名归属、HTTPS、全部 DNS 地址、跨域响应、实际媒体类型和首帧。仅将审核通过的入口主机加入对应来源 mediaHosts。将已验证需直连的清单、跳转和分片主机加入对应环境的主机白名单并同步测试。分片主机不应仅因出现在清单中就获得解析入口权限。发布后检查受影响播放页的内容安全策略与客户端进度。未验证时保持拒绝。
