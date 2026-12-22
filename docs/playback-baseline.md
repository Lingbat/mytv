# 播放缓存实验前基线

`public/assets/playback-baseline.js` 为播放缓存实验提供页面内存内的本地对照基线。它只统计普通已启用来源的直播（`live`）、普通点播（`vod`）和 HPP（`hpp`）播放器事件，不改变播放、网络授权、缓存或隐私分级。

## 边界与隐私

- **仅本页面内存**：所有统计保存在模块级变量中，刷新、关闭页面或调用 `resetPlaybackBaseline()` 即清空。不写入 Cookie、Web Storage、IndexedDB、Cache Storage 或服务端数据库，也不发起任何网络请求。
- **不记录内容和地址**：只保存 `vod`、`hpp`、`live` 枚举和数值聚合。模块不读取媒体地址、标题、影片 ID、季集 ID、来源 ID、令牌或用户信息，事件对象和 `MediaError` 细节也不会进入统计。
- **拒绝隐私播放**：`video.dataset.privateMedia`、`data-private-media` 属性或祖先元素上的同类标记只要不是明确的 `0` / `false`，`observePlayback()` 就返回空清理函数，不注册监听器，也不产生任何计数。
- **不扩大授权**：本模块不申请播放地址、不启用来源、不改变 HPP 授权模型，也不接入隐私独立空间。接入方只应为普通已启用来源调用。

## 导出接口

```js
import {
  observePlayback,
  getPlaybackBaseline,
  resetPlaybackBaseline,
} from './playback-baseline.js';
```

### `observePlayback(video, kind)`

- `video`：支持 `addEventListener` / `removeEventListener` 的原生视频元素。
- `kind`：仅接受 `'vod'`、`'hpp'`、`'live'`，其他值抛出 `TypeError`；无效 `video` 同样抛出 `TypeError`。
- 返回值：幂等的清理函数。清理时移除全部监听器；若清理时仍有未结束的卡顿，会先记录其已持续时长并归入未恢复卡顿。
- 隐私媒体返回空清理函数，不注册监听器。
- 同一个视频元素可在多次加载、换线、重试之间复用同一观察器；`loadstart`、`emptied`、`ended` 会划分新的起播尝试。也可以在每次尝试创建新观察器，调用方必须在停止播放或卸载视图时执行清理函数。

### `getPlaybackBaseline()`

返回当前页面的聚合快照。每次都返回全新的普通对象，修改返回值不会影响内部统计。

```js
{
  startup: {
    attempts, successes, failures, successRate,
    totalMs, averageMs, p50Ms, p95Ms, minMs, maxMs,
  },
  stalls: {
    count, recovered, unrecovered, recoveryRate,
    durationSamples, totalMs, averageMs, p50Ms, p95Ms, minMs, maxMs,
  },
  failures: {
    count, startup, playback, recoveryRate,
  },
  recoveries: {
    count, stalls, failures,
  },
  byKind: {
    vod: { /* 与顶层相同的四个分组 */ },
    hpp: { /* 与顶层相同的四个分组 */ },
    live: { /* 与顶层相同的四个分组 */ },
  },
}
```

顶层是三种播放类型的合计，`byKind` 是各自分桶。三个分桶的计数相加等于顶层计数。

### `resetPlaybackBaseline()`

清空全部内存统计，不返回快照。已有观察器保留监听器，但重置前开始的未完成起播、卡顿、失败待恢复状态不会跨越重置边界拼接进新基线；重置后发生的新起播、卡顿和恢复继续计入。

## 指标口径

时间单位为毫秒，使用页面单调时钟测量。每个计时值四舍五入到整数毫秒；平均值、分位数和比率保留最多 1 到 4 位小数。

### 起播

- 观察开始时记录边界；首次 `play` 或 `loadstart` 中先发生者作为起播起点，避免把观察器挂载后的页面空闲时间算入首帧耗时。两者都已发生后，后续的 `play` 不会重置已开始的装载计时。
- 当前这次尝试第一次触发 `playing` 时，`startup.successes` 加一，并记录从起播起点到 `playing` 的耗时。
- `playing` 前若显式暂停，随后重新 `play` 会重新开始计时，暂停时长不计入起播耗时。
- 首次 `playing` 之前触发 `error` 记为一次起播失败：`startup.failures` 加一，同时计入 `failures.startup`。
- 暂停后恢复播放、或播放中再次 `playing`，不会重复记录起播。`ended`、`emptied` 或 `loadstart` 开启的新一次尝试会重新记录起播。

