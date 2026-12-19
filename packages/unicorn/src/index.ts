/**
 * MRP 模拟器 —— CPU 后端（Unicorn Wasm 封装）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本包只封装指令执行、寄存器与内存原语、代码钩子与指令数预算，
 * 不理解 MRP 语义，零运行时依赖（wasm 构建产物随仓库 vendored）。
 */

export {
  CPSR_THUMB_BIT,
  MEMORY_PERMISSION,
  PAGE_SIZE,
  UnicornCpu,
  isThumbAddress,
  normalizeCodeAddress,
  toThumbAddress,
} from "./cpu.ts";
export type {
  ArmMode,
  CodeHookCallback,
  CodeHookHandle,
  CodeHookOptions,
  CpuOptions,
  EmuStartOptions,
  ExecutionResult,
  ExecutionStopReason,
  MemoryPermission,
  MemoryRegion,
} from "./cpu.ts";
export { UNICORN_ERR, UnicornError, wrapNativeError } from "./errors.ts";
export {
  getUnicornVersion,
  loadUnicornModule,
  parseUnicornVersion,
} from "./module.ts";
export type { UnicornVersion } from "./module.ts";
export { ARM_REGISTER_NAMES, ARM_REGISTERS } from "./registers.ts";
export type { ArmRegister } from "./registers.ts";
