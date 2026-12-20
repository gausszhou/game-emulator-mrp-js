# 会话主循环、输入事件约定与故障报告

> 注：§5 中 `frameInstructionBudget` 的默认值与启动阶段预算已由
> [ADR-0016](./0016-startup-budget-and-real-ext-slot-table.md) 修订（默认
> 8,000,000，并新增启动预算 `startupInstructionBudget`）；本节其余主循环、
> 重入与故障约定保持有效。

## Status

accepted

## 背景

阶段 5 需要把阶段 2–4 的桥接器、模块加载器与 HLE 运行时装配成可直接驱动 MRP
应用的会话门面（`MrpSession`），并满足：

- 启动、暂停、恢复、停止、单帧步进；浏览器端由 `requestAnimationFrame` 驱动，
  核心包保持 DOM-free；
- 每帧统一处理定时器、网络轮询、输入事件、重入排队事件、显存提交与音频缓冲；
- 重入纪律：同一时刻只允许一层 Host → Guest，其余事件排队；
- 暂停期间定时器不堆积、恢复后帧时间不含暂停时长；
- 死循环或访存异常在预算内中断并报告位置与寄存器快照。

## 决策

### 1. `MrpSession` 作为 `@gausszhou/mrp` 的会话门面

- `MrpSession.create({ package | packageBytes, ... })` 装配 `AbiBridge`、`MrpRuntime`、
  `MrpModuleLoader`：加载主程序与包内全部 `.ext` 扩展模块，返回 `ready` 状态；
- 状态机：`ready → running ⇄ paused → stopped / faulted`；
- `start()` 只在 `ready` 时可用：运行主程序初始化（`loader.startMain`），受
  `frameInstructionBudget` 限制；主程序返回哨兵后进入 `running`；主程序调用
  `mr_exit` 进入 `stopped`；预算耗尽或访存异常进入 `faulted`；
- `step(now?)` 需要 `running` 状态，`now` 省略时读取 `Clock.now()`；首帧
  `deltaMs = 0`，后续 `deltaMs = max(0, now - 上一帧时刻)`；
- `pause()` 记录当前时钟并停止帧驱动；`resume()` 计算暂停时长，对
  `TimerQueue` 中所有未触发定时器的 `dueAt` 与 `lastFrameAt` 做整体平移
  （`TimerQueue.shift()`），因此恢复后不会补发积压回调，帧间隔也不包含暂停时长；
- `stop()` 取消防驱动、清空定时器与待派发输入并进入 `stopped`（幂等）；
  `dispose()` 释放运行时并关闭桥接器（幂等）。

### 2. 每帧顺序固定为六步

1. **定时器**：`runtime.pollTimers(now, { instructionBudget })`，按 `(dueAt, 插入序)`
   通过 `AbiBridge.invokeGuest` 重入 Guest 回调；
2. **网络轮询**：调用宿主注入的 `networkPoller()`（阶段 7 在此驱动异步 I/O 状态）；
3. **输入事件**：先派发 `enqueueInput()` 入队的事件，再轮询 `InputSource.poll()`；
   每个事件经 `runtime.dispatchEvent(code, p1, p2, { instructionBudget })` 调用
   Guest 事件回调；
4. **重入排队事件**：按 `maxEventsPerFrame`（默认 256）上限逐条
   `bridge.dispatchQueuedGuestCalls({ maxEvents: 1 })`，防止回调链在单帧内无限扩张；
5. **显存提交**：`framebuffer.flush()` 写出剩余脏像素，再通过
   `framebuffer.takeCommittedRegion()` 取本帧内所有已提交区域的并集作为
   `dirtyRegion`（绘制 API 在调用时即已 flush，保证 Guest 立即读到显存）；
6. **音频刷新**：`runtime.flushAudio()` 把小端 16 位 PCM 环形缓冲交给 `AudioSink`。

任一步骤的 Guest 回调发生预算耗尽 / 访存异常后，停止本帧后续 Guest 回调，
仍尽量完成显存与音频提交，然后在帧结果与状态中报告故障。

### 3. 输入事件映射（合成 v1 约定）

`pal` 定义 `InputSource` / `InputEvent`；`mrp` 导出 `MRP_INPUT_EVENT`：

