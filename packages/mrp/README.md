# @gausszhou/mrp

MRP 模拟器的 **平台装配与对外门面**：在 `@gausszhou/mrp-core`、
`@gausszhou/mrp-runtime`、`@gausszhou/mrp-pal` 之上提供 `MrpSession`
（主循环、帧步进、输入、暂停 / 恢复与诊断），并逐层再导出所需类型。
本包保持 DOM-free。

```ts
import { MrpSession, createRafScheduler } from "@gausszhou/mrp";

const session = await MrpSession.create({
  packageBytes,                     // 或已解析的 package
  clock: hostClock,                 // pal Clock，可选
  audio: webAudioSink,              // pal AudioSink，可选
  font,                             // BitmapFont / GlyphResolver，可选
  inputSource: domInputSource,      // pal InputSource，可选
  networkPoller: () => pollNetwork(), // 每帧网络轮询，可选
  scheduler: createRafScheduler(window), // 浏览器宿主注入 rAF
  frameInstructionBudget: 1_000_000,
});

session.start();                    // 运行主程序初始化
session.startDriving((frame) => {
  // frame.dirtyRegion → 把显存提交到 Canvas；frame.fault 报告故障位置
});
// 或手动逐帧：const frame = session.step(nowMs);
```

## 会话状态与生命周期

```text
ready ──start()──▶ running ──pause()──▶ paused
                    │  ▲                  │
                    │  └─────resume()─────┘
                    ├──step()（单帧）
                    ├──stop() / mr_exit ──▶ stopped
                    └──预算耗尽 / Guest 异常 / 内部错误 ──▶ faulted
```

| API | 说明 |
|---|---|
| `MrpSession.create(options)` | 装配桥接器 / 运行时 / 加载器，加载主程序与全部 `.ext`；返回 `ready` |
| `start()` | 运行主程序初始化（受 `frameInstructionBudget` 限制）；`mr_exit` → `stopped`，异常/超预算 → `faulted`（记录 `fault`） |
| `step(now?)` | 推进一帧（仅 `running`）；`now` 缺省取 `Clock.now()` |
| `pause()` / `resume()` | 暂停时记录时钟；恢复时把未触发定时器与上一帧时刻整体平移暂停时长 |
| `startDriving(cb?)` / `stopDriving()` | 通过 `FrameScheduler` 逐帧 `step()`；故障 / 离开 `running` 时自动停止 |
| `stop()` | 取消防驱动、清空定时器与待派发输入，进入 `stopped`（幂等） |
| `enqueueInput(...events)` | 把输入事件排入下一帧（先于 `InputSource.poll()` 派发） |
| `diagnostics()` | 状态、帧号、退出码、最近 API 调用、堆泄漏、定时器数、Socket、寄存器快照、疑似调用栈（栈上指向代码段地址，启发式）、故障、模块 |
| `dispose()` | 释放运行时并关闭桥接器（幂等） |

每帧固定顺序（详见 [ADR-0006](../../docs/adr/0006-session-loop-and-input-events.md)）：

1. 到期定时器回调（`runtime.pollTimers(now, { instructionBudget })`）
2. 网络轮询（宿主 `networkPoller()`）并派发网络事件回调
3. 输入事件（`enqueueInput` 队列 → `InputSource.poll()`，经 `runtime.dispatchEvent` 调 Guest 回调）
4. 重入排队事件（每帧至多 `maxEventsPerFrame`，默认 256）
5. 显存提交（`framebuffer.flush()` + `takeCommittedRegion()` → `frame.dirtyRegion`）
6. 音频刷新（`runtime.flushAudio()` → `frame.audioBytes`）

## 输入事件映射

`MRP_INPUT_EVENT`：`KEY_DOWN=1`、`KEY_UP=2`、`POINTER_DOWN=3`、`POINTER_UP=4`、
`POINTER_MOVE=5`。键盘事件 `R1 = code`、`R2 = 0`；指针事件 `R1 = x`、`R2 = y`。
`encodeInputEvent(event)` 可直接得到 `{ eventCode, p1, p2 }`。

