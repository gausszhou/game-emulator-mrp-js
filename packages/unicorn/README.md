# @gausszhou/mrp-unicorn

MRP 模拟器的 **CPU 后端**：封装固定版本的 Unicorn Engine（ARMv5TE + Thumb）
Wasm 构建，只提供指令执行、寄存器 / 内存原语、代码钩子与指令数预算，
不解释任何 MRP 语义。

## 特性

- **零运行时依赖**：Unicorn 2.1.4 的 ARM 单架构 Emscripten 产物以
  `vendor/unicorn_arm.cjs` 随仓库分发，Node 与浏览器（含 Web Worker）共用同一份
  Wasm；来源、哈希与重建方式见 `vendor/README.md`（决策见 ADR-0003）。
- **ARM / Thumb interworking**：`emuStart` 入口地址最低位选择模式
  （1 = Thumb，0 = ARM）；PC 始终是偶数指令地址，模式由 CPSR.T 表示。
- **指令预算**：`instructionBudget` 按指令数中断，返回可恢复现场，
  用 `resumeAddress()` 继续；预算耗尽时 `reason === "budget"`。
- **代码 / 基本块钩子**：`hookCode` 在指令执行前触发、`hookBlock` 在翻译块入口触发，
  支持闭区间范围；回调内可 `emuStop()`，回调异常不会穿越 Wasm 边界。
- **结构化错误**：`UnicornError` 携带 `code` / `codeName`（如
  `UC_ERR_READ_UNMAPPED`）。

## 快速使用

```ts
import { UnicornCpu, MEMORY_PERMISSION, toThumbAddress } from "@gausszhou/mrp-unicorn";

const cpu = await UnicornCpu.create();
cpu.mapMemory(0x0001_0000, 0x1000, MEMORY_PERMISSION.ALL);
cpu.writeMemory(0x0001_0000, new Uint8Array([0x37, 0x20, 0x70, 0x47])); // Thumb: movs r0,#0x37; bx lr
cpu.writeRegister("lr", 0x0001_0100);

const result = cpu.emuStart(toThumbAddress(0x0001_0000), {
  until: 0x0001_0100,
  instructionBudget: 1000,
});
console.log(result.reason, result.mode, cpu.readRegister("r0"));
cpu.close();
```

## 重要行为

- **单线程 Wasm 构建不支持 `uc_emu_start` 的 timeout 参数**（会触发进程中止）；
  中断只通过指令数预算实现，墙钟时间片由上层按预算分片调用。
- Unicorn 不会自动使已翻译代码块（TB）失效：
  - 修改可执行内存（自修改代码、加载 `.ext`）后应调用 `flushTranslationCache()`；
  - 在代码已经执行过之后再注册首个代码钩子时，`hookCode` 会自动刷新一次 TB 缓存；
  - 该刷新通过「读出 → unmap → 原位重映射 → 写回」可执行区间实现，开销较大，不应放入热路径。
- 内存映射 / 保护要求地址与大小均为 4096 字节页对齐；零页默认不映射。
- `emuStart` 回调中抛出异常、或调用 `emuStop()` 后，`pc` 指向尚未执行的指令，
  可安全恢复。

## 脚本

```bash
pnpm vendor:check   # 校验 vendored 产物 SHA-256（CI 使用，不联网）
pnpm vendor:fetch   # 按固定版本重新下载并校验
pnpm --filter @gausszhou/mrp-unicorn typecheck
pnpm vitest run packages/unicorn/test/cpu.test.ts
```

## 许可证

GPLv2。第三方组件与对应源码获取方式见仓库根 `NOTICE`。
