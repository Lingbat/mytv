# 本地 Spider 契约原型

此实验仅运行仓库内固定的合成逻辑。它验证 JVM 和 QuickJS 的固定输出能否适配 MyTV 的列表、详情和线路候选数据。样例没有媒体，也没有连接生产服务。

在仓库根目录执行：

```sh
python3 scripts/media-lab/test-spider-contract.py
```

需要 Python 3、Node、项目现有的 QuickJS 依赖和支持单文件源码启动的 Java 运行环境。测试在独立进程中运行 JVM 和 QuickJS，分别检查十个固定输入，再将各自输出交给同一个 MyTV 数据适配器。每个进程有 15 秒上限。实验全程离线。

两个程序从标准输入接受严格匹配的单行 JSON 夹具选择器 `{"op":"list"}`、`{"op":"detail","id":"item-1"}`、`{"op":"play","id":"episode-1"}` 和 `{"op":"timeout"}`。进程最多读取 256 字节，仅去掉末尾一个换行符。未知操作、未知 ID、空格、额外行和超限输入返回 `invalid_request`。可中断睡眠与 QuickJS 中断钩子分别触发 `timeout`。标准输出为一行 JSON，成功为 `{"ok":true,"data":...}`，失败为 `{"ok":false,"error":{"code":"..."}}`。

| 固定操作 | MyTV 数据投影 | 契约验证 |
| --- | --- | --- |
| 列表 | `list`、`more`、卡片及来源选项 | 复用点播界面的 `mergeCandidates` 读取列表。影片与来源选项使用同一个固定命名空间内的 ID |
| 详情 | 同一影片 ID、`episodes` 标签、`episodesCount`、`related`，以及夹具专用的分集 ID 表 | 两个分集维持顺序。详情 ID 必须与所选卡片一致，分集 ID 必须唯一 |
| 线路候选 | 同一影片和分集 ID、`episodeIndex`、`lineCount`、带稳定 ID 与索引的候选项 | 逐条验证固定占位符后丢弃原值。候选项统一为 `fixture_only`、`playable: false`，不产生媒体地址或播放授权。分集错配和非夹具地址返回 `invalid_response` |

## 真实兼容的边界

| 类型 | 本地夹具覆盖范围 | 真实接入尚需验证 |
| --- | --- | --- |
| JVM / JAR | 标准库合成输出及可中断任务 | CatVod Spider ABI、具体依赖库、Android 专用 API 与宿主生命周期 |
| QuickJS / JS rule | 固定 JS 规则、内存与栈上限、中断钩子 | DRPY 或其他规则需要的宿主 API 和协议、异步行为及受控网络 |
| Type 4 / Python / Proxy | 并未运行 | 专用协议、运行环境与依赖须分别验证 |

JVM 的线程取消只适用于配合中断的固定样例。QuickJS 上下文未暴露网络或宿主函数。真实插件需另行验证独立进程隔离、授权、网络限制和资源回收，并使用已获授权的样本验证浏览、分集和媒体首帧。来源管理页面仍仅报告 Spider 声明的兼容性和阻塞原因。夹具适配器只位于 `scripts/media-lab`，未注册生产来源或新增 API。