网络事件回调使用 `MRP_NETWORK_EVENT = 6`：`R0 = 6`、`R1 = socketId`、
`R2 = NETWORK_EVENT_KIND`（1=CONNECTED、2=DATA、3=DISCONNECTED、4=ERROR）。
回调内可调用 `mr_getSocketState` / `mr_getSocketError` / `mr_recv` 查询状态并读取
数据；`MrpFrameResult.networkEvents` 列出本帧派发的事件。无网络事件的帧不会等待
I/O（事件队列空时立即继续）。

## 故障与诊断

`SessionFault` 包含 `kind`（`guest-fault` / `budget` / `internal`）、`message`、
`codeName`、`pc`、`mode?` 与 `RegisterSnapshot`。主程序或回调中的死循环在指令
预算内被中断后，会话进入 `faulted`，帧结果 `frame.fault` 与 `session.fault`
给出中断位置，`diagnostics()` 可输出最近 API 调用与完整寄存器快照。

## Mythroad Lua 5.0 运行时

`packages/mrp/src/lua/` 提供纯 TypeScript 的 Lua 5.0 字节码运行时（不经过
Unicorn，保持 DOM-free，Node / 浏览器共用，见
[ADR-0012](../../docs/adr/0012-mythroad-lua50-runtime.md)）：

```ts
import { MythroadFirmware, createLuaVm } from "@gausszhou/mrp";

const vm = createLuaVm({ instructionBudget: 1_000_000 }); // 已安装基础标准库
const firmware = new MythroadFirmware(vm, {
  filesystem: { read: (name) => preloadedEntries.get(name) },
  extensions: extensionBridge, // 可注入；真实 .ext ARM 执行桥后续实现
}).install();
const results = vm.execute(startMrBytes);                 // 执行 .mrp 中解压出的 start.mr
```

- `parseLuaChunk` / `decodeLuaInstruction` 解析 `\x1bMRP`（Lua 5.0.2 魔改）字节码与
  指令（RK 常量按 `MAXSTACK=250` 判定）；
- `LuaBudgetError` 不可被 Lua `pcall` 捕获，调用深度默认上限 200；
- `MythroadFirmware` 安装 `_com` / `_strCom` / `GetSysInfo` / `_t` / `_gc` /
  `_error` / `Exit`、`TimerStart` / `TimerStop`、`file`、绘制全局与
  `string.subV` / `string.pack` / `string.unpack`；字符串指针、绘制记录与文件句柄
  有上限，文件句柄当前以 table 近似真实 userdata；
- 扩展加载 / 调用通过 `extensions` 注入；真实 `.ext` ARM 桥与 Lua 路径接入
  `MrpSession` 尚未实现，当前真实样本仍在会话创建阶段以 `UNSUPPORTED_START_MR`
  阻塞。可用 `pnpm lua:mrp <file.mrp>` 以模拟 `.ext` 桥运行 `start.mr`（需先 `pnpm build`）。

## API 黑盒追踪与性能基线

- `diagnostics().apiTrace` 与常驻的 `session.tracer`（`ApiTracer`）聚合调用统计：
  每个已知 API 的调用次数 / 失败次数 / 最近返回值或错误；缺失跳板调用按
  `(index, address)` 统计 `trampoline[index]` 调用次数与首末序号；失败类别按
  `(name, error)` 统计；聚合表有界（未知 API 256、失败类别 64），溢出计入
  `droppedRecords`。`tracer.report()` / `tracer.format()` 可输出可读报告；
- CLI：`pnpm trace:mrp <file.mrp> [--frames N] [--budget N] [--json]`（需先 `pnpm build`）；
- `summarizeTimings(samples)` 提供最近秩百分位统计；`pnpm profile:mrp <file.mrp>`
  测量每帧 `step`、`framebuffer.flush`、内存与追踪摘要（基准样本
  `test/fixtures/bench.mrp`）；
- 测试：`packages/mrp/test/apiTracer.test.ts`、`performance.test.ts`、
  `session.test.ts`（未注册跳板 33 → `UNKNOWN_API` 并记录缺失 API）。

限额选项：`frameInstructionBudget`（默认 1,000,000，按基本块粒度保守中断，见
ADR-0005）、`maxEventsPerFrame`（默认 256）、`diagnosticsLimit`（默认 50）。

## 脚本

```bash
pnpm --filter @gausszhou/mrp typecheck
pnpm vitest run packages/mrp/test/
```

## 许可证

GPLv2。
