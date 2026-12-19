# Mythroad Lua 5.0 字节码运行时与运行边界

## Status

accepted

> 现状修订：真实 `.ext` 150 槽 ABI 与 `MrpSession` Lua 路径已由 [ADR-0013](./0013-real-ext-abi-runtime.md) 实现，`pnpm e2e:real` 不再因 `UNSUPPORTED_START_MR` 阻塞；本文关于双路径与隔离的决策仍有效，真实绘制 / 输入 / Web 显存桥接仍未完成。

## 背景

真实 MRP 样本的主程序 `start.mr` 以 `\x1bMRP` 开头，不是 ARM 代码，而是
**魔改 Lua 5.0.2 预编译 chunk**（见
[ADR-0009](./0009-real-sample-compatibility-and-baseline.md)、
[ADR-0011](./0011-duplicate-entries-and-pvz-e2e.md)）。现有运行时只能执行
Unicorn 上的 ARM 代码，因此 `MrpSession.create` 只能以
`UNSUPPORTED_START_MR` 阻塞真实样本。

已确认的格式与语义（由公开格式参考和官方 Lua 5.0.2 源码得出）：

- 签名 `\x1bMRP`，头变体 `0x80`（6 字节）与 `0x50`（18 字节），均为小端；
- `sizeof(size_t)=4`、`sizeof(int)=4`、`Instruction=4`、`lua_Number=4`（32 位
  有符号整数）；
- 35 条 Lua 5.0 opcode；位布局 `A[24:32] | B[15:24] | C[6:15] | op[0:6]`；
  RK 常量判定为 `operand >= MAXSTACK(250)`，而非位 8 标志；
- `OP_CLOSURE` 后跟随 `nups` 条伪指令；vararg 函数生成 `arg` 表；
- 真实 `.ext`（`MRPGCMAP` + ARM）在 `0x10000 + slot*4` 处期望 150 个真实固件
  函数槽，而当前合成 `AbiBridge` 在同一地址放置 33 个合成 HLE 跳板。

## 决策

1. **TypeScript Lua 5.0 运行时**：在 `packages/mrp/src/lua/` 实现 chunk 解析、
   值模型、VM 与基础标准库，由 `@gausszhou/mrp` 再导出。Lua VM 不经过
   Unicorn，保持 DOM-free，Node 与浏览器共用同一实现；
2. **语义以 Lua 5.0.2 为准**：opcode、闭包伪指令、泛型 for、表 / 元方法、
   `pcall` 行为按官方 `lvm.c`；Mythroad 差异按实测处理：
   - `lua_Number` 统一为 32 位有符号整数，算术结果按 int32 回绕、除法截断；
   - 字符串为 `0..255` 字节串（JS 字符串的 charCode 即字节，便于 GBK 原样传递）；
   - RK 常量按 `MAXSTACK=250` 区分寄存器与常量；
3. **安全预算**：每条指令计数，默认预算 5,000,000，可通过
   `LuaVmOptions.instructionBudget` 配置；耗尽抛出 `LuaBudgetError`，
   `pcall` / `xpcall` 不得吞掉。Lua 调用深度默认上限 200。chunk 解析对长度、
   字符串、常量数量、指令数量与原型嵌套深度做边界检查。后续补充表大小、
   字符串大小与原生调用限制；
4. **固件 API 层独立**：`_com`、`_strCom`、`GetSysInfo`、`_t`、`_gc`、
   `_mr_param`、`file`、绘制全局等由后续 `firmware` 模块安装到同一全局表，
   不写进 VM 核心。先用纯 JS / mock 的 `_strCom` 跑通真实 `start.mr` 的成功
   初始化路径，再逐项对齐真实固件；
5. **真实 ABI 与合成 ABI 隔离**：真实 `.ext` 的 150 槽函数表不能复用现有
   `0x0001_0000` 的 33 个合成跳板。后续为 Lua 路径建立独立的 Unicorn 内存
   布局 / 实例与真实槽分发；现有合成 ARM 路径与 API 契约测试保持不变；
6. **会话双路径**：`MrpSession` 在存在 `start.mr` 且无 `main.bin` / `main.ext`
   时选择 Lua 路径，否则保持合成 ARM 路径。两条路径共享指令预算、诊断、
   退出、定时器与帧提交语义；`pnpm e2e:real` 在接入后以退出码 0 为验收目标；
7. **许可与归属**：Lua 5.0.2 与 mrptool 均为 MIT，仅作语义 / 格式参考并在
   [NOTICE](../../NOTICE) 署名；不引入 AGPL 项目（如 flymrp）的代码。固件 API
   行为核对另只读参考了 vmrp（GPLv3）源码，未复制其代码。

## 后果

- 真实 `start.mr` 可在不依赖固件与真实样本的合成 chunk 测试中执行和验证；
  Lua VM / 标准库不依赖 Unicorn，后续可在 Worker 与 Node 中复用；
- 运行时进入「TypeScript Lua + Unicorn ARM」双轨状态：会话层需要适配两种
  主程序。固件 API 层已作为独立模块落地（进展见 `DESIGN_ARCH.md` 与
  `COMPATIBILITY.md`），瓶颈转为真实 `.ext` 桥接与会话接入；当前真实样本仍以
  `UNSUPPORTED_START_MR`（exit 3）阻塞，直到 Lua 路径接入 `MrpSession`；
- 真实 `.ext` 的 150 槽 ABI、其余固件 API 覆盖、资源上限与追踪器接入需按真实
  样本逐步补齐，并在每次扩展后用真实样本与合成测试共同验收。

## 被否决的备选方案

- **在 Unicorn 中运行 ARM 版 Lua 解释器**：需要可信的解释器二进制与真实固件
  环境，体积、许可证、性能与调试成本更高，且无法复用已完成的 chunk 解析；
- **继续只支持合成 ARM 主程序**：无法满足阶段 8「真实样本进入可交互画面」的
  验收目标；
- **复用 `0x0001_0000` 的 33 槽合成跳板承载真实 `.ext`**：真实 `.ext` 期望
  150 槽且语义 / 调用约定不同，会破坏现有 API 契约与合成样本测试。
