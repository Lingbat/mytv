# 固定夹具本地进程实验

`node scripts/media-lab/spider-service.mjs` 只使用 stdin/stdout JSON Lines，接受例如 `{"id":1,"engine":"quickjs","op":"list"}`，响应带同一整数 id，可能乱序。engine 仅 `jvm`、`quickjs`；op 仅 `list`、`detail`、`play`、`timeout`。输入不接受代码、文件路径、URL、插件或配置。每次请求启动新的固定夹具子进程，完成后退出；JVM 设 `-Xmx32m`，QuickJS 自身限制 8 MiB 和执行时间。仅合成 fixture target，不能播放。不要监听网络或接入生产。

服务限制输入每行 512 字节、输出 4096 字节、并发子进程 2、等待队列 8，满载返回 `busy`。每个子进程从启动起最多 5 秒，超时强杀；队列本身不计入这一时限，因此排队请求在最坏情况下还需等待前面的任务。QuickJS 和 JVM 的固定 timeout 案例分别在引擎内约 200ms 结束；外层 5 秒保护启动和进程故障。隔离仅是独立进程和固定输入约束，不是 OS 沙箱：没有容器、cgroup、系统调用限制或网络隔离，不能用于运行不受信任代码。

验证：`python3 scripts/media-lab/test-spider-contract.py`、`node scripts/media-lab/test-spider-service.mjs`；前者分别检查固定夹具和 MyTV 离线数据投影，后者通过服务检查两种引擎、超时、输入边界及满载。均为合成来源兼容性，不代表真实插件、真实上游、网络访问或播放兼容性。

`python3 scripts/media-lab/bench-spider-service.py` 每个引擎以并发 2 顺序发送 20 个 list 请求，50ms 采样服务及其后代 RSS 之和。一次本地测量（OpenJDK 21.0.13.1、Node 24.24.0）：JVM 9.58 秒，QuickJS 1.30 秒；两组总体峰值约 256.2 MiB。JVM 使用源码模式，每次启动含编译，数值不是常驻 JVM 吞吐；采样可能漏掉短暂峰值，RSS 相加可能重复计共享页。不同机器、CPU 配额、启动抖动和业务负载会改变结果。

对 2 核 2 GiB ECS，仅能据此判断这个并发 2 的合成实验值得进一步测量，不能据此承诺生产容量：还需在目标机器并与现有服务共载，测 CPU、完整进程树/cgroup 内存峰值、排队延迟、冷启动、长时间稳定性与故障恢复。真实插件和真实来源未测，不应据此部署或开放执行。

## QuickJS 内置搜索调用（0.18.1 J1）

仅本地固定规则，默认关闭、未接入路由或生产：`search(input, version = RULE_VERSION)`。`input` 只接受精确的 `{keyword, page}`：关键词去除首尾空白后 1–64 字符、UTF-8 不超过 256 字节且无控制字符，`page` 为 1–50 整数。`version` 省略时使用唯一固定版本 `mytv-original-search-v1`，其他值抛 `unsupported_version`；返回 `{items:[{id,title}], more}`，来自固定合成目录的真实关键词匹配和每页 3 条分页。

限制：每次调用使用独立 QuickJS runtime，内存 8 MiB、栈 256 KiB、超时 200 ms、输出 8 KiB；输入仅经 `vm.newString`/`vm.newNumber` 传递，不拼接执行，不接受代码、路径、URL、网络或文件输入，访客没有对应 API。并发 2 是同一 Node 进程内未完成请求上限，超限返回 `busy`，不是并行执行能力；失败后销毁 runtime，后续请求可恢复。

未验项：只覆盖固定合成目录和本地内部测试，未验证真实来源、第三方规则、独立进程/OS 沙箱、多线程并行、浏览器环境或生产接入。拒绝不支持的版本只代表固定入口校验，不等于升级或回滚能力。

## Open Films 本地搜索实验（0.18.1 J3/J4）

仅本地固定源码实验，默认关闭、非生产，不连接生产、试点、第三方插件、网络或真实媒体。适配器只接受固定 `open-films.js` 的 `1.0.0`/`1.0.1` 两版源码并校验 SHA256。两版实际只改了元信息，目录内容相同，因此搜索或回退结果一致不能单独证明执行了目标版本。回退是当前 Node 进程内的适配器状态恢复，不涉及部署、持久化或线上切换。

本地复跑需要仓库历史中存在固定完整提交 `c753cec98a18a59796b38710f291729dee4032d9`，用于 `git show` 读取 `1.0.0`，工作树的 `public/plugins/open-films.js` 提供 `1.0.1`：

```sh
node_modules/.bin/vitest run --root scripts/media-lab open-films-search.test.ts
```

无需新增 vitest 配置，仓库默认 `vitest.config.ts` 不包含此本地实验。测试经真实 `runHpp` 执行并核对升级/回退后的源码版本，覆盖挂起激活被回退取消、篡改与未知版拒绝、分页、无 URL 泄漏及无网络请求。
