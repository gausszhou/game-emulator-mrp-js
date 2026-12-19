# @gausszhou/mrp-runtime

MRP 模拟器的 **Mythroad 运行时服务层（HLE Services）**：基于
`@gausszhou/mrp-core` 的 `AbiBridge` 与 `@gausszhou/mrp-pal` 端口，实现
图形、定时器、堆、基础系统 API、字体、音频与网络状态机的语义，并把这些服务
注册为跳板函数指针表上的 HLE API。本包保持 DOM-free，可在 Node 中测试。

> HLE API 名称与参数约定是项目 v1 合成约定；真实商业 MRP 的 API 名称 / 私有参数
> 由阶段 8 的黑盒追踪逐步映射到这些服务。`ApiCallRecord.result` 记录为 32 位
> 无符号数（`-1` 显示为 `0xffff_ffff`），Guest 侧寄存器按位解释。

## 装配

```ts
import { AbiBridge } from "@gausszhou/mrp-core";
import { MrpRuntime, BitmapFont } from "@gausszhou/mrp-runtime";

const bridge = await AbiBridge.create();
const runtime = new MrpRuntime({
  bridge,
  clock,          // 可选：pal Clock（默认 performance.now()）
  audio: sink,    // 可选：pal AudioSink
  font: new BitmapFont({ glyphs }), // 可选：或 GlyphResolver
  width: 240,
  height: 320,
  vfs,            // 可选：资源 VFS（默认空 VFS）
  networkDriver,  // 可选：网络驱动（阶段 7 接入浏览器异步 I/O）
});
// 宿主循环：runtime.pollTimers() / runtime.dispatchEvent() / runtime.flushAudio()
//           const frame = runtime.framebuffer.snapshotBytes() / .toRgba()
```

## 服务模块

| 模块 | 导出 | 说明 |
|---|---|---|
| `heap.ts` | `HeapAllocator` | 堆区（`0x0060_0000` 起 8MB）8 字节对齐首次适配分配 / 合并 / 泄漏检测；块头写入 Guest 内存 |
| `framebuffer.ts` | `VgaFrameBuffer` | RGB565 虚拟显存镜像 + 脏矩形 + `flush()` 回写 Guest 内存（复用整屏回写缓冲，避免逐次分配；`takeCommittedRegion()` 汇总本帧已提交区域）；清屏、点、线、矩形、填充、位图、`toRgba()` |
| `timers.ts` | `TimerQueue` | 按 `(dueAt, 插入序)` 排序的定时器队列；周期定时器从触发时刻重排，不补发积压；`shift(offsetMs)` 用于暂停 / 恢复平移未触发条目 |
| `font.ts` | `BitmapFont` / `FontRenderer` | 1bpp 行位图字形、resolver 缓存、多行 / 缩放文字绘制；字形数据由宿主注入 |
| `audio.ts` | `AudioService` | 有界环形缓冲（默认 64KiB）+ 小端 16 位 PCM 转 `Int16Array` 交给 `AudioSink`；音量 0..100 → 0..1 |
| `network.ts` | `NetworkStateMachine` | Socket 状态机（CLOSED / CONNECTING / CONNECTED / ERROR）+ 收 / 发环形缓冲 + 网络事件队列；可注入 `NetworkDriver`（通过 `bind(host)` 异步回报连接 / 数据 / 错误 / 断开） |
| `guestMemory.ts` | 读写助手 | Guest C 字符串（上限 4096 字节）与批量字节读写（上限 16MB） |
| `runtime.ts` | `MrpRuntime` | 装配以上服务并注册下表的 HLE API |

## HLE API 一览（按注册顺序）

坐标与计数参数按 `i32` / `u32` 解释；成功通常返回 0 或非负计数，失败返回负数
（记录中为 32 位无符号）。`pointer` 参数均做地址范围与映射校验。

### 堆

| API | 参数 → 返回 | 说明 |
|---|---|---|
| `mrc_malloc` | `size: u32 → pointer` | 8 字节对齐分配并清零 payload；`size=0` 或失败返回 0 |
| `mrc_free` | `ptr: pointer → i32` | 释放并合并相邻空闲块；`ptr=0` 为 no-op；非法 / 重复释放返回 -1 |

### 图形（每次调用后自动 `flush()` 到 Guest 显存）

