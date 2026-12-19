/**
 * MRP 模拟器 —— ARM / Thumb CPU 后端封装。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本层只负责指令执行、寄存器与内存原语、代码钩子与指令数预算，
 * 不理解任何 MRP 语义。所有异步能力仅来自 Wasm 模块初始化。
 */

import { UnicornError, wrapNativeError } from "./errors.ts";
import { getUnicornVersion, loadUnicornModule, type UnicornVersion } from "./module.ts";
import type { NativeHook, NativeUnicornInstance, NativeUnicornModule } from "./native.ts";
import { ARM_REGISTERS, type ArmRegister } from "./registers.ts";

/** ARM 指令模式：由 CPSR.T 位表示，地址最低位用于 interworking 指向。 */
export type ArmMode = "arm" | "thumb";

/** 内存权限位（与 Unicorn `PROT_*` 一致）。 */
export const MEMORY_PERMISSION = {
  NONE: 0,
  READ: 1,
  WRITE: 2,
  EXEC: 4,
  ALL: 7,
} as const;

export type MemoryPermission = number;

/** 虚拟内存页大小（Unicorn 的 `mem_map` / `mem_protect` 要求页对齐）。 */
export const PAGE_SIZE = 4096;

/** CPSR 中的 Thumb 状态位。 */
export const CPSR_THUMB_BIT = 0x20;

/** 32 位地址空间上限（不含）。 */
const ADDRESS_SPACE_END = 0x1_0000_0000;
/** Unicorn 指令数参数是有符号 32 位。 */
const MAX_INSTRUCTION_BUDGET = 0x7fff_ffff;

/** 判断 interworking 地址是否指向 Thumb 代码（最低位为 1）。 */
export function isThumbAddress(address: number): boolean {
  return ((address >>> 0) & 1) === 1;
}

/** 将 interworking 地址转为实际指令地址（清最低位）。 */
export function normalizeCodeAddress(address: number): number {
  return ((address >>> 0) & ~1) >>> 0;
}

/** 将实际指令地址转为 Thumb interworking 地址（置最低位）。 */
export function toThumbAddress(address: number): number {
  return (((address >>> 0) & ~1) | 1) >>> 0;
}

export interface CpuOptions {
  /** 初始模式；后续 `emuStart` 仍按入口地址最低位决定本轮模式。 */
  readonly mode?: ArmMode;
  /** 数据字节序，默认小端。 */
  readonly endianness?: "little" | "big";
}

export interface EmuStartOptions {
  /**
   * 停止地址（含最低位语义：即便地址为奇数，也按其偶数指令地址比较）。
   * 当 PC 到达该地址时停止且不执行该处指令。
   */
  readonly until?: number;
  /**
   * 本轮允许执行的指令数上限；0 表示不限制。
   * 预算耗尽时正常返回，PC 停在下一待执行指令，可再次 `emuStart(resumeAddress())` 恢复。
   */
  readonly instructionBudget?: number;
}

export type ExecutionStopReason = "until" | "budget" | "stopped";

export interface ExecutionResult {
  readonly reason: ExecutionStopReason;
  /** 停止时的指令地址（偶数，不含 Thumb 最低位）。 */
  readonly pc: number;
  readonly mode: ArmMode;
  readonly thumb: boolean;
}

export interface MemoryRegion {
  /** 区间起始地址（含）。 */
  readonly begin: number;
  /** 区间结束地址（含，遵循 Unicorn `uc_mem_regions` 约定）。 */
  readonly end: number;
  readonly perms: number;
}

export interface CodeHookOptions {
  /** 拦截起始地址（含）；与 `end` 必须同时给出或同时省略。 */
  readonly begin?: number;
  /** 拦截结束地址（含）。 */
  readonly end?: number;
}

export type CodeHookCallback = (address: number, size: number) => void;

export interface CodeHookHandle {
  readonly active: boolean;
  /** 幂等移除钩子。 */
  remove(): void;
}

export class UnicornCpu {
  readonly #native: NativeUnicornInstance;
  readonly #module: NativeUnicornModule;
  readonly #registerIds: Record<ArmRegister, number>;
  #closed = false;
  #stopRequested = false;
  #hookError: unknown = undefined;
  #budgetActive = false;
  #budgetRemaining = 0;
  #budgetExhausted = false;
  #codeHookCount = 0;
  #executedWithoutCodeHooks = false;

