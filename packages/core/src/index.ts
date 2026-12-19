/**
 * MRP 模拟器 —— 虚拟内存与 ABI 桥接层（核心枢纽）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本包负责虚拟内存分区、跳板分发表、AAPCS 参数解码、重入保护与模块加载，
 * 不依赖任何具体宿主。阶段 1 先向下再导出 CPU 后端基元，供上层装配使用。
 */

export {
  ARM_REGISTER_NAMES,
  ARM_REGISTERS,
  CPSR_THUMB_BIT,
  MEMORY_PERMISSION,
  PAGE_SIZE,
  UNICORN_ERR,
  UnicornCpu,
  UnicornError,
  getUnicornVersion,
  isThumbAddress,
  loadUnicornModule,
  normalizeCodeAddress,
  parseUnicornVersion,
  toThumbAddress,
  wrapNativeError,
} from "@gausszhou/mrp-unicorn";
export type {
  ArmMode,
  ArmRegister,
  CodeHookCallback,
  CodeHookHandle,
  CodeHookOptions,
  CpuOptions,
  EmuStartOptions,
  ExecutionResult,
  ExecutionStopReason,
  MemoryPermission,
  MemoryRegion,
  UnicornVersion,
} from "@gausszhou/mrp-unicorn";

export * from "./abi.ts";
export * from "./bridge.ts";
export * from "./codeAllocator.ts";
export * from "./crc32.ts";
export * from "./diagnostics.ts";
export * from "./gzip.ts";
export * from "./memory.ts";
export * from "./moduleLoader.ts";
export * from "./mrpPackage.ts";
export * from "./vfs.ts";
