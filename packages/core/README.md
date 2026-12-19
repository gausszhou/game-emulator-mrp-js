# @gausszhou/mrp-core

MRP 模拟器的 **虚拟内存与 ABI 桥接层（MMU & Bridge）**，是唯一同时接触
Unicorn CPU 后端与上层 HLE 服务的核心枢纽，不依赖任何具体宿主。

## 虚拟内存布局

`memory.ts` 按 DESIGN_ARCH.md 第 3 节映射 32 位地址空间（地址与大小均 4096 字节页对齐）：

| 区间 | 名称 | 权限 | 说明 |
|---|---|---|---|
| `0x0000_0000 - 0x0000_FFFF` | 零页 | 不映射 | 空指针访问触发 `GuestFaultError` 并附寄存器快照 |
| `0x0001_0000 - 0x000F_FFFF` | 跳板区 | RX | 函数指针表槽位 `0x0001_0000 + index * 4`（最多 16383 个）+ 哨兵 |
| `0x0010_0000 - 0x004F_FFFF` | 代码与 `.ext` 区 | RWX | 主程序与扩展模块 |
| `0x0050_0000 - 0x005F_FFFF` | 显存区 | RW | RGB565 帧缓冲 |
| `0x0060_0000 - 0x00DF_FFFF` | 堆区 | RW | `mrc_malloc` / `mrc_free`（后续阶段） |
| `0x00E0_0000 - 0x00FF_FFFF` | 栈区 | RW | 向下增长，初始 `SP = 0x0100_0000` |

- 跳板区所有槽位填入 ARM `b .` 兜底；`0x0001_FFFC` 起为两条 Thumb `b .`。
- 哨兵 interworking 地址为 `0x0001_FFFF`，实际停止地址为 `0x0001_FFFE`
  （Thumb 半字对齐）。`mapMrpMemory(cpu)` 负责映射与初始化上述内容。

## AbiBridge

```ts
import { AbiBridge, CODE_START } from "@gausszhou/mrp-core";

const bridge = await AbiBridge.create(); // 映射内存、SP=STACK_TOP、安装桥接钩子
const add = bridge.registerApi(
  { name: "add", args: ["u32", "u32"], returns: "u32" },
  (_ctx, a, b) => (a + b) >>> 0,
);
// Guest 通过 BL/BLX 跳到 add.address（0x0001_0000）即可调用；
// 宿主通过 invokeGuest(callbackAddress, args) 重入 Guest 回调。
bridge.close();
```

### Guest → Host（系统函数调用）

- 跳板区 `[0x0001_0000, 0x0001_FFFB]` 安装 `hookCode`，按槽位下标分发；
- 参数按 AAPCS：前 4 个来自 R0–R3，其余按小端 32 位字从 `[SP]` 读取；
  类型 `u32` / `pointer` 解释为无符号，`i32` 解释为有符号；
- 返回值类型 `u32` / `i32` / `pointer` 写回 R0（32 位）；`void` 不修改 R0；
- 返回 Guest 时将 LR 原值写入 PC（`pc` 保持最低位，Unicorn 据此清位并切换
  CPSR.T：奇数 → Thumb，偶数 → ARM）；
- 未知槽位抛出 `UnknownApiError`（含地址、槽位下标、寄存器快照与最近调用日志）；
- 每次调用记录进 `recentCalls` 环形缓冲（默认 50 条），并触发 `onApiCall`。

### Host → Guest（重入与事件队列）

- 同一时刻只允许一层重入：`invokeGuest` 在空闲时保存寄存器现场 → 注入参数
  （R0–R3 与对齐后的栈参数）→ `LR = 0x0001_FFFF` → `emuStart(callback, until=0x0001_FFFE)`
  → 命中哨兵后恢复外层现场并返回 R0；
- 若当前已在 Guest 执行（主程序 `runGuest` 或回调内部），`invokeGuest` 不嵌套执行，
  而是进入 FIFO 队列并返回 `{ status: "queued", queueLength }`；
  在本轮结束后用 `dispatchQueuedGuestCalls({ maxEvents? })` 派发；
- 回调预算耗尽 / 被 `stopGuest()` 中止时恢复外层现场并返回
  `{ status: "budget-exceeded" | "stopped", pc, mode }`；
- 回调异常（`GuestFaultError` / `UnknownApiError`）会恢复外层现场与 `busy` 状态后抛出；
- `runGuest(entry, { until?, instructionBudget? })` 运行主程序 / 续跑，
  默认指令预算 1,000,000（`DEFAULT_INSTRUCTION_BUDGET`），可在创建或调用时覆盖。

### 诊断与守卫

- `captureRegisterSnapshot(cpu)` / `formatRegisterSnapshot(snapshot)`：r0–r12、sp、lr、pc、cpsr、模式；
- `GuestFaultError`：带 `code` / `codeName` / `snapshot` / `cause`，零页访问、越界、
  取指保护、非法指令、非法 API 返回地址与宿主实现异常都会转换为该错误；
- 默认启用基本块守卫钩子（`hookBlock`），PC 落在可执行区间（代码区 / 跳板区）之外时
  抛出 `MRP_ERR_INVALID_PC`；不可执行页的取指由 Unicorn 权限检查兜底；
- 直接修改可执行内存（自修改代码、加载 `.ext`）后需调用
  `bridge.cpu.flushTranslationCache()` 使翻译块缓存失效；若在未装钩子时执行过代码，
  `UnicornCpu.hookCode/hookBlock` 也会自动刷新一次。

### 当前限制（阶段 2）

- AAPCS 参数目前只支持 32 位标量；64 位参数 / 结构体按值传参、变参不在本阶段范围；
- VFS / 堆 / 图形与定时器属于后续阶段，本包只提供内存分区与 ABI 桥接基础。

## 脚本

```bash
pnpm --filter @gausszhou/mrp-core typecheck
pnpm vitest run packages/core/test/
```

## 许可证

GPLv2。第三方组件与对应源码获取方式见仓库根 `NOTICE`。