| 输入事件 | 事件码 `R0` | `R1` | `R2` |
|---|---|---|---|
| `keydown` | `KEY_DOWN = 1` | 按键码 `code` | 0 |
| `keyup` | `KEY_UP = 2` | 按键码 `code` | 0 |
| `pointerdown` | `POINTER_DOWN = 3` | `x` | `y` |
| `pointerup` | `POINTER_UP = 4` | `x` | `y` |
| `pointermove` | `POINTER_MOVE = 5` | `x` | `y` |

事件参数在 `enqueueInput()` / `InputSource.poll()` 时校验为非负整数（`code`
可省略为 0，坐标可省略为 0）。该映射是 v1 合成约定，真实 MRP 的按键码与
事件编号将在阶段 8 通过样本追踪映射到本约定。

### 4. 帧驱动通过 `FrameScheduler` 端口注入

- `pal` 新增 `FrameScheduler { request(callback): handle; cancel(handle) }`；
- `MrpSession.startDriving(onFrame?)` / `stopDriving()` 使用该端口逐帧 `step()`；
  帧故障或会话离开 `running` 时自动停止驱动；`pause()` 取消待触发帧、
  `resume()` 在暂停前处于驱动状态时自动重新调度；
- `apps/web/src/rafScheduler.ts` 把 `requestAnimationFrame` /
  `cancelAnimationFrame` 适配为 `FrameScheduler`（只有 `apps/web` 接触浏览器 API）；
- 未注入调度器时 `MrpSession` 使用约 16ms 的 `setTimeout` 兜底，方便无头运行。

### 5. 指令预算按 Guest 入口计

- `frameInstructionBudget`（默认 1,000,000）用于主程序初始化以及每个定时器 /
  输入 / 排队回调的 `invokeGuest` 调用；底层按 ADR-0005 的基本块粒度保守中断；
- 为避免单帧无限工作，另有 `maxEventsPerFrame` 限制排队事件派发数量；
- 当前不对“单帧所有回调的指令数总和”做全局配额（每个回调独立预算）；
  阶段 8 性能 / 安全评估时可按需引入共享帧配额。

### 6. 故障报告与诊断

- `SessionFault = { kind: "guest-fault" | "budget" | "internal", message, codeName, pc,
  mode?, snapshot }`；`GuestFaultError` / `UnknownApiError` 保留快照，预算耗尽按
  中断 PC / 模式构造快照，宿主内部异常也会被捕获为 `internal`；
- 故障使会话进入 `faulted`，`step()` 返回的 `MrpFrameResult.fault` 与
  `session.fault` 都可读取位置（例如主程序或回调死循环的 PC）；不向调用方抛出
  Guest 异常；
- `diagnostics()` 返回状态、帧号、退出码、最近 API 调用流水（默认 50 条）、
  堆泄漏、待触发定时器数、Socket 列表、当前寄存器快照、故障与已加载模块。

## 后果

- 无头测试可完全确定性地用 FakeClock / FakeScheduler 验证帧顺序、暂停平移与
  故障位置；浏览器宿主在阶段 6 用 `createRafScheduler()` 接入真实 rAF；
- 帧结果直接告诉宿主本帧提交的显存区域与输入结果；`dirtyRegion` 在初始化
  绘制时会被丢弃（主程序初始化不算帧提交），宿主应在 `start()` 后主动读取一次
  完整帧缓冲；
- 输入与事件的合成映射在真实样本兼容前不是最终按键码约定，阶段 8 调整时
  需要同步更新本 ADR 或新增 ADR；
- 预算为每入口粒度而非全帧共享，且按基本块保守扣减（ADR-0005）；两者都在文档中
  明示，避免误用为精确单指令单步。

## 被否决的备选方案

- **在核心包里直接调用 `requestAnimationFrame`**：破坏 DOM-free 硬边界与
  Node 无头测试能力；通过 `FrameScheduler` 端口注入更干净，且 fake 调度器可
  确定性测试暂停 / 恢复。
- **绘制 API 不立即 flush、只在帧末统一提交**：Guest 程序常在绘制后立即读取显存
  或依赖像素已落盘（阶段 4 golden 测试已验证该语义）；保留立即 flush，并用
  `takeCommittedRegion()` 汇总本帧提交区域，兼顾两者。
- **暂停期间保留原定时器到期时刻、恢复后按 overdue 补发**：会造成恢复瞬间大量
  定时器回调涌入同一帧（雪崩），与“避免暂停期间定时器堆积”目标相反。
