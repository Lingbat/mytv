# 托管实例迁移与回退示例

本文件记录托管实例的操作边界。旧插件目录、其他环境和 D1 表结构不变。首次切换需要一次发布和服务重启，后续兼容插件的安装、启停、更新、回滚和移除走管理接口。

## 发布前

1. 在只读基线上记录现用 Pages 提交、Bridge 版本、系统服务文件、二进制和静态 registry 摘要。用原服务的 --check 和 --inventory 核对原有启用来源。保留其相对路径引用的文件及归档。不要把凭据或私密清单放进 Git。
2. 逐个环境分配独占状态目录。deploy/managed.conf 是 systemd drop-in 范例。StateDirectory 使服务用户在 ProtectSystem=strict 下可以写入该目录。保留原 PrivateTmp、回环监听、资源上限和网络限制。一个目录只允许一个服务进程写入。没有设置 HGHUB_STATE_DIR 时管理接口返回 503。
3. 在仓库根生成 Pages 构建产物（如 `npm run build:pages`），再进入 `services/hghub`，用相同版本的 `dev_host` 跑下列命令。`check-managed.mjs` 只监听空闲的本机 17896 端口，不得在正运行服务的机器上复用该端口。

```sh
export HGHUB_TEST_HOST=/absolute/path/to/dev_host
go test -race -count=1 ./...
go vet ./...
node --test bridge/worker.test.mjs
node bridge/check-pages.mjs
node bridge/check-managed.mjs
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o /tmp/mytv-hghub-011 .
```

## 切换与验收

先升级私有 Bridge，核对原 VPC 和服务令牌仍在、无公开路由。再发布对应环境的 Pages 客户端和 Worker，保留旧响应兼容。最后升级 ECS，加载 drop-in 并重启。首次启动从旧 registry 复制通过原审核且处于启用状态的版本到 plugins.json。停用项、未选版本和旧历史不会自动导入。以后仅使用托管目录。若已有 plugins.json 无法读取，启动应失败，禁止静默覆盖。静态 --inventory 不代表运行时目录。

对照普通和隐私来源数量、版本与分级，确认旧内容仍能播放。按应用验收文档用新 ID 测试完整生命周期。检查服务账号对状态目录权限、运行时内存、并发等待、重启后状态与锁定后目录释放。配置中插件源码、摘要、媒体权限及订阅地址随版本保存。普通账号跨重启恢复仅限同一代次，升级、回滚和启停均换代。旧普通运行目录不会自动清盘，应审查磁盘占用。私密临时目录在实例结束后回收。管理员明确锁定会撤销授权，异常关机、失联或自然过期可能要等服务清理。

## 回退

若来源串漏、原目录缺失、权限异常或播放回归，先停止管理写入，备份新状态目录，停用 drop-in，恢复旧二进制与匹配的 registry 和插件，重启并验证普通/私密目录。再回退对应环境的 Pages 及 Bridge 至已记录版本。不要把新版本的插件目录直接覆盖到旧 registry。回退期间托管的新插件不会出现在旧目录。保留备份用于后续复核。

## 第二实例（live）示例

使用 `deploy/mytv-hghub-live.service` 作为第二实例示例，运行账号 `mytv-hghub-live`。独立安装 hghub、dev_host 到 `/opt/mytv-hghub-live`。凭据文件 `/etc/mytv-hghub-live/service.env` 仅 root 可读，HGHUB_TOKEN 仅与对应环境的私有 Worker 对应。首次引导时使用已审核的普通来源插件目录，禁止跨环境读取个人数据。没有有效目录时保持启动失败，勿将不同环境的 `registry.json` 交叉链接。

执行 node bridge/render-live.mjs 输出 mytv-hghub-bridge-live 的 worker.mjs，绑定 HGHUB_VPC 至 mytv-hghub-live 及独立 HGHUB_TOKEN，关闭公开访问和预览。示例中第二实例使用回环端口 17897，默认实例使用 17896。第二实例为迁移的旧来源签发独立播放页票据，沿用逐次 CSP 校验。
