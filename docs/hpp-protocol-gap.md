# HGhub 官方协议与 MyTV 宿主对照

核对上游 [Minireel/HGhub 固定提交](https://github.com/Minireel/HGhub/tree/c8e001cc436796f5855e6a9ab43eb3bd6127b418)。以下路径均相对此快照。仅参考公开行为，未引入上游运行器源码或第三方插件。该提交根 LICENSE 为 PolyForm Noncommercial 1.0.0。插件各自的授权范围须独立核对。

## 1. 声明和执行

| 依据 | 上游行为 | MyTV 0.9.5.5 |
|---|---|---|
| docs/plugin-protocol/01-plugin-file.md 第 57–76 行，src-tauri/crates/hpp/src/model.rs 第 8–40 行 | 必需字段为 id、name、version、protocol。kind 默认 source。mature 为可选布尔 | 不为 ID、协议或版本猜值。允许缺分级进入人工复核；已明确成人或字段类型不合法时不可按普通内容安装。 |
| src-tauri/crates/hpp/src/runtime.rs 第 196–232 行 | 读取模块命名空间，核对 meta、default 并解析元信息 | 先用静态声明扫描器校验，再交专用 Worker 内的 QuickJS。支持表达式体箭头工厂和辅助函数，仍限制顶层动态求值。静态认可不保证实际加载。 |
| src-tauri/crates/hpp/src/prelude.js 第 149–166 行 | 工厂接收宿主对象，提供设置读取、异步存储、网络、HTML 等接口 | 设置按声明校验、普通用户在本设备覆盖。临时存储按单个插件客户端实例隔离，调用成功才提交，不跨重载持久化。 |
| src-tauri/crates/hpp/src/endpoints.rs 第 7–22、52 行起 | 按插件列出、选择和探测站点 | 保留安装时的精确 API 和媒体主机；未接入动态多站点探测，不能把 URL 拼接函数的存在视作已有线路。 |
| src-tauri/crates/hpp/src/network_policy.rs、media/refresh.rs | 网络策略和媒体刷新由宿主处理 | 保留现有同源代理、租约、DNS 校验和预算。仅支持已实现的媒体格式，不提供 WebView、Cookie 或媒体解密兼容层。 |

## 2. 如何看诊断

- 识别到清单仅表示能解析仓库入口。模块检查、普通内容审核、插件启停和聚合授权是四个不同步骤。
- 缺分级的模块仅在其余声明合规、生成副本仍在大小限制内时进入待审核。原文件未改动。版本更新不继承复核结论。静态解析与 QuickJS 报错分别处理。
- 设置项包含敏感字段时不收集凭据。仅提供普通文本、数字、开关与枚举。插件可以读取自己被赋予的设置，勿填写个人信息。临时存储不能用作账号或持久会话系统。
- 本机自检只执行 MyTV 自有样本。真实第三方站点访问能力和许可状态不能由模拟响应证明。

## 3. 后续验证

优先以获准使用的普通插件核对文本解析、分页、分集选择和播放器续播。多站点授权、持久化、正式登录集成和跨设备同步需另行设计。[七库复测](hpp-seven-repos.md)列出了入口计数及限制。
