/**
 * MRP 模拟器 —— 虚拟内存与双向 ABI 桥接（核心枢纽）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 职责：
 *   - 映射 MRP 标准虚拟内存布局，安装跳板区函数指针表钩子；
 *   - Guest → Host：在跳板槽位拦截调用，按 AAPCS 解码参数、执行原生实现、
 *     写回 R0，并按 LR 最低位恢复 CPSR.T 与返回 PC；
 *   - Host → Guest：保存 / 恢复寄存器现场，向回调注入参数，LR 设为哨兵
 *     `0x0001FFFF`，在哨兵停止地址结束本轮执行；
 *   - 重入纪律：同一时刻只允许一层 Host → Guest 重入，重入期间的新回调
 *     进入 FIFO 事件队列，由 `dispatchQueuedGuestCalls` 在本轮结束后派发；
 *   - 全局 PC 守卫与异常快照（GuestFaultError / UnknownApiError）。
 */

import {
  UnicornCpu,
  UnicornError,
  normalizeCodeAddress,
  type ArmMode,
  type CodeHookHandle,
} from "@gausszhou/mrp-unicorn";
import {
  validateApiDescriptor,
  decodeApiArgument,
  type ApiCallRecord,
  type ApiDescriptor,
  type RegisteredApi,
} from "./abi.ts";
import {
  captureRegisterSnapshot,
  guestFaultFromUnicornError,
  GuestFaultError,
  UnknownApiError,
  type RegisterSnapshot,
} from "./diagnostics.ts";
import {
  LAST_TRAMPOLINE_STUB_BYTE,
  SENTINEL_ADDRESS,
  SENTINEL_STOP_ADDRESS,
  STACK_TOP,
  TRAMPOLINE_STUB_BASE,
  TRAMPOLINE_STUB_LIMIT,
  isExecutableAddress,
  isValidCodeAddress,
  mapMrpMemory,
  readUint32,
  stubAddress,
  stubIndexAt,
  writeUint32,
} from "./memory.ts";

/** 未显式指定时，单次 Guest 执行 / 回调的默认指令预算。 */
export const DEFAULT_INSTRUCTION_BUDGET = 1_000_000;
/** 黑盒追踪环形缓冲默认保留的 API 调用条数。 */
export const DEFAULT_CALL_LOG_LIMIT = 50;

const ARGUMENT_REGISTERS = ["r0", "r1", "r2", "r3"] as const;
const GENERAL_REGISTERS = [
  "r0",
  "r1",
  "r2",
  "r3",
  "r4",
  "r5",
  "r6",
  "r7",
  "r8",
  "r9",
  "r10",
  "r11",
  "r12",
] as const;

export interface AbiBridgeOptions {
  /** 默认指令预算（必须为正整数），默认 {@link DEFAULT_INSTRUCTION_BUDGET}。 */
  readonly instructionBudget?: number;
  /** 最近 API 调用日志保留条数，默认 {@link DEFAULT_CALL_LOG_LIMIT}。 */
  readonly callLogLimit?: number;
  /** 每次 API 调用完成后触发的监听器（异常不会影响 Guest）。 */
  readonly onApiCall?: (record: ApiCallRecord) => void;
  /** 初始 SP，默认栈顶 {@link STACK_TOP}。 */
  readonly initialSp?: number;
  /** 是否安装全局 PC 守卫（基本块钩子），默认开启。 */
  readonly guard?: boolean;
}

export interface GuestRunOptions {
  /** 到达该地址（比较偶数指令地址）时停止，不再执行该处指令。 */
  readonly until?: number;
  /** 本轮指令预算，默认桥接器默认值。 */
  readonly instructionBudget?: number;
}

export interface GuestRunResult {
  readonly reason: "until" | "budget" | "stopped";
  readonly pc: number;
  readonly mode: ArmMode;
  readonly thumb: boolean;
}

export interface InvokeGuestOptions {
  /** 本次回调的指令预算，默认桥接器默认值。 */
  readonly instructionBudget?: number;
}

/** 进入队列的 Host → Guest 回调事件。 */
export interface QueuedGuestCall {
  readonly callbackAddress: number;
  readonly args: readonly number[];
  readonly instructionBudget?: number;
}