  private constructor(
    nativeModule: NativeUnicornModule,
    instance: NativeUnicornInstance,
  ) {
    this.#module = nativeModule;
    this.#native = instance;
    const ids = {} as Record<ArmRegister, number>;
    for (const [name, constant] of Object.entries(ARM_REGISTERS)) {
      const id = nativeModule[constant];
      if (typeof id !== "number") {
        throw new Error(`Unicorn Wasm 模块缺少寄存器常量 ${constant}`);
      }
      ids[name as ArmRegister] = id;
    }
    this.#registerIds = ids;
  }

  /** 创建并打开一个 ARM / Thumb Unicorn 实例。 */
  static async create(options: CpuOptions = {}): Promise<UnicornCpu> {
    const native = await loadUnicornModule();
    const endian =
      options.endianness === "big"
        ? native.MODE_BIG_ENDIAN
        : native.MODE_LITTLE_ENDIAN;
    let instance: NativeUnicornInstance;
    try {
      instance = new native.Unicorn(native.ARCH_ARM, native.MODE_ARM | endian);
    } catch (error) {
      throw wrapNativeError("uc_open", error);
    }
    const cpu = new UnicornCpu(native, instance);
    cpu.#installBudgetHook();
    if (options.mode === "thumb") {
      cpu.setMode("thumb");
    }
    return cpu;
  }

