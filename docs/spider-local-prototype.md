# 本地 Spider 契约原型

此实验仅运行仓库内固定的合成逻辑，不加载插件、JAR、规则文件或网络地址，也没有连接生产服务。它验证两种运行时能否返回相同的示例结构，不证明 TVBox、影视仓、DRPY、Android 或任何真实插件的兼容性，也不证明播放可用。

在仓库根目录执行：

```sh
python3 scripts/media-lab/test-spider-contract.py
```

需要 Python 3、Node 和 `npm install` 后的现有 QuickJS 依赖，以及支持单文件源码启动的 Java 运行环境。测试在独立进程中运行 JVM 和 QuickJS，检查各八个固定输入；外层进程还有 15 秒上限。不会监听端口或请求网络。

两个程序从标准输入接受严格匹配的单行 JSON 固定样例：`{"op":"list"}`、`{"op":"detail","id":"item-1"}`、`{"op":"play","id":"episode-1"}` 和 `{"op":"timeout"}`。仅去掉末尾一个换行符，空格或额外行均不接受；其他输入统一返回 `invalid_request`；这是夹具选择器，不是通用 JSON API。标准输出为一行 JSON，成功为 `{"ok":true,"data":...}`，失败为 `{"ok":false,"error":{"code":"..."}}`。列表返回一个固定条目，详情返回一个固定剧集，播放仅返回 `fixture:synthetic` 占位符。错误样例包括未知操作和未知 ID；超时样例分别用可中断睡眠与 QuickJS 中断钩子触发，返回 `timeout`。

JVM 实验的线程取消只适用于这个配合中断的固定样例，不能作为任意 Java 代码的隔离保证。QuickJS 使用独立上下文、内存和栈上限及中断钩子，未暴露网络或宿主函数；这些措施也不构成对任意不可信插件的生产安全承诺。现有 `SpiderProbe.java` 的模拟方法和 `quickjs.mjs` 的微型规则是可行性探针；本原型并未实现它们之外的真实宿主 API。若未来探索独立运行服务，还需单独设计进程隔离、授权、网络限制、资源回收、协议和真实兼容性验证，本实验不部署此类服务。