export type GuestInvocationResult =
  | { readonly status: "completed"; readonly result: number }
  | { readonly status: "queued"; readonly queueLength: number }
  | { readonly status: "budget-exceeded"; readonly pc: number; readonly mode: ArmMode }
  | { readonly status: "stopped"; readonly pc: number; readonly mode: ArmMode };

export interface DispatchQueuedOptions {
  /** 本次最多派发的事件数；默认等于调用时队列长度。 */
  readonly maxEvents?: number;
}

/** 每次 API 调用的上下文（HLE 实现可按需访问桥接器与 CPU 内存）。 */
export interface ApiCallContext {
  readonly bridge: AbiBridge;
  readonly cpu: UnicornCpu;
  readonly index: number;
  readonly address: number;
  readonly descriptor: ApiDescriptor;
}

/** 宿主原生实现：返回值按描述写回 R0（`void` 忽略返回值）。 */
export type ApiImplementation = (
  context: ApiCallContext,
  ...args: number[]
) => number | void;

export interface QueuedGuestCallOutcome {
  readonly call: QueuedGuestCall;
  readonly outcome: GuestInvocationResult;
}

interface RegisteredApiEntry {
  readonly index: number;
  readonly address: number;
  readonly descriptor: ApiDescriptor;
  readonly implementation: ApiImplementation;
}

