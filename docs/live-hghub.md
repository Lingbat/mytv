# A 的 HGhub 部署

main 通过 GitHub Actions 构建 mytv-live。保留 A 的 D1 与 Pages 密钥，数据库迁移至 0012。HGHUB_BRIDGE 指向 mytv-hghub-bridge-live，由私有 VPC 服务 mytv-hghub-live 经隧道连接回环端口 17897。关闭 workers.dev 和预览链接。

A 使用独立系统账号、服务令牌和 /var/lib/mytv-hghub-live。普通来源的安装配置仅在首次启用时初始化，之后独立管理。不要复制 B 的个人授权、私密目录、缓存及收藏。客户端通过按次验证的播放页使用媒体域名，不加载 B 的站点域名清单。

回退时优先恢复 A 的前一 Pages 部署，保留数据库和插件目录，不反向删除表。B 继续使用 dev、独立数据库和 17896。
