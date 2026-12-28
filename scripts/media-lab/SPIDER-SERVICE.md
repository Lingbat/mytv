# 固定夹具本地进程实验

`node scripts/media-lab/spider-service.mjs` 只使用 stdin/stdout JSON Lines，接受例如 `{"id":1,"engine":"quickjs","op":"list"}`，响应带同一整数 id，可能乱序。engine 仅 `jvm`、`quickjs`；op 仅 `list`、`detail`、`play`、`timeout`。输入不接受代码、文件路径、URL、插件或配置。每次请求启动新的固定夹具子进程，完成后退出；JVM 设 `-Xmx32m`，QuickJS 自身限制 8 MiB 和执行时间。仅合成 fixture target，不能播放。不要监听网络或接入生产。

服务限制输入每行 512 字节、输出 4096 字节、并发子进程 2、等待队列 8，满载返回 `busy`。每个子进程从启动起最多 5 秒，超时强杀；队列本身不计入这一时限，因此排队请求在最坏情况下还需等待前面的任务。QuickJS 和 JVM 的固定 timeout 案例分别在引擎内约 200ms 结束；外层 5 秒保护启动和进程故障。隔离仅是独立进程和固定输入约束，不是 OS 沙箱：没有容器、cgroup、系统调用限制或网络隔离，不能用于运行不受信任代码。

验证：`python3 scripts/media-lab/test-spider-contract.py`、`node scripts/media-lab/test-spider-service.mjs`；前者分别检查固定夹具和 MyTV 离线数据投影，后者通过服务检查两种引擎、超时、输入边界及满载。均为合成来源兼容性，不代表真实插件、真实上游、网络访问或播放兼容性。

`python3 scripts/media-lab/bench-spider-service.py` 每个引擎以并发 2 顺序发送 20 个 list 请求，50ms 采样服务及其后代 RSS 之和。一次本地测量（OpenJDK 21.0.13.1、Node 24.24.0）：JVM 9.58 秒，QuickJS 1.30 秒；两组总体峰值约 256.2 MiB。JVM 使用源码模式，每次启动含编译，数值不是常驻 JVM 吞吐；采样可能漏掉短暂峰值，RSS 相加可能重复计共享页。不同机器、CPU 配额、启动抖动和业务负载会改变结果。

对 2 核 2 GiB ECS，仅能据此判断这个并发 2 的合成实验值得进一步测量，不能据此承诺生产容量：还需在目标机器并与现有服务共载，测 CPU、完整进程树/cgroup 内存峰值、排队延迟、冷启动、长时间稳定性与故障恢复。真实插件和真实来源未测，不应据此部署或开放执行。