### 播放中卡顿

- 只有当前尝试已经成功起播（进入播放状态）后，`waiting` 或 `stalled` 才可能记为卡顿。
- 首帧之前的缓冲属于起播过程，不计为播放中卡顿。
- 事件到达时若 `video.paused`、`video.seeking` 或 `video.ended` 为真，直接过滤；起播前的同类事件也过滤。
- 同一次卡顿中的重复 `waiting` / `stalled` 只计一次。
- `stalled` 可能在缓冲区仍足够时触发；若随后出现 `timeupdate` 且没有暂停或跳转，说明播放继续推进，这次暂定卡顿会被撤销，不计入结果。
- 卡顿期间暂停或开始 seek 时结束当前卡顿，不记为恢复。失败、换载或清理时也结束当前卡顿。
- 卡顿结束后若再次 `playing`，`stalls.recovered` 加一，同时 `recoveries.stalls` 加一。
- `stalls.unrecovered = stalls.count - stalls.recovered`。`durationSamples` 是已经结束并写入时长样本的卡顿个数；持续中的卡顿会立即计入 `count`，其时长在结束、失败或清理时写入。

### 失败

- `error` 在当前尝试内去重，连续重复错误只算一次；恢复播放后再次出错可重新计数。
- 从未成功起播的尝试失败计入 `failures.startup`；已经起播后的错误计入 `failures.playback`。
- `failures.count = failures.startup + failures.playback`。
- 失败会终结当前尝试；后续通过 `loadstart`、`play` 或新的 `emptied` 重试仍属于同一观察器时，失败状态保留，直到下一次成功 `playing` 记作恢复。

### 恢复

- `recoveries.stalls`：卡顿后出现有效 `playing`。
- `recoveries.failures`：失败后出现有效 `playing`。若失败后重新装载并起播，同一次 `playing` 可同时产生一条新的起播成功样本和一条失败恢复。
- `recoveries.count = recoveries.stalls + recoveries.failures`。
- 暂停、seek 或用户离开导致的 `playing` 之前中断，不计入恢复。
- `stalls.recoveryRate = stalls.recovered / stalls.count`；`failures.recoveryRate = recoveries.failures / failures.count`。

### 空样本与分位数

- 没有样本时，计数类字段为 `0`；平均值、最小值、最大值、`p50Ms`、`p95Ms` 及各类比率为 `null`，不会伪报成 `0 ms` 或 `100%`。
- `p50Ms`、`p95Ms` 使用线性插值。为避免长时间页面产生无界数组，每个指标最多保留最近 4096 个耗时样本用于分位数；`totalMs`、`averageMs`、`minMs`、`maxMs` 始终按全部已完成样本累计。
- `successRate` 分母为已得出结果的起播尝试数（成功加失败），尚未起播也未报错就被清理的尝试不计入分母。

## 接入约定

- 仅在普通、已启用来源的播放器创建后调用；隐私专区、锁定态和未授权来源不要调用。模块内仍保留隐私标记兜底。
- 对于直播复用同一个 `<video>`：在视图初始化时观察一次，切台产生的 `emptied` / `loadstart` 会自动开始新尝试；视图销毁时调用清理函数。
- 对于点播和 HPP 每次尝试：可在一次 `play()` 生命周期内创建观察器并在 `cleanupPlayback` / 停止播放时清理；也可在整个详情视图生命周期复用观察器，依靠 `emptied` / `loadstart` 切分尝试。
- 本模块不自行加入 `public/assets/app.js`、`public/assets/vod.js` 或 PWA 资产清单；这些接入由主控统一完成。新增静态资产后，需要由主控把它加入 Service Worker 预缓存清单并通过 PWA 测试。

## 本地验证

```sh
npm run typecheck
npx vitest run --maxWorkers=3 tests/unit/playback-baseline.test.ts
git diff --check
```

单元测试覆盖：空样本、非法参数、隐私拒绝、无内容标识泄漏、起播与暂停过滤、播放中卡顿、重复事件去重、`stalled` 撤销、seek/pause 过滤、起播失败与播放失败、失败后恢复、按类型聚合、幂等清理、重置与跨重置边界。
