# MyTV HGhub Service 0.11.0

位于 MyTV monorepo `services/hghub/` 的独立来源管理与运行服务。只监听 127.0.0.1:17896，复用原版 HPP 的 dev_host 标准输入输出协议。服务不会调用 media.prepare，也没有分片转发路由。设置 HGHUB_STATE_DIR 后启用持久目录和按账号隔离的运行时池。未设置时沿用每次调用新建进程的旧模式。需要跨请求 Cookie、持久登录、外部解析器或分片变换的来源暂不适用。

详见 [0.11 迁移与回退](deploy/managed.md)。下文的静态注册表仅用于首次迁移和兼容模式。

在 monorepo 中验证：先在仓库根执行 `npm run build:pages`，再运行 `(cd services/hghub && go test ./...)`、`node --test services/hghub/bridge/worker.test.mjs services/hghub/bridge/worker.refresh.test.mjs` 和 `node services/hghub/bridge/check-pages.mjs`。

## 运行

本项目只使用 Go 标准库。准备受信任的 HGhub dev_host，与本项目分别构建。上游宿主与插件遵循各自许可，不随本仓库分发。协议见 [CONTRACT.md](CONTRACT.md)，运维参考 [deploy/README.md](deploy/README.md)。

```sh
go test -race ./...
go vet ./...
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o hghub .
go run . --check registry.example.json
go run . --inventory registry.example.json
```

可用 HGHUB_TEST_HOST 指定受信任的本机可执行文件，运行 go test -count=1 ./... 增加离线虚构源实测。运行服务时以非 root 用户提供 HGHUB_TOKEN（至少 32 字节，建议高熵随机值），执行 ./hghub /absolute/path/to/dev_host /absolute/path/to/registry.json。--check 仅校验清单和文件，不执行插件。

## 来源登记

默认 registry.example.json 为空。每条记录有 id、name、version、file、sha256、enabled、rating、mediaHosts。示意见下，使用前替换占位符及摘要。普通目录只接受启用的 normal 来源。上游缺少 mature 字段时宿主可能默认 false，审核方必须另行核对来源；不允许根据宿主默认值自动登记。隐私目录仅接受 privateBuilds 中固定 ID 与摘要、rating 为 adult、运行时 mature 为 true 的来源。未审核记录不得启用。两个目录均需审核精确媒体域名。不要将隐私插件打包进 Pages 或提交到公开仓库。

```json
{"providers":[{"id":"demo.source","name":"示例","version":"1.0.0","file":"plugins/demo.js","sha256":"REPLACE_WITH_SHA256","enabled":false,"rating":"normal","mediaHosts":["media.example.com"]}]}
```

来源升级时并列登记新旧版本，服务启动时选取最高可用版本。禁用新版本并重启即可回退。启用的文件校验失败会使配置加载失败。限制 40 个活跃来源，单文件最多 2 MiB，所有启用版本共 32 MiB。禁止插件路径使用符号链接。配置与文件应由管理员管理，运行用户只读。每个媒体根域名须逐项登记，禁止通配符。域名变化会触发拒绝，审核后再加。MyTV 构建时另需许可实际使用的清单、重定向和分片域名。

## 运行限制

- 两个插件并发槽位，每次最多 16 秒。会话引用按用户、来源、父级绑定，最长 2 小时，最多 30000 条，容量满时淘汰最早签发的引用。进程重启后重新浏览获取。
- 仅支持列表首批，最多 40 个项目、20 条线路、每条 300 集、合计 600 集。独立面板不写入收藏、历史和账号同步。
- 服务端只校验输出的根媒体地址及 DNS，无权控制浏览器之后遇到的所有重定向，需配合浏览器 CSP。避免在日志中保存响应、令牌和签名参数。
- 服务端不托管 TLS 或公网入口。正式对接需要从 MyTV Worker 到该服务的受控 HTTPS 入口。调试阶段通过 SSH 本地转发。严禁直接暴露 dev_host 通用接口。

--inventory 离线列出选中的来源版本及根域名构建参数。清单中的根域名无法覆盖全部跳转和分片域名，需结合浏览器验收补齐。Linux 服务启动会关闭进程转储并清除环境中的服务令牌。宿主与服务仍共享运行账号，限加载已审核插件。

见 [验证与安全说明](docs/validation-and-security.md)。