| API | 参数 → 返回 | 说明 |
|---|---|---|
| `mr_clearScreen` | `color: u32 → i32` | 全屏填充 RGB565 |
| `mr_setPixel` | `x, y: i32, color: u32 → i32` | 越界裁剪；输出 0 |
| `mr_drawLine` | `x0, y0, x1, y1: i32, color: u32 → i32` | Bresenham，裁剪 |
| `mr_drawRect` | `x, y, w, h: i32, color: u32 → i32` | 边框；负宽高返回 -1 |
| `mr_fillRect` | `x, y, w, h: i32, color: u32 → i32` | 填充，裁剪 |
| `mr_drawBitmap` | `x, y, w, h: i32, src: pointer → i32` | 从 Guest 内存读 RGB565 位图并拷贝（裁剪）；源不可读返回 -1 |
| `mr_drawText` | `x, y: i32, text: pointer, color: u32 → i32` | 需要宿主注入字体；读取 UTF-8 / ASCII C 字符串绘制；无字体返回 -1 |

### 定时器

| API | 参数 → 返回 | 说明 |
|---|---|---|
| `mr_timerAdd` | `delayMs, intervalMs: u32, callback: pointer → i32` | `intervalMs=0` 一次性，否则周期；回调地址必须在代码区（Thumb 低位允许）；返回定时器 ID，非法返回 -1 |
| `mr_timerCancel` | `id: u32 → i32` | 取消成功 0，未知 ID -1 |

宿主调用 `runtime.pollTimers(now?, options?)` 触发到期回调；回调以 `R0 = timerId` 通过
`AbiBridge.invokeGuest` 重入执行（`options.instructionBudget` 控制回调预算），
返回值包含 `{ timerId, invokedAt, outcome }`。

### 基础系统

| API | 参数 → 返回 | 说明 |
|---|---|---|
| `mr_strlen` | `s: pointer → i32` | C 字符串字节长度；不可读 / 超长返回 -1 |
| `mr_strcmp` | `a, b: pointer → i32` | 字典序比较，返回 -1 / 0 / 1；读取失败返回 0 |
| `mr_strcpy` | `dst, src: pointer → i32` | 复制含结尾 NUL，返回字符数；失败 -1 |
| `mrc_memcpy` | `dst, src: pointer, n: u32 → pointer` | 拷贝并返回 `dst`；失败返回 0 |
| `mrc_memset` | `dst: pointer, value: u32, n: u32 → pointer` | 填充并返回 `dst`；失败返回 0 |
| `mrc_memmove` | `dst, src: pointer, n: u32 → pointer` | 先读后写，支持重叠；失败返回 0 |
| `mrc_memcmp` | `a, b: pointer, n: u32 → i32` | 比较返回 -1 / 0 / 1；失败返回 0 |
| `mr_resourceSize` | `name: pointer → i32` | 查询 VFS 文件大小；不存在 / 非法路径 -1 |
| `mr_resourceRead` | `name, dst: pointer, maxLen: u32 → i32` | 从 VFS 读取至多 `maxLen` 字节到 `dst`，返回读取字节数；失败 -1 |
| `mr_eventRegister` | `callback: pointer → i32` | 注册事件回调（代码区地址；成功 0，非法 -1）；宿主调用 `runtime.dispatchEvent(code, p1, p2, options?)`，回调参数为 `R0=code, R1=p1, R2=p2` |
| `mr_exit` | `code: i32 → i32` | 记录退出码（`runtime.exitCode` / `runtime.exited`）并 `stopGuest()` 中止本轮；返回 0 |

### 音频

| API | 参数 → 返回 | 说明 |
|---|---|---|
| `mr_audioStart` | `sampleRate, channels: u32 → i32` | 采样率 1000..192000，声道 1/2；非法返回 -1 |
| `mr_audioWrite` | `pcm: pointer, len: u32 → i32` | 未启动返回 -1；写入环形缓冲（最多 `min(len, free)`）返回接受字节数，缓冲满返回 0 |
| `mr_audioStop` | `→ i32` | 停止、清空缓冲并通知 `AudioSink.stop()`；返回 0 |
| `mr_audioSetVolume` | `volume: u32 → i32` | 0..100；越界返回 -1；映射为 `[0,1]` 传给 `setVolume` |

宿主循环调用 `runtime.flushAudio()` 把环形缓冲中的偶数长度 PCM（小端 16 位）
转换为 `Int16Array` 交给 `AudioSink.play(samples, format)`；奇数尾字节留在缓冲等待补齐。

### 网络

