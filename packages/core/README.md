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
- 跳板分发使用**仅覆盖跳板槽位区间**的代码钩子（ADR-0005）；指令预算按基本块粒度
  保守中断（`AbiBridge` 默认 1,000,000 指令，可在 `runGuest` / `invokeGuest` 覆盖）；
  `mapMrpMemory` 在映射后显式清零五个分区，避免 Wasm 实例内存复用残留旧 Guest 数据；
- 直接修改可执行内存（自修改代码、加载 `.ext`）后需调用
  `bridge.cpu.flushTranslationCache()` 使翻译块缓存失效；若在未装钩子时执行过代码，
  `UnicornCpu.hookCode/hookBlock` 也会自动刷新一次。

### 当前限制（阶段 2）

- AAPCS 参数目前只支持 32 位标量；64 位参数 / 结构体按值传参、变参不在本阶段范围；
- 堆 / 图形与定时器属于后续阶段。

## MRP 包解析、VFS 与模块加载（阶段 3）

格式与决策见 [ADR-0004](../../docs/adr/0004-mrp-package-and-ext-abi.md)。

### `.mrp` 包（`mrpPackage.ts`）

- `parseMrp(bytes)` / `MrpPackage.parse(bytes)`：解析 240 字节头、索引表与数据区块；
  头部含格式版本、声明大小、条目表偏移、应用名 / 显示名、AppID、版本、标志、
  CRC32、厂商、描述、屏幕尺寸与平台；条目表与数据区块交叉校验；
- `pkg.entries` / `pkg.blocks` / `pkg.getEntry(name)` / `pkg.requireEntry(name)`；
- `readEntry(name)`：读取并自动 gzip 解压；`streamEntry(name, { chunkSize? })`：
  按块流式解压（`DecompressionStream("gzip")`，默认 16 KiB 分块）；
  `readEntryRaw(name)`：读取原始（未解压）字节；
- 条目名重复（真实 MRP 可能出现，如多段 `start.mr`）不再拒绝解析：保留全部 `entries`，
  按后项覆盖前项建立名称查询（`getEntry` / `readEntry`），在 `diagnostics.warnings`
  给出警告；
- `inspectMrp(bytes)` / `formatMrpDiagnostics(diag)`：只解析不执行的结构诊断；
- `gunzipStream(data, { chunkSize?, maxOutputBytes? })`：流式解压，默认输出上限
  64 MiB（`DEFAULT_GZIP_MAX_OUTPUT_BYTES`），超限抛 `RangeError` 防止 gzip 炸弹；
- `extractMrpToVfs(pkg, vfs, { decompress? })`：把条目解包到 VFS；
- 格式错误统一抛出 `MrpFormatError`（带 `code`），畸形输入不会越界。

### VFS（`vfs.ts`）

- `normalizeVfsPath(input)`：`\` → `/`、折叠空段与 `.`、`..` 不得越出根目录，
  拒绝空路径 / NUL / 超过 1024 字符；
- `VirtualFileSystem`：内存字典 + 可选 `SandboxStorage` 宿主适配器
  （构造时预加载、写 / 删写穿、`flush()` 全量刷写）；
  提供 `readFile` / `requireFile` / `writeFile` / `deleteFile` / `exists` / `size` / `listFiles`；
  所有读写都做防御性拷贝；路径错误抛出 `VfsError`（`code`: `INVALID_PATH` / `PATH_TOO_LONG` /
  `PATH_ESCAPE` / `IS_ROOT_DIRECTORY` / `NOT_FOUND`）。

### 代码区与模块加载（`codeAllocator.ts` / `moduleLoader.ts`）

- `CodeRegionAllocator`：在代码区（RWX）按 4KB 页首次适配分配 / 回收，用于主程序、
  `.ext` 模块与导出表；
- `MrpModuleLoader`：
  - `loadMain(entryName?, { entryOffset? })`：加载主程序到独立页，写 `SP = STACK_TOP`、
    `LR = SENTINEL_ADDRESS`、`R0 = 扩展目录地址`、`PC = 入口`；条目带 `MRPGCMAP`
    魔数时入口自动 +8；
    默认优先 `main.bin` / `main.ext`，否则回退第一个 `.bin` / `.ext`；若包内没有 ARM
    主程序但存在 `start.mr`（真实 MRP 的 Mythroad Lua 字节码），抛出
    `MrpLoadError`（code `UNSUPPORTED_START_MR`），避免误把 `cfunction.ext` 当作主程序；
  - `startMain({ until?, instructionBudget? })`：从入口运行到哨兵（默认 `0x0001_FFFE`），
    每次启动恢复 `R0 / SP / LR` 入口现场；
  - `loadExtension(name, { exports? })`：校验 `MRPGCMAP`、分配独立代码页与导出表页、
    默认按 `bridge.listApis()` 顺序写入宿主 API 桩地址、登记到代码区起始处的扩展目录
    （每槽 8 字节：`[entryAddress, exportTableAddress]`，最多 512 个）；
  - `invokeExtension(name, args?, options?)`：以 `R0 = 导出表地址` 调用模块，遵循同一
    重入排队规则；
  - `unloadExtension(name)` / `unloadMain()`：清空目录槽位、零填充代码与导出表页、
    回收分配并刷新 TB，防止残留入口 / 回调指针；
  - Guest 执行 / 重入期间拒绝加载与卸载（`MrpLoadError`，`code: BRIDGE_BUSY`）。

### 脚本与工具

```bash
pnpm synthetic:mrp              # 生成 tests/fixtures/synthetic.mrp
pnpm build && pnpm inspect:mrp tests/fixtures/synthetic.mrp [--json]
```

## 脚本

```bash
pnpm --filter @gausszhou/mrp-core typecheck
pnpm vitest run packages/core/test/
```

## 许可证

GPLv2。第三方组件与对应源码获取方式见仓库根 `NOTICE`。