function hex(value: number): string {
  return `0x${(value >>> 0).toString(16).padStart(8, "0")}`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveInstructionBudget(value: number | undefined): number {
  const budget = value ?? DEFAULT_INSTRUCTION_BUDGET;
  if (!Number.isInteger(budget) || budget <= 0 || budget > 0x7fff_ffff) {
    throw new RangeError(
      `instructionBudget 必须是 1..${0x7fff_ffff} 的整数：${String(value)}`,
    );
  }
  return budget;
}

function normalizeGuestArgs(args: readonly number[]): number[] {
  if (!Array.isArray(args)) {
    throw new TypeError("Guest 参数必须是数字数组");
  }
  return args.map((value, index) => {
    if (!Number.isInteger(value)) {
      throw new TypeError(
        `第 ${index} 个 Guest 参数必须是整数：${String(value)}`,
      );
    }
    return value >>> 0;
  });
}

export class AbiBridge {
  readonly cpu: UnicornCpu;

  readonly #entries: Array<RegisteredApiEntry | undefined> = [];
  readonly #apiByName = new Map<string, number>();
  readonly #callLog: ApiCallRecord[] = [];
  readonly #queued: QueuedGuestCall[] = [];
  readonly #hooks: CodeHookHandle[] = [];
  readonly #instructionBudget: number;
  readonly #callLogLimit: number;
  readonly #onApiCall: ((record: ApiCallRecord) => void) | undefined;
  #sequence = 0;
  #busy = false;
  #closed = false;

  private constructor(cpu: UnicornCpu, options: AbiBridgeOptions) {
    this.cpu = cpu;
    this.#instructionBudget = resolveInstructionBudget(options.instructionBudget);
    const limit = options.callLogLimit ?? DEFAULT_CALL_LOG_LIMIT;
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new RangeError(`callLogLimit 必须是正整数：${String(limit)}`);
    }
    this.#callLogLimit = limit;
    this.#onApiCall = options.onApiCall;
  }

  /** 创建 CPU、映射 MRP 虚拟内存并安装桥接钩子。 */
  static async create(options: AbiBridgeOptions = {}): Promise<AbiBridge> {
    const cpu = await UnicornCpu.create();
    try {
      mapMrpMemory(cpu);
      const initialSp = options.initialSp ?? STACK_TOP;
      if (
        !Number.isInteger(initialSp) ||
        initialSp < 0 ||
        initialSp > 0xffff_ffff
      ) {
        throw new RangeError(`initialSp 非法：${String(initialSp)}`);
      }
      cpu.writeRegister("sp", initialSp);
      const bridge = new AbiBridge(cpu, options);
      bridge.#installHooks(options);
      return bridge;
    } catch (error) {
      cpu.close();
      throw error;
    }
  }

  get busy(): boolean {
    return this.#busy;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** 当前排队等待派发的 Host → Guest 事件数。 */
  get queuedCallCount(): number {
    return this.#queued.length;
  }

  /** 最近 API 调用记录（旧 → 新，受 `callLogLimit` 限制）。 */
  get recentCalls(): readonly ApiCallRecord[] {
    return [...this.#callLog];
  }

  /** 已注册的系统 API 数量（也等于下一个分配的槽位下标）。 */
  get apiCount(): number {
    return this.#entries.length;
  }

  /**
   * 在下一个跳板槽位注册系统 API。
   *
   * 返回的 `address` 即 Guest 可调用的函数指针（`0x0001_0000 + index * 4`）。
   */
  registerApi(
    descriptor: ApiDescriptor,
    implementation: ApiImplementation,
  ): RegisteredApi {
    this.#assertOpen();
    const normalized = validateApiDescriptor(descriptor);
    if (typeof implementation !== "function") {
      throw new TypeError(`系统 API ${normalized.name} 的实现必须是函数`);
    }
    if (this.#apiByName.has(normalized.name)) {
      throw new Error(`系统 API 名称重复：${normalized.name}`);
    }
    const index = this.#entries.length;
    if (index >= TRAMPOLINE_STUB_LIMIT) {
      throw new RangeError(
        `跳板槽位已满（最多 ${TRAMPOLINE_STUB_LIMIT} 个）：无法注册 ${normalized.name}`,
      );
    }
    const address = stubAddress(index);
    const entry: RegisteredApiEntry = {
      index,
      address,
      descriptor: normalized,
      implementation,
    };
    this.#entries.push(entry);
    this.#apiByName.set(normalized.name, index);
    return {
      index,
      address,
      name: normalized.name,
      descriptor: normalized,
    };
  }

  /** 按名称查询已注册 API 的桩地址（供合成程序构造调用）。 */
  apiAddress(name: string): number | undefined {
    const index = this.#apiByName.get(name);
    return index === undefined ? undefined : stubAddress(index);
  }

  /** 按注册顺序返回所有已注册 API 的句柄（供模块导出表注入使用）。 */
  listApis(): readonly RegisteredApi[] {
    return this.#entries.flatMap((entry) =>
      entry === undefined
        ? []
        : [
            {
              index: entry.index,
              address: entry.address,
              name: entry.descriptor.name,
              descriptor: entry.descriptor,
            },
          ],
    );
  }

  /**
   * 运行主程序 / 继续执行 Guest。
   *
   * 顶层调用；重入期间不可再次调用（宿主回调请使用 `invokeGuest`）。
   * 异常（Unicorn 错误、非法 PC、未知 API 等）转换为带寄存器快照的错误抛出。
   */
  runGuest(entryAddress: number, options: GuestRunOptions = {}): GuestRunResult {
    this.#assertOpen();
    if (this.#busy) {
      throw new Error(
        "Guest 正在执行，不能在重入期间再次调用 runGuest；宿主回调请使用 invokeGuest 排队",
      );
    }
    const entry = this.#normalizeGuestEntry(entryAddress, "Guest 入口");
    let until: number | undefined;
    if (options.until !== undefined) {
      if (
        !Number.isInteger(options.until) ||
        options.until < 0 ||
        options.until > 0xffff_ffff
      ) {
        throw new RangeError(`runGuest 的 until 地址非法：${String(options.until)}`);
      }
      until = normalizeCodeAddress(options.until);
    }
    const budget = resolveInstructionBudget(
      options.instructionBudget ?? this.#instructionBudget,
    );

    this.#busy = true;
    try {
      const run = this.cpu.emuStart(entry, {
        ...(until !== undefined ? { until } : {}),
        instructionBudget: budget,
      });
      return { reason: run.reason, pc: run.pc, mode: run.mode, thumb: run.thumb };
    } catch (error) {
      throw this.#toGuestFault(error, "Guest 执行失败");
    } finally {
      this.#busy = false;
    }
  }

  /**
   * 宿主主动调用 Guest 回调（Host → Guest 重入）。
   *
   * - 空闲时：保存当前寄存器现场 → 注入参数（R0–R3 + 栈）→ LR 设为哨兵
   *   `0x0001FFFF` → 执行到哨兵停止地址 → 恢复现场并返回 R0；
   * - 若当前已经在 Guest 执行 / 重入中：不嵌套执行，事件进入 FIFO 队列并返回
   *   `{ status: "queued" }`，在本轮结束后由 `dispatchQueuedGuestCalls` 派发；
   * - 回调预算耗尽 / 被停止时恢复外层现场并返回对应状态；
   * - 回调异常时恢复外层现场，并抛出带寄存器快照的错误（UnknownApiError /
   *   GuestFaultError）。
   */
  invokeGuest(
    callbackAddress: number,
    args: readonly number[] = [],
    options: InvokeGuestOptions = {},
  ): GuestInvocationResult {
    this.#assertOpen();
    const address = this.#normalizeGuestEntry(callbackAddress, "回调");
    const normalizedArgs = normalizeGuestArgs(args);
    const budget =
      options.instructionBudget === undefined
        ? undefined
        : resolveInstructionBudget(options.instructionBudget);

    if (this.#busy) {
      this.#queued.push({
        callbackAddress: address,
        args: normalizedArgs,
        ...(budget !== undefined ? { instructionBudget: budget } : {}),
      });
      return { status: "queued", queueLength: this.#queued.length };
    }
    return this.#executeCallback(address, normalizedArgs, budget);
  }

  /**
   * 在本轮结束后派发排队中的 Host → Guest 事件（FIFO）。
   *
   * 默认最多派发调用开始时的队列长度；派发期间新入队的事件留给下一次派发。
   * 若某个回调异常，异常向上抛出，尚未派发的事件保留在队列中。
   */
  dispatchQueuedGuestCalls(
    options: DispatchQueuedOptions = {},
  ): QueuedGuestCallOutcome[] {
    this.#assertOpen();
    if (this.#busy) {
      throw new Error("Guest 正在执行，排队事件只能在本轮结束后派发");
    }
    const maxEvents = options.maxEvents ?? this.#queued.length;
    if (!Number.isInteger(maxEvents) || maxEvents < 0) {
      throw new RangeError(`maxEvents 必须是非负整数：${String(options.maxEvents)}`);
    }
    const outcomes: QueuedGuestCallOutcome[] = [];
    while (outcomes.length < maxEvents && this.#queued.length > 0) {
      const call = this.#queued.shift()!;
      const outcome = this.#executeCallback(
        call.callbackAddress,
        [...call.args],
        call.instructionBudget,
      );
      outcomes.push({ call, outcome });
    }
    return outcomes;
  }

  /** 请求停止当前 / 下一次 Guest 执行（可在宿主 API 实现中调用）。 */
  stopGuest(): void {
    this.#assertOpen();
    this.cpu.emuStop();
  }

  /** 关闭桥接器：移除钩子并释放 CPU 实例；幂等。 */
  close(): void {
    if (this.#closed) return;
    if (this.#busy) {
      throw new Error("Guest 正在执行，不能关闭 AbiBridge");
    }
    this.#closed = true;
    for (const hook of this.#hooks.splice(0)) {
      try {
        hook.remove();
      } catch {
        // 关闭期忽略钩子移除失败，继续释放 CPU
      }
    }
    this.cpu.close();
  }

  #installHooks(options: AbiBridgeOptions): void {
    try {
      this.#hooks.push(
        this.cpu.hookCode(
          (address) => this.#handleTrampoline(address),
          { begin: TRAMPOLINE_STUB_BASE, end: LAST_TRAMPOLINE_STUB_BYTE },
        ),
      );
      if (options.guard !== false) {
        this.#hooks.push(
          this.cpu.hookBlock((address) => this.#guardProgramCounter(address)),
        );
      }
    } catch (error) {
      for (const hook of this.#hooks.splice(0)) {
        try {
          hook.remove();
        } catch {
          // 忽略清理失败
        }
      }
      throw error;
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error("AbiBridge 已关闭");
    }
  }

  #normalizeGuestEntry(address: number, label: string): number {
    if (!Number.isInteger(address)) {
      throw new TypeError(`${label}地址必须是整数：${String(address)}`);
    }
    if (address < 0 || address > 0xffff_ffff) {
      throw new RangeError(`${label}地址超出 32 位范围：${String(address)}`);
    }
    const value = address >>> 0;
    if (!isValidCodeAddress(value)) {
      throw new RangeError(
        `${label}地址 ${hex(value)} 不在合法代码段（0x00100000 - 0x004fffff）`,
      );
    }
    return value;
  }

  #guardProgramCounter(address: number): void {
    const normalized = normalizeCodeAddress(address);
    if (!isExecutableAddress(normalized)) {
      throw new GuestFaultError(
        `非法 PC：${hex(normalized)} 不在可执行区间（代码区 / 跳板区）`,
        { codeName: "MRP_ERR_INVALID_PC" },
        captureRegisterSnapshot(this.cpu),
      );
    }
  }

  #handleTrampoline(address: number): void {
    const normalized = normalizeCodeAddress(address);
    const index = stubIndexAt(normalized);
    if (index === undefined) {
      throw new GuestFaultError(
        `非法跳板地址 ${hex(normalized)}：不是函数指针表槽位起址`,
        { codeName: "MRP_ERR_INVALID_TRAMPOLINE" },
        captureRegisterSnapshot(this.cpu),
      );
    }

    const sequence = ++this.#sequence;
    const entry = this.#entries[index];
    if (entry === undefined) {
      this.#record({
        sequence,
        address: normalized,
        index,
        name: null,
        args: [],
        error: "unknown-api",
      });
      throw new UnknownApiError(
        normalized,
        index,
        captureRegisterSnapshot(this.cpu),
        this.recentCalls,
      );
    }

    const descriptor = entry.descriptor;
    const lr = this.cpu.readRegister("lr");
    const returnAddress = normalizeCodeAddress(lr);
    if (!isValidCodeAddress(returnAddress)) {
      const message =
        `系统 API ${descriptor.name} 的返回地址 LR=${hex(lr)} 不在合法代码段` +
        "（0x00100000 - 0x004fffff）";
      this.#record({
        sequence,
        address: normalized,
        index,
        name: descriptor.name,
        args: [],
        error: message,
      });
      throw new GuestFaultError(
        message,
        { codeName: "MRP_ERR_INVALID_RETURN_ADDRESS" },
        captureRegisterSnapshot(this.cpu),
      );
    }

    let args: number[];
    try {
      args = this.#decodeArguments(descriptor.args ?? []);
    } catch (error) {
      const message = `读取系统 API ${descriptor.name} 的参数失败：${describeError(error)}`;
      this.#record({
        sequence,
        address: normalized,
        index,
        name: descriptor.name,
        args: [],
        error: message,
      });
      throw new GuestFaultError(
        message,
        { codeName: "MRP_ERR_ARGUMENT_READ", cause: error },
        captureRegisterSnapshot(this.cpu),
      );
    }

    const context: ApiCallContext = {
      bridge: this,
      cpu: this.cpu,
      index,
      address: normalized,
      descriptor,
    };
    let returned: number | void;
    try {
      returned = entry.implementation(context, ...args);
    } catch (error) {
      this.#record({
        sequence,
        address: normalized,
        index,
        name: descriptor.name,
        args,
        error: describeError(error),
      });
      throw error;
    }

    let result: number | undefined;
    const returns = descriptor.returns ?? "void";
    if (returns !== "void") {
      const value = returned ?? 0;
      if (typeof value !== "number" || !Number.isFinite(value)) {
        const message = `系统 API ${descriptor.name} 的返回值不是有限数字：${String(returned)}`;
        this.#record({
          sequence,
          address: normalized,
          index,
          name: descriptor.name,
          args,
          error: message,
        });
        throw new TypeError(message);
      }
      result = value >>> 0;
      this.cpu.writeRegister("r0", result);
    }

    // 返回 Guest：把 LR 原值写入 PC（保留最低位），Unicorn 会据此清最低位作为
    // 指令地址并切换 CPSR.T（奇数 → Thumb，偶数 → ARM）。实测在代码钩子内
    // 只写 CPSR.T 而不带最低位写 PC 不会生效。
    this.cpu.writeRegister("pc", lr);

    this.#record({
      sequence,
      address: normalized,
      index,
      name: descriptor.name,
      args,
      ...(result !== undefined ? { result } : {}),
    });
  }

  #decodeArguments(types: readonly ("u32" | "i32" | "pointer")[]): number[] {
    const values: number[] = [];
    const registerCount = Math.min(types.length, ARGUMENT_REGISTERS.length);
    for (let i = 0; i < registerCount; i += 1) {
      values.push(
        decodeApiArgument(this.cpu.readRegister(ARGUMENT_REGISTERS[i]!), types[i]!),
      );
    }
    if (types.length > ARGUMENT_REGISTERS.length) {
      const sp = this.cpu.readRegister("sp");
      for (let i = ARGUMENT_REGISTERS.length; i < types.length; i += 1) {
        const raw = sp + (i - ARGUMENT_REGISTERS.length) * 4;
        if (raw > 0xffff_ffff) {
          throw new RangeError("栈参数地址越过 32 位地址空间");
        }
        values.push(
          decodeApiArgument(readUint32(this.cpu, raw), types[i]!),
        );
      }
    }
    return values;
  }

  #prepareGuestCall(args: readonly number[]): void {
    for (let i = 0; i < ARGUMENT_REGISTERS.length; i += 1) {
      this.cpu.writeRegister(ARGUMENT_REGISTERS[i]!, args[i] ?? 0);
    }

    const extraCount = Math.max(0, args.length - ARGUMENT_REGISTERS.length);
    const sp = this.cpu.readRegister("sp");
    const rawSp = sp - extraCount * 4;
    if (rawSp < 0) {
      throw new RangeError(
        `注入 ${args.length} 个回调参数时栈空间不足（SP=${hex(sp)}）`,
      );
    }
    const alignedSp = (rawSp & ~7) >>> 0;
    for (let i = ARGUMENT_REGISTERS.length; i < args.length; i += 1) {
      writeUint32(
        this.cpu,
        (alignedSp + (i - ARGUMENT_REGISTERS.length) * 4) >>> 0,
        args[i]!,
      );
    }
    this.cpu.writeRegister("sp", alignedSp);
    // 回调返回点固定为 Thumb interworking 哨兵（实际停止地址 0x0001FFFE）。
    this.cpu.writeRegister("lr", SENTINEL_ADDRESS);
  }

  #executeCallback(
    callbackAddress: number,
    args: readonly number[],
    budgetOverride: number | undefined,
  ): GuestInvocationResult {
    const saved = captureRegisterSnapshot(this.cpu);
    const budget = resolveInstructionBudget(
      budgetOverride ?? this.#instructionBudget,
    );
    this.#busy = true;
    try {
      this.#prepareGuestCall(args);
      const run = this.cpu.emuStart(callbackAddress, {
        until: SENTINEL_STOP_ADDRESS,
        instructionBudget: budget,
      });
      if (run.reason === "until" && run.pc === SENTINEL_STOP_ADDRESS) {
        return { status: "completed", result: this.cpu.readRegister("r0") };
      }
      if (run.reason === "budget") {
        return { status: "budget-exceeded", pc: run.pc, mode: run.mode };
      }
      return { status: "stopped", pc: run.pc, mode: run.mode };
    } catch (error) {
      throw this.#toGuestFault(error, "Guest 回调执行失败");
    } finally {
      try {
        this.#restoreSnapshot(saved);
      } finally {
        this.#busy = false;
      }
    }
  }

  #restoreSnapshot(snapshot: RegisterSnapshot): void {
    for (const register of GENERAL_REGISTERS) {
      this.cpu.writeRegister(register, snapshot[register]);
    }
    this.cpu.writeRegister("sp", snapshot.sp);
    this.cpu.writeRegister("lr", snapshot.lr);
    this.cpu.writeRegister("cpsr", snapshot.cpsr);
    this.cpu.writeRegister("pc", snapshot.pc);
  }

  #toGuestFault(error: unknown, phase: string): Error {
    if (error instanceof GuestFaultError || error instanceof UnknownApiError) {
      return error;
    }
    if (error instanceof UnicornError) {
      return guestFaultFromUnicornError(error, this.cpu, phase);
    }
    const message = error instanceof Error ? error.message : String(error);
    return new GuestFaultError(
      `${phase}：${message}`,
      { codeName: "MRP_ERR_ABORTED", cause: error },
      captureRegisterSnapshot(this.cpu),
    );
  }

  #record(record: ApiCallRecord): void {
    this.#callLog.push(record);
    while (this.#callLog.length > this.#callLogLimit) {
      this.#callLog.shift();
    }
    if (this.#onApiCall !== undefined) {
      try {
        this.#onApiCall(record);
      } catch (error) {
        // 追踪回调异常不应影响 Guest 执行，但需保留到控制台。
        console.error("API 追踪回调抛出异常：", error);
      }
    }
  }
}