状态码：`SOCKET_STATE = { CLOSED: 0, CONNECTING: 1, CONNECTED: 2, ERROR: 3 }`；
错误码：`NET_ERROR = { INVALID_SOCKET: -1, NOT_CONNECTED: -2, BUFFER_FULL: -3,
ALREADY_CONNECTED: -4, MAX_SOCKETS: -5, INVALID_ARGUMENT: -6, INVALID_STATE: -7,
TIMEOUT: -8, CONNECTION_FAILED: -9, CONNECTION_CLOSED: -10, HOST_UNAVAILABLE: -11 }`。

事件种类：`NETWORK_EVENT_KIND = { CONNECTED: 1, DATA: 2, DISCONNECTED: 3, ERROR: 4 }`；
`NetworkEvent = { kind, socketId, errorCode, bytes }`。事件队列默认上限 128，连续同一
Socket 的 DATA 聚合计数，溢出丢最旧并累计 `droppedEvents`。

| API | 参数 → 返回 | 说明 |
|---|---|---|
| `mr_socket` | `type, protocol: i32 → i32` | 创建 Socket（初始 CLOSED），返回 ID；超上限 / 参数非法返回负错误码 |
| `mr_connect` | `s: i32, ip: u32, port, type: i32 → i32` | 进入 CONNECTING 并通知 `NetworkDriver.connect`；成功 0 |
| `mr_getSocketState` | `s: i32 → i32` | 返回状态码；未知 ID 返回 -1 |
| `mr_send` | `s: i32, data: pointer, len: u32 → i32` | 已连接才允许；写入发送缓冲并通知驱动，返回接受字节数 |
| `mr_recv` | `s: i32, dst: pointer, maxLen: u32 → i32` | 已连接才允许；从接收缓冲读取到 `dst`，返回读取字节数（无数据 0） |
| `mr_closeSocket` | `s: i32 → i32` | 关闭并移除 Socket（通知驱动 `close`）；成功 0，未知 -1 |
| `mr_getSocketError` | `s: i32 → i32` | 返回最近一次错误码（0 表示无错误）；未知 Socket 返回 -1 |

连接完成 / 收到数据 / 运行期错误 / 远端断开由驱动或其绑定的 `NetworkHost`
（或直接调用状态机）通过 `completeConnect(id, ok, errorCode?)` / `receive(id, bytes)` /
`fail(id, errorCode?)` / `remoteClose(id, errorCode?)` 回写状态机；`takeEvents()`
取走待派发事件，`getLastError(id)` / `mr_getSocketError` 查询错误码。
浏览器侧由 `BrowserNetworkDriver` 以 WebSocket 异步实现（见 ADR-0008）。

## 重要行为与限制

- **指令预算**：由 `AbiBridge` 默认 1,000,000 指令的预算控制，按基本块粒度保守
  中断（见 ADR-0005）；
- **重入**：`pollTimers` / `dispatchEvent` 通过 `AbiBridge.invokeGuest` 执行；
  Guest 忙碌时新事件自动排队，不在回调中嵌套执行；`mr_exit` 调用
  `stopGuest()` 后本轮以 `stopped` 返回；
- **字体**：本包不内置字库；字形由 `BitmapFont` 构造参数或 `GlyphResolver` 注入，
  空字体时 `mr_drawText` 返回 -1；
- **未公开 API 兼容垫片（P2）**：留待阶段 8 以真实样本黑盒追踪补齐；
- **`mr_resource*`** 使用 UTF-8 C 字符串路径并经过 VFS 规范化（`..` 不得越出根目录）。

## 阶段 4 验收对应

- 堆：`packages/runtime/test/heap.test.ts`（不重叠、对齐、合并、泄漏、错误）；
- 图形 golden：`framebuffer.test.ts` 的 240x320 图案整帧 CRC32 与抽样像素；
  `runtime.test.ts` 用合成 ARM 程序通过 HLE API 重绘同一图案并校验 CRC32
  （`0x60d617fb`）与 Guest 显存内容一致；
- 定时器：`timers.test.ts` 与 `runtime.test.ts`（Guest 注册、宿主 `pollTimers`
  按到期时刻 / 插入顺序重入回调，回调内可再调 HLE API）；
- 基础 / 字体 / 音频 / 网络：`runtime.test.ts`、`font.test.ts`、`audio.test.ts`、
  `network.test.ts`（含事件 / 错误码 / 超时 / 异步驱动）、`runtimeApis.test.ts`。

## 脚本

```bash
pnpm --filter @gausszhou/mrp-runtime typecheck
pnpm vitest run packages/runtime/test/
```

## 许可证

GPLv2。第三方组件与对应源码获取方式见仓库根 `NOTICE`。