  /** 当前加载的 Unicorn Engine 版本（2.1.4）。 */
  static version(): Promise<UnicornVersion> {
    return getUnicornVersion();
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** 当前指令模式（读取 CPSR.T）。 */
  get mode(): ArmMode {
    this.#assertOpen();
    return (this.readRegister("cpsr") & CPSR_THUMB_BIT) !== 0 ? "thumb" : "arm";
  }

  /** 当前 PC 的指令地址（清最低位）。 */
  get pc(): number {
    return normalizeCodeAddress(this.readRegister("pc"));
  }

  /** 切换 ARM / Thumb 模式（只维护 CPSR.T 位）。 */
  setMode(mode: ArmMode): void {
    this.#assertOpen();
    const cpsr = this.readRegister("cpsr");
    const next =
      mode === "thumb"
        ? ((cpsr | CPSR_THUMB_BIT) >>> 0)
        : ((cpsr & ~CPSR_THUMB_BIT) >>> 0);
    this.writeRegister("cpsr", next);
  }

  /** 恢复执行用的 interworking 地址：PC 偶数地址 + 当前模式最低位。 */
  resumeAddress(): number {
    this.#assertOpen();
    const pc = this.pc;
    return this.mode === "thumb" ? toThumbAddress(pc) : pc;
  }

  readRegister(register: ArmRegister): number {
    this.#assertOpen();
    const id = this.#registerId(register);
    try {
      return this.#native.reg_read_i32(id) >>> 0;
    } catch (error) {
      throw wrapNativeError("uc_reg_read", error);
    }
  }

  writeRegister(register: ArmRegister, value: number): void {
    this.#assertOpen();
    if (!Number.isInteger(value)) {
      throw new TypeError(`寄存器 ${register} 的值必须是整数：${String(value)}`);
    }
    const id = this.#registerId(register);
    try {
      this.#native.reg_write_i32(id, value >>> 0);
    } catch (error) {
      throw wrapNativeError("uc_reg_write", error);
    }
  }

  mapMemory(
    address: number,
    size: number,
    permissions: MemoryPermission = MEMORY_PERMISSION.ALL,
  ): void {
    this.#assertOpen();
    this.#assertMappedRange("mapMemory", address, size);
    this.#assertPermissions("mapMemory", permissions);
    try {
      this.#native.mem_map(address, size, permissions);
    } catch (error) {
      throw wrapNativeError("uc_mem_map", error);
    }
  }

  unmapMemory(address: number, size: number): void {
    this.#assertOpen();
    this.#assertMappedRange("unmapMemory", address, size);
    try {
      this.#native.mem_unmap(address, size);
    } catch (error) {
      throw wrapNativeError("uc_mem_unmap", error);
    }
  }

  protectMemory(
    address: number,
    size: number,
    permissions: MemoryPermission,
  ): void {
    this.#assertOpen();
    this.#assertMappedRange("protectMemory", address, size);
    this.#assertPermissions("protectMemory", permissions);
    try {
      this.#native.mem_protect(address, size, permissions);
    } catch (error) {
      throw wrapNativeError("uc_mem_protect", error);
    }
  }

  readMemory(address: number, size: number): Uint8Array {
    this.#assertOpen();
    this.#assertRange("readMemory", address, size, true);
    if (size === 0) return new Uint8Array(0);
    try {
      return this.#native.mem_read(address, size);
    } catch (error) {
      throw wrapNativeError("uc_mem_read", error);
    }
  }

  writeMemory(address: number, bytes: Uint8Array): void {
    this.#assertOpen();
    this.#assertRange("writeMemory", address, bytes.length, true);
    if (bytes.length === 0) return;
    try {
      this.#native.mem_write(address, bytes);
    } catch (error) {
      throw wrapNativeError("uc_mem_write", error);
    }
  }

  /** 已映射内存区间（含 `end`，与 Unicorn 一致）。 */
  memoryRegions(): MemoryRegion[] {
    this.#assertOpen();
    try {
      return this.#native.mem_regions().map((region) => ({
        begin: Number(region.begin),
        end: Number(region.end),
        perms: region.perms,
      }));
    } catch (error) {
      throw wrapNativeError("uc_mem_regions", error);
    }
  }

  /**
   * 清空翻译块缓存（TB cache）。
   *
   * Unicorn 不会在 `writeMemory` 后自动使已翻译代码失效，也不会为已经
   * 翻译过的代码补上新注册的代码钩子。修改可执行内存（自修改代码、加载
   * `.ext` 等）或在执行过代码之后新增代码钩子时，需要调用本方法。
   *
   * 实现方式为对当前可执行区间执行「读出 → 解除映射 → 原权限重映射 → 写回」，
   * 因此会保留内存内容与权限。该操作较重，不应在热路径频繁调用。
   */
  flushTranslationCache(): void {
    this.#assertOpen();
    const regions = this.memoryRegions().filter(
      (region) => (region.perms & MEMORY_PERMISSION.EXEC) !== 0,
    );
    for (const region of regions) {
      const size = region.end - region.begin + 1;
      const contents = this.readMemory(region.begin, size);
      try {
        this.#native.mem_unmap(region.begin, size);
      } catch (error) {
        throw wrapNativeError("uc_mem_unmap", error);
      }
      try {
        this.#native.mem_map(region.begin, size, region.perms);
      } catch (error) {
        throw wrapNativeError("uc_mem_map", error);
      }
      try {
        this.#native.mem_write(region.begin, contents);
      } catch (error) {
        throw wrapNativeError("uc_mem_write", error);
      }
    }
    this.#executedWithoutCodeHooks = false;
  }

  /**
   * 注册代码执行钩子（在指令执行前触发，命中区间两端均包含）。
   *
   * 回调地址已转换为 number；若回调抛出异常，会停止本轮执行并
   * 在 `emuStart` 返回时重新抛出该异常，避免异常穿越 Wasm 边界。
   */
  hookCode(callback: CodeHookCallback, options: CodeHookOptions = {}): CodeHookHandle {
    return this.#addExecutionHook("hookCode", this.#module.HOOK_CODE, callback, options);
  }

  /**
   * 注册基本块钩子（在每个翻译块入口触发，命中区间两端均包含）。
   *
   * 回调签名与 `hookCode` 相同，收到块起始地址与块大小；异常与停止语义
   * 与 `hookCode` 一致。可用于全局 PC 守卫（如 core 层的非法 PC 检查）。
   */
  hookBlock(callback: CodeHookCallback, options: CodeHookOptions = {}): CodeHookHandle {
    return this.#addExecutionHook("hookBlock", this.#module.HOOK_BLOCK, callback, options);
  }

  #addExecutionHook(
    label: string,
    hookType: number,
    callback: CodeHookCallback,
    options: CodeHookOptions,
  ): CodeHookHandle {
    this.#assertOpen();
    if (typeof callback !== "function") {
      throw new TypeError(`${label} 需要回调函数`);
    }
    const hasBegin = options.begin !== undefined;
    const hasEnd = options.end !== undefined;
    if (hasBegin !== hasEnd) {
      throw new TypeError(`${label} 的 begin 与 end 必须同时提供或同时省略`);
    }
    if (hasBegin && hasEnd) {
      this.#assertRange(label, options.begin!, 1, true);
      this.#assertRange(label, options.end!, 1, true);
      if (options.begin! > options.end!) {
        throw new RangeError(`${label} 的 begin 不得大于 end`);
      }
    }

    // 注册首个代码钩子前，若代码曾在不含用户代码钩子的情况下执行过，
    // 已翻译的 TB 可能没有代码钩子调用点，需要清空 TB 缓存。
    if (hookType === this.#module.HOOK_CODE && this.#executedWithoutCodeHooks) {
      this.flushTranslationCache();
    }

    const listener = (...args: unknown[]): void => {
      if (this.#closed || this.#budgetExhausted) return;
      const address = Number(args[1]);
      const size = Number(args[2]);
      try {
        callback(address >>> 0, size >>> 0);
      } catch (error) {
        if (this.#hookError === undefined) this.#hookError = error;
        try {
          this.#native.emu_stop();
        } catch {
          // 停止失败时保留原始回调异常
        }
      }
    };

    let hook: NativeHook;
    try {
      hook = hasBegin
        ? this.#native.hook_add(
            hookType,
            listener,
            undefined,
            options.begin,
            options.end,
          )
        : this.#native.hook_add(hookType, listener);
    } catch (error) {
      throw wrapNativeError("uc_hook_add", error);
    }
    if (hookType === this.#module.HOOK_CODE) this.#codeHookCount += 1;
    let active = true;
    return {
      get active(): boolean {
        return active;
      },
      remove: (): void => {
        if (!active) return;
        active = false;
        if (hookType === this.#module.HOOK_CODE) this.#codeHookCount -= 1;
        try {
          this.#native.hook_del(hook);
        } catch (error) {
          throw wrapNativeError("uc_hook_del", error);
        }
      },
    };
  }

  /**
   * 执行 Guest 代码。
   *
   * `startAddress` 按 interworking 地址解释：最低位 1 表示 Thumb，0 表示 ARM；
   * 实际起始 PC 为清最低位后的偶数地址。本轮返回后 `pc` / `mode` 描述
   * 可恢复现场（预算耗尽时用 `resumeAddress()` 即可继续）。
   *
   * 该 Wasm 构建为单线程，不支持 Unicorn 的 timeout 参数（否则进程中止）；
   * 实测其原生指令计数参数 `count > 0` 或全局代码钩子在翻译块内发生访存
   * 异常（该块不以分支结尾）时会触发 Wasm `memory access out of bounds` 并
   * 破坏实例（详见 ADR-0005）。因此这里始终以 `count = 0` 调用原生
   * `uc_emu_start`，指令预算改由常驻 `UC_HOOK_BLOCK` 钩子按基本块指令数
   * 保守扣减并调用 `uc_emu_stop()` 中断：若下一基本块放不进剩余预算，
   * 就在块开始处停止（实际执行数不超过预算，PC 停在该块首址，可安全续跑）。
   */
  emuStart(startAddress: number, options: EmuStartOptions = {}): ExecutionResult {
    this.#assertOpen();
    this.#assertRange("emuStart", startAddress, 1, true);

    const budget = options.instructionBudget ?? 0;
    if (
      !Number.isInteger(budget) ||
      budget < 0 ||
      budget > MAX_INSTRUCTION_BUDGET
    ) {
      throw new RangeError(
        `emuStart 的 instructionBudget 必须在 0..${MAX_INSTRUCTION_BUDGET} 内：${String(options.instructionBudget)}`,
      );
    }

    let until: number | undefined;
    if (options.until !== undefined) {
      this.#assertRange("emuStart(until)", options.until, 1, true);
      until = normalizeCodeAddress(options.until);
    }

    const thumb = isThumbAddress(startAddress);
    this.#stopRequested = false;
    this.#hookError = undefined;
    if (this.#codeHookCount === 0) this.#executedWithoutCodeHooks = true;
    this.#budgetActive = budget > 0;
    this.#budgetRemaining = budget;
    this.#budgetExhausted = false;
    this.setMode(thumb ? "thumb" : "arm");

    let nativeFailure: unknown;
    try {
      // 入口地址的最低位交给 Unicorn 解释为 interworking（bit0=1 → Thumb），
      // 不能提前清掉，否则会回到 CPSR.T 之前的模式。
      this.#native.emu_start(startAddress >>> 0, until ?? 0, 0, 0);
    } catch (error) {
      nativeFailure = error;
    }

    const hookError = this.#hookError;
    const stopRequested = this.#stopRequested;
    const budgetExhausted = this.#budgetExhausted;
    this.#hookError = undefined;
    this.#stopRequested = false;
    this.#budgetActive = false;
    this.#budgetExhausted = false;
    this.#budgetRemaining = 0;
    if (hookError !== undefined) {
      throw hookError;
    }
    if (nativeFailure !== undefined) {
      throw wrapNativeError("uc_emu_start", nativeFailure);
    }

    const pc = this.pc;
    const mode = this.mode;
    let reason: ExecutionStopReason;
    if (stopRequested) {
      reason = "stopped";
    } else if (budgetExhausted) {
      reason = "budget";
    } else if (until !== undefined && pc === until) {
      reason = "until";
    } else if (budget > 0) {
      reason = "budget";
    } else {
      reason = "stopped";
    }
    return { reason, pc, mode, thumb: mode === "thumb" };
  }

  /**
   * 安装常驻的指令预算钩子（基本块钩子；必须早于所有用户钩子注册）。
   *
   * 使用 `UC_HOOK_BLOCK` 而非 `UC_HOOK_CODE` 或原生 count 的原因（ADR-0005）：
   * 该 Wasm 构建在存在全局代码钩子或原生 count>0 时，若翻译块内发生访存异常
   * 且该块不以分支结束，会触发 Wasm `memory access out of bounds` 并破坏实例。
   * 基本块钩子 + 原生 count=0 不触发该缺陷；代价是预算按基本块粒度保守中断：
   * 当下一基本块的指令数超过剩余预算时，在块开始处停止（实际执行数不超过预算），
   * PC 停在该块首地址，可以安全续跑。
   */
  #installBudgetHook(): void {
    const listener = (...args: unknown[]): void => {
      if (this.#closed || !this.#budgetActive) return;
      const size = Number(args[2]);
      let thumb = false;
      try {
        thumb =
          (this.#native.reg_read_i32(this.#registerIds.cpsr) & CPSR_THUMB_BIT) !==
          0;
      } catch {
        thumb = false;
      }
      const instructionBytes = thumb ? 2 : 4;
      const blockInstructions = Math.max(
        1,
        Math.floor(Number.isFinite(size) && size > 0 ? size / instructionBytes : 1),
      );
      if (this.#budgetRemaining < blockInstructions) {
        this.#budgetExhausted = true;
        try {
          this.#native.emu_stop();
        } catch {
          // 停止失败时保留预算耗尽标记，由本轮返回状态报告
        }
        return;
      }
      this.#budgetRemaining -= blockInstructions;
    };
    try {
      this.#native.hook_add(this.#module.HOOK_BLOCK, listener);
    } catch (error) {
      throw wrapNativeError("uc_hook_add", error);
    }
  }

  /** 请求停止当前或下一次 `emuStart` 执行。 */
  emuStop(): void {
    this.#assertOpen();
    this.#stopRequested = true;
    try {
      this.#native.emu_stop();
    } catch (error) {
      throw wrapNativeError("uc_emu_stop", error);
    }
  }

  /** 关闭实例；幂等。 */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#native.close();
    } catch (error) {
      throw wrapNativeError("uc_close", error);
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error("UnicornCpu 已关闭");
    }
  }

  #registerId(register: ArmRegister): number {
    const id = this.#registerIds[register];
    if (id === undefined) {
      throw new RangeError(
        `未知 ARM 寄存器 "${String(register)}"，可用寄存器：${Object.keys(ARM_REGISTERS).join(", ")}`,
      );
    }
    return id;
  }

  #assertRange(
    operation: string,
    address: number,
    size: number,
    allowZeroSize: boolean,
  ): void {
    if (!Number.isInteger(address) || address < 0 || address >= ADDRESS_SPACE_END) {
      throw new RangeError(
        `${operation}: address 必须是 32 位无符号整数：${String(address)}`,
      );
    }
    if (!Number.isInteger(size) || size < 0 || (!allowZeroSize && size === 0)) {
      throw new RangeError(`${operation}: size 非法：${String(size)}`);
    }
    if (size > 0 && address + size > ADDRESS_SPACE_END) {
      throw new RangeError(`${operation}: 地址区间越过 32 位地址空间`);
    }
  }

  #assertMappedRange(operation: string, address: number, size: number): void {
    this.#assertRange(operation, address, size, false);
    if (address % PAGE_SIZE !== 0 || size % PAGE_SIZE !== 0) {
      throw new RangeError(
        `${operation}: address 与 size 必须是 ${PAGE_SIZE} 字节页对齐（address=0x${address.toString(16)}，size=0x${size.toString(16)}）`,
      );
    }
  }

  #assertPermissions(operation: string, permissions: MemoryPermission): void {
    if (
      !Number.isInteger(permissions) ||
      permissions < 0 ||
      (permissions & ~MEMORY_PERMISSION.ALL) !== 0
    ) {
      throw new RangeError(
        `${operation}: 权限位必须是 0..${MEMORY_PERMISSION.ALL} 的位掩码：${String(permissions)}`,
      );
    }
  }
}

export { UnicornError };
