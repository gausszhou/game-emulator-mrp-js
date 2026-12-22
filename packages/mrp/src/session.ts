/**
 * MRP 模拟器 —— 会话门面与主循环（`MrpSession`）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `MrpSession` 把 MRP 包、模块加载器、`MrpRuntime` 与 `AbiBridge` 装配成
 * 可逐帧推进的会话：
 *   - 生命周期：ready → running ⇄ paused → stopped / faulted；
 *   - `start()` 运行主程序初始化并进入 running；`step(now?)` 推进一步帧；
 *   - 每帧顺序：① 到期定时器回调 → ② 轮询网络状态（宿主 `networkPoller`，再派发网络事件）
 *     → ③ 采集 / 派发输入事件 → ④ 派发重入排队事件（有上限）→ ⑤ 提交显存
 *     脏区 → ⑥ 刷新音频缓冲；
 *   - 所有 Guest 回调通过 `AbiBridge.invokeGuest` 的重入纪律执行（同一时刻只
 *     一层重入，其余排队）；每次 Guest 入口受 `frameInstructionBudget` 限制；
 *   - 死循环 / 访存异常 / 回调预算耗尽会被捕获为 `SessionFault`（含 PC、模式
 *     与寄存器快照），会话进入 `faulted`，不会卡住宿主；
 *   - `startDriving()` 通过可注入的 `FrameScheduler`（浏览器端为
 *     `requestAnimationFrame`）驱动逐帧 `step()`；无头测试可手动 `step`。
 */

import type {
  AudioSink,
  Clock,
  FrameScheduler,
  InputEvent,
  InputSource,
} from "@gausszhou/mrp-pal";
import {
  AbiBridge,
  CODE_END,
  CODE_START,
  GuestFaultError,
  STACK_TOP,
  UnknownApiError,
  captureRegisterSnapshot,
  parseMrp,
  MrpModuleLoader,
  VirtualFileSystem,
  type ApiCallRecord,
  type ArmMode,
  type GuestInvocationResult,
  type MrpPackage,
  type QueuedGuestCallOutcome,
  type RegisterSnapshot,
  type UnicornCpu,
} from "@gausszhou/mrp-core";
import {
  MrpRuntime,
  type BitmapFont,
  type DirtyRegion,
  type GlyphResolver,
  type HeapBlockInfo,
  type NetworkDriver,
  type SocketSnapshot,
  type TimerDispatchResult,
  type NetworkEvent,
} from "@gausszhou/mrp-runtime";
import { ApiTracer, type ApiTraceReport } from "./apiTracer.ts";
import { LuaBudgetError } from "./lua/value.ts";
import { LuaSessionBackend, type LuaSessionDiagnostics } from "./lua/sessionBackend.ts";
import {
  RealExtBudgetError,
  RealExtError,
  type RealExtGlyphProvider,
} from "./realExt.ts";

/** 会话状态机。 */
export type SessionState = "ready" | "running" | "paused" | "stopped" | "faulted";

/** 输入事件映射到 Guest 事件回调 `R0=eventCode, R1=p1, R2=p2` 的约定。 */
export const MRP_INPUT_EVENT = {
  KEY_DOWN: 1,
  KEY_UP: 2,
  POINTER_DOWN: 3,
  POINTER_UP: 4,
  POINTER_MOVE: 5,
} as const;

/**
 * 网络事件回调的事件码（合成 v1 约定）。
 *
 * 回调参数：`R0 = MRP_NETWORK_EVENT (6)`、`R1 = socketId`、
 * `R2 = NETWORK_EVENT_KIND`（1=CONNECTED、2=DATA、3=DISCONNECTED、4=ERROR）。
 * Guest 可在回调中调用 `mr_getSocketState` / `mr_getSocketError` / `mr_recv`
 * 查询状态并读取数据。
 */
export const MRP_NETWORK_EVENT = 6;

export interface InputDispatchResult {
  readonly event: InputEvent;
  /** Guest 事件回调结果；未注册回调时为 `null`。 */
  readonly outcome: GuestInvocationResult | null;
}

export type SessionFaultKind = "guest-fault" | "budget" | "internal";

/** 会话级故障报告（含位置）。 */
export interface SessionFault {
  readonly kind: SessionFaultKind;
  readonly message: string;
  /** 异常类别，例如 `UC_ERR_READ_UNMAPPED` / `MRP_ERR_BUDGET` / `UNKNOWN_API`。 */
  readonly codeName: string;
  /** 故障位置（偶数指令地址）。 */
  readonly pc: number;
  readonly mode?: ArmMode;
  readonly snapshot: RegisterSnapshot;
}

export interface MrpFrameResult {
  /** 从 1 开始的帧号。 */
  readonly frame: number;
  /** 本帧使用的时刻（毫秒）。 */
  readonly now: number;
  /** 距上一帧的间隔（首帧为 0；暂停期间不计入）。 */
  readonly deltaMs: number;
  readonly timers: readonly TimerDispatchResult[];
  readonly inputs: readonly InputDispatchResult[];
  readonly queuedEvents: readonly QueuedGuestCallOutcome[];
  readonly networkPolled: boolean;
  /** 本帧派发的网络事件（按到达顺序；回调可能未注册，此时事件仍被取走）。 */
  readonly networkEvents: readonly NetworkEvent[];
  /** 本帧 `framebuffer.flush()` 提交的区域。 */
  readonly dirtyRegion: DirtyRegion | undefined;
  /** 本帧 `flushAudio()` 交给宿主的字节数。 */
  readonly audioBytes: number;
  readonly budgetExceeded: boolean;
  /** 仅在发生故障的帧存在。 */
  readonly fault?: SessionFault;
  /** Lua / 真实 ABI 路径：本帧是否触发扩展定时器回调。 */
  readonly extensionTimerFired?: boolean;
  /** Lua / 真实 ABI 路径：本帧是否触发 Lua 固件定时器。 */
  readonly firmwareTimerFired?: boolean;
}

/** 会话当前主程序与扩展模块信息；两条路径共用。 */
export interface MrpSessionModules {
  readonly main: string | undefined;
  readonly extensions: readonly string[];
}

export interface SessionDiagnostics {
  readonly state: SessionState;
  readonly frameCount: number;
  readonly exited: boolean;
  readonly exitCode: number | undefined;
  readonly recentCalls: readonly ApiCallRecord[];
  readonly heapLeaks: readonly HeapBlockInfo[];
  readonly timersPending: number;
  readonly sockets: readonly SocketSnapshot[];
  readonly snapshot: RegisterSnapshot;
  /** 启发式调用栈：从 SP 向上扫描栈上落在代码段的返回地址（最多 8 个）。 */
  readonly guestCallStack: readonly number[];
  /** API 黑盒追踪聚合（缺失未注册跳板 / 失败调用 / 使用统计）。 */
  readonly apiTrace: ApiTraceReport;
  readonly fault: SessionFault | undefined;
  readonly modules: MrpSessionModules;
  /** Lua / 真实 ABI 路径的额外诊断；合成 ARM 路径不提供。 */
  readonly lua?: LuaSessionDiagnostics;
}

export interface MrpSessionOptions {
  /** 已解析的 MRP 包；与 `packageBytes` 二选一。 */
  readonly package?: MrpPackage;
  /** 原始 `.mrp` 字节（内部 `parseMrp` 解析）。 */
  readonly packageBytes?: Uint8Array;
  readonly clock?: Clock;
  readonly audio?: AudioSink;
  readonly audioRingCapacityBytes?: number;
  readonly font?: BitmapFont | GlyphResolver;
  /** 真实 ABI 的可选字形提供者（Web 宿主可用浏览器字体生成点阵字）。 */
  readonly extGlyphProvider?: RealExtGlyphProvider;
  readonly width?: number;
  readonly height?: number;
  readonly vfs?: VirtualFileSystem;
  readonly networkDriver?: NetworkDriver;
  /** 每帧轮询网络状态的宿主回调（在定时器之后、输入之前调用）。 */
  readonly networkPoller?: () => void;
  /** 每帧输入来源（在 `enqueueInput` 的事件之后采集）。 */
  readonly inputSource?: InputSource;
  /**
   * 主程序 / 每个 Guest 回调 / 每帧回调入口的指令预算，默认 8,000,000。
   * 真实应用可能在某一次定时器回调里完成首屏资源解压 / 解密，预算过低会
   * 在正常加载阶段误判为死循环；提高默认值仍保留有限的上限保护。
   */
  readonly frameInstructionBudget?: number;
  /**
   * 启动阶段（`start()` 执行主程序与真实扩展初始化）的指令预算，默认
   * 64,000,000。真实应用可能在启动时一次性解压 / 解密大量资源，启动预算
   * 只用于这一阶段，进入帧循环后恢复为 `frameInstructionBudget`。
   */
  readonly startupInstructionBudget?: number;
  /** 每帧最多派发的重入排队事件数，默认 256。 */
  readonly maxEventsPerFrame?: number;
  /** 诊断保留的最近 API 调用条数，默认 50。 */
  readonly diagnosticsLimit?: number;
  /** 帧驱动调度器；省略时 `startDriving()` 使用 `setTimeout` 兜底（约 16ms）。 */
  readonly scheduler?: FrameScheduler;
  /** `start()` 后自动开始帧驱动（默认 `false`，由调用方决定手动或驱动）。 */
  readonly autoDrive?: boolean;
  /** 驱动模式下每帧完成后的回调。 */
  readonly onFrame?: (frame: MrpFrameResult) => void;
}

const DEFAULT_FRAME_INSTRUCTION_BUDGET = 8_000_000;
const DEFAULT_STARTUP_INSTRUCTION_BUDGET = 64_000_000;
const DEFAULT_MAX_EVENTS_PER_FRAME = 256;
const DEFAULT_DIAGNOSTICS_LIMIT = 50;
const DEFAULT_DRIVE_INTERVAL_MS = 16;
const MAX_INPUT_COORDINATE = 0xffff_ffff;
const STACK_SCAN_WORDS = 64;
const MAX_CALL_STACK_ENTRIES = 8;

function toHex(value: number): string {
  return `0x${(value >>> 0).toString(16).padStart(8, "0")}`;
}

/** 无注入时的单调时钟（优先 `performance.now()`，否则 `Date.now()`）。 */
function createDefaultClock(): Clock {
  const perf = (globalThis as { performance?: { now?: () => number } })
    .performance;
  if (perf !== undefined && typeof perf.now === "function") {
    return { now: () => perf.now!() };
  }
  return { now: () => Date.now() };
}

/** 无注入时的帧调度兜底（`setTimeout` 约 16ms）；浏览器宿主应注入 rAF 调度器。 */
function createTimeoutScheduler(): FrameScheduler {
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  let nextHandle = 1;
  return {
    request(callback) {
      const handle = nextHandle++;
      const timeout = setTimeout(() => {
        timers.delete(handle);
        callback(createDefaultClock().now());
      }, DEFAULT_DRIVE_INTERVAL_MS);
      timers.set(handle, timeout);
      return handle;
    },
    cancel(handle) {
      const timeout = timers.get(handle);
      if (timeout !== undefined) {
        clearTimeout(timeout);
        timers.delete(handle);
      }
    },
  };
}

function assertFinite(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${label} 必须是有限数字：${String(value)}`);
  }
}

function assertInteger(
  value: number,
  label: string,
  minimum = -0x8000_0000,
  maximum = MAX_INPUT_COORDINATE,
): void {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(
      `${label} 必须是 ${minimum}..${maximum} 的整数：${String(value)}`,
    );
  }
}

function validateInputEvent(event: InputEvent): InputEvent {
  if (typeof event !== "object" || event === null) {
    throw new TypeError("输入事件必须是对象");
  }
  if (
    event.kind !== "keydown" &&
    event.kind !== "keyup" &&
    event.kind !== "pointerdown" &&
    event.kind !== "pointerup" &&
    event.kind !== "pointermove"
  ) {
    throw new RangeError(`未知输入事件类型：${String(event.kind)}`);
  }
  const code = event.code ?? 0;
  const x = event.x ?? 0;
  const y = event.y ?? 0;
  assertInteger(code, "输入事件 code", 0, MAX_INPUT_COORDINATE);
  assertInteger(x, "输入事件 x", 0, MAX_INPUT_COORDINATE);
  assertInteger(y, "输入事件 y", 0, MAX_INPUT_COORDINATE);
  return {
    kind: event.kind,
    ...(event.code !== undefined ? { code } : {}),
    ...(event.x !== undefined ? { x } : {}),
    ...(event.y !== undefined ? { y } : {}),
  };
}

/**
 * 从当前 SP 向上扫描最多 64 个栈字，收集落在代码区（含 Thumb 低位语义）的
 * 候选返回地址，作为「疑似调用栈」诊断信息（启发式，不保证完整帧链）。
 */
function scanGuestCallStack(cpu: UnicornCpu, sp: number): number[] {
  if (!Number.isInteger(sp) || sp < 0 || sp >= STACK_TOP) return [];
  const length = Math.min(STACK_SCAN_WORDS * 4, STACK_TOP - sp);
  if (length < 4) return [];
  try {
    const bytes = cpu.readMemory(sp, length);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const addresses: number[] = [];
    for (let offset = 0; offset + 4 <= bytes.length; offset += 4) {
      const normalized = view.getUint32(offset, true) & ~1;
      if (
        normalized >= CODE_START &&
        normalized <= CODE_END &&
        !addresses.includes(normalized)
      ) {
        addresses.push(normalized);
        if (addresses.length >= MAX_CALL_STACK_ENTRIES) break;
      }
    }
    return addresses;
  } catch {
    return [];
  }
}

/** 把输入事件编码为 Guest 事件回调参数 `(eventCode, p1, p2)`。 */
export function encodeInputEvent(event: InputEvent): {
  readonly eventCode: number;
  readonly p1: number;
  readonly p2: number;
} {
  switch (event.kind) {
    case "keydown":
      return {
        eventCode: MRP_INPUT_EVENT.KEY_DOWN,
        p1: (event.code ?? 0) >>> 0,
        p2: 0,
      };
    case "keyup":
      return {
        eventCode: MRP_INPUT_EVENT.KEY_UP,
        p1: (event.code ?? 0) >>> 0,
        p2: 0,
      };
    case "pointerdown":
      return {
        eventCode: MRP_INPUT_EVENT.POINTER_DOWN,
        p1: (event.x ?? 0) >>> 0,
        p2: (event.y ?? 0) >>> 0,
      };
    case "pointerup":
      return {
        eventCode: MRP_INPUT_EVENT.POINTER_UP,
        p1: (event.x ?? 0) >>> 0,
        p2: (event.y ?? 0) >>> 0,
      };
    case "pointermove":
      return {
        eventCode: MRP_INPUT_EVENT.POINTER_MOVE,
        p1: (event.x ?? 0) >>> 0,
        p2: (event.y ?? 0) >>> 0,
      };
  }
}

/**
 * 从异常链中找出真实 `.ext` 运行时在恢复保存寄存器之前抓取的现场。
 *
 * Lua VM 会把宿主错误包装成 `LuaError`，这里沿 `cause` 链找回原始
 * `RealExtError`，避免故障报告使用已恢复的（通常是全零的）寄存器。
 */
function realExtFaultSnapshot(error: unknown): RegisterSnapshot | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (current instanceof RealExtError && current.snapshot !== undefined) {
      return current.snapshot;
    }
    if (typeof current !== "object") break;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function emptyRegisterSnapshot(): RegisterSnapshot {
  return {
    r0: 0,
    r1: 0,
    r2: 0,
    r3: 0,
    r4: 0,
    r5: 0,
    r6: 0,
    r7: 0,
    r8: 0,
    r9: 0,
    r10: 0,
    r11: 0,
    r12: 0,
    sp: 0,
    lr: 0,
    pc: 0,
    cpsr: 0,
    mode: "arm",
    thumb: false,
  };
}

function isLuaStartPackage(pkg: MrpPackage): boolean {
  let hasStartMr = false;
  let hasArmMain = false;
  for (const entry of pkg.entries) {
    const name = entry.name.toLowerCase();
    if (name === "start.mr") hasStartMr = true;
    if (name === "main.bin" || name === "main.ext") hasArmMain = true;
  }
  return hasStartMr && !hasArmMain;
}

export class MrpSession {
  readonly bridge: AbiBridge;
  readonly runtime: MrpRuntime;
  readonly package: MrpPackage;
  readonly loader: MrpModuleLoader;
  readonly clock: Clock;
  /** 常驻 API 黑盒追踪器（按调用聚合，有界内存）。 */
  readonly tracer: ApiTracer;

  readonly #scheduler: FrameScheduler;
  readonly #inputSource: InputSource | undefined;
  readonly #networkPoller: (() => void) | undefined;
  readonly #frameInstructionBudget: number;
  readonly #maxEventsPerFrame: number;
  readonly #onFrame: ((frame: MrpFrameResult) => void) | undefined;
  readonly #autoDrive: boolean;
  readonly #lua: LuaSessionBackend | undefined;

  #state: SessionState = "ready";
  #fault: SessionFault | undefined;
  #frameCount = 0;
  #lastFrameAt: number | undefined;
  #pausedAt: number | undefined;
  #inputQueue: InputEvent[] = [];
  #driving = false;
  #wasDrivingBeforePause = false;
  #driveHandle: number | undefined;
  #drivingCallback: ((frame: MrpFrameResult) => void) | undefined;
  #disposed = false;

  private constructor(
    options: MrpSessionOptions,
    packageValue: MrpPackage,
    bridge: AbiBridge,
    runtime: MrpRuntime,
    loader: MrpModuleLoader,
    clock: Clock,
    tracer: ApiTracer,
    lua: LuaSessionBackend | undefined,
  ) {
    this.package = packageValue;
    this.bridge = bridge;
    this.runtime = runtime;
    this.loader = loader;
    this.clock = clock;
    this.tracer = tracer;
    this.#scheduler = options.scheduler ?? createTimeoutScheduler();
    this.#inputSource = options.inputSource;
    this.#networkPoller = options.networkPoller;
    this.#frameInstructionBudget =
      options.frameInstructionBudget ?? DEFAULT_FRAME_INSTRUCTION_BUDGET;
    if (
      !Number.isInteger(this.#frameInstructionBudget) ||
      this.#frameInstructionBudget <= 0
    ) {
      throw new RangeError(
        `frameInstructionBudget 必须是正整数：${String(options.frameInstructionBudget)}`,
      );
    }
    this.#maxEventsPerFrame =
      options.maxEventsPerFrame ?? DEFAULT_MAX_EVENTS_PER_FRAME;
    if (
      !Number.isInteger(this.#maxEventsPerFrame) ||
      this.#maxEventsPerFrame <= 0
    ) {
      throw new RangeError(
        `maxEventsPerFrame 必须是正整数：${String(options.maxEventsPerFrame)}`,
      );
    }
    this.#onFrame = options.onFrame;
    this.#autoDrive = options.autoDrive === true;
    this.#lua = lua;
  }

  /**
   * 创建会话：解析包（如有需要）、创建桥接器与运行时、加载主程序与全部
   * `.ext` 扩展模块；返回处于 `ready` 状态的会话（尚未执行主程序）。
   */
  static async create(options: MrpSessionOptions): Promise<MrpSession> {
    let packageValue: MrpPackage;
    if (options.package !== undefined) {
      packageValue = options.package;
    } else if (options.packageBytes !== undefined) {
      packageValue = parseMrp(options.packageBytes);
    } else {
      throw new TypeError("MrpSession.create 需要 package 或 packageBytes");
    }
    if (
      options.frameInstructionBudget !== undefined &&
      (!Number.isInteger(options.frameInstructionBudget) ||
        options.frameInstructionBudget <= 0)
    ) {
      throw new RangeError(
        `frameInstructionBudget 必须是正整数：${String(options.frameInstructionBudget)}`,
      );
    }
    if (
      options.maxEventsPerFrame !== undefined &&
      (!Number.isInteger(options.maxEventsPerFrame) ||
        options.maxEventsPerFrame <= 0)
    ) {
      throw new RangeError(
        `maxEventsPerFrame 必须是正整数：${String(options.maxEventsPerFrame)}`,
      );
    }
    if (
      options.startupInstructionBudget !== undefined &&
      (!Number.isInteger(options.startupInstructionBudget) ||
        options.startupInstructionBudget <= 0)
    ) {
      throw new RangeError(
        `startupInstructionBudget 必须是正整数：${String(options.startupInstructionBudget)}`,
      );
    }
    const clock = options.clock ?? createDefaultClock();
    const tracer = new ApiTracer();
    const bridge = await AbiBridge.create({
      callLogLimit: options.diagnosticsLimit ?? DEFAULT_DIAGNOSTICS_LIMIT,
      onApiCall: (record) => tracer.record(record),
    });
    let runtime: MrpRuntime | undefined;
    let luaBackend: LuaSessionBackend | undefined;
    try {
      runtime = new MrpRuntime({
        bridge,
        clock,
        ...(options.audio !== undefined ? { audio: options.audio } : {}),
        ...(options.audioRingCapacityBytes !== undefined
          ? { audioRingCapacityBytes: options.audioRingCapacityBytes }
          : {}),
        ...(options.font !== undefined ? { font: options.font } : {}),
        ...(options.width !== undefined ? { width: options.width } : {}),
        ...(options.height !== undefined ? { height: options.height } : {}),
        ...(options.vfs !== undefined ? { vfs: options.vfs } : {}),
        ...(options.networkDriver !== undefined
          ? { networkDriver: options.networkDriver }
          : {}),
      });
      const loader = new MrpModuleLoader(bridge, packageValue);
      if (isLuaStartPackage(packageValue)) {
        luaBackend = await LuaSessionBackend.create({
          package: packageValue,
          ...(options.packageBytes !== undefined
            ? { packageBytes: options.packageBytes }
            : {}),
          clock: () => clock.now(),
          instructionBudget:
            options.frameInstructionBudget ?? DEFAULT_FRAME_INSTRUCTION_BUDGET,
          startupInstructionBudget:
            options.startupInstructionBudget ?? DEFAULT_STARTUP_INSTRUCTION_BUDGET,
          width: options.width ?? (packageValue.header.screenWidth || 240),
          height: options.height ?? (packageValue.header.screenHeight || 320),
          diagnosticsLimit:
            options.diagnosticsLimit ?? DEFAULT_DIAGNOSTICS_LIMIT,
          onApiRecord: (record) => tracer.record(record),
          vfs: runtime.vfs,
          ...(options.extGlyphProvider !== undefined
            ? { glyphProvider: options.extGlyphProvider }
            : {}),
        });
      } else {
        const main = await loader.loadMain();
        for (const entry of packageValue.entries) {
          if (/\.ext$/i.test(entry.name) && entry.name !== main.name) {
            await loader.loadExtension(entry.name);
          }
        }
      }
      return new MrpSession(
        options,
        packageValue,
        bridge,
        runtime,
        loader,
        clock,
        tracer,
        luaBackend,
      );
    } catch (error) {
      luaBackend?.dispose();
      runtime?.dispose();
      if (!bridge.closed) {
        try {
          bridge.close();
        } catch {
          // 保留原始创建错误
        }
      }
      throw error;
    }
  }

  get state(): SessionState {
    return this.#state;
  }

  /** 最近一次故障（`faulted` 状态时存在，供诊断报告使用）。 */
  get fault(): SessionFault | undefined {
    return this.#fault;
  }

  get frameCount(): number {
    return this.#frameCount;
  }

  get driving(): boolean {
    return this.#driving;
  }

  /** 当前主程序与扩展模块信息；合成与 Lua 路径共用。 */
  get modules(): MrpSessionModules {
    if (this.#lua !== undefined) return this.#lua.modules;
    return {
      main: this.loader.main?.name,
      extensions: this.loader.extensions.map((extension) => extension.name),
    };
  }

  get exited(): boolean {
    return this.#lua !== undefined ? this.#lua.exited : this.runtime.exited;
  }

  get exitCode(): number | undefined {
    if (this.#lua !== undefined) return this.#lua.exited ? 0 : undefined;
    return this.runtime.exitCode;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  /** 把宿主输入事件加入队列，在下一帧步骤 ③ 中按顺序派发。 */
  enqueueInput(...events: readonly InputEvent[]): void {
    this.#assertNotDisposed("enqueueInput");
    for (const event of events) {
      this.#inputQueue.push(validateInputEvent(event));
    }
  }

  /**
   * 启动会话：运行主程序初始化（受指令预算限制），成功后进入 `running`。
   *
   * 初始化阶段由 `mr_exit` 退出则进入 `stopped`；预算耗尽 / 访存异常会记录
   * `fault` 并进入 `faulted`（不向调用方抛出 Guest 异常）。
   */
  start(): void {
    this.#assertNotDisposed("start");
    if (this.#state !== "ready") {
      throw new Error(`当前状态 ${this.#state} 不能再次 start()（需处于 ready）`);
    }
    this.#fault = undefined;
    this.#frameCount = 0;
    this.#lastFrameAt = undefined;
    this.#pausedAt = undefined;
    this.#inputQueue = [];
    this.#state = "running";
    if (this.#lua !== undefined) {
      this.#startLua();
      return;
    }
    try {
      const run = this.loader.startMain({
        instructionBudget: this.#frameInstructionBudget,
      });
      if (this.runtime.exited) {
        this.#state = "stopped";
        return;
      }
      if (run.reason === "budget") {
        this.#recordBudgetFault("主程序初始化", run.pc, run.mode);
        return;
      }
      this.#lastFrameAt = this.clock.now();
      this.#state = "running";
      // 初始化阶段的绘制提交不计入第一帧的脏区
      this.runtime.framebuffer.takeCommittedRegion();
      if (this.#autoDrive) this.startDriving();
    } catch (error) {
      this.#recordError(error);
    }
  }

  /**
   * 暂停会话：记录暂停时刻并停止帧驱动；定时器到期时刻在 `resume()` 时平移。
   */
  pause(): void {
    this.#assertNotDisposed("pause");
    if (this.#state !== "running") {
      throw new Error(`当前状态 ${this.#state} 不能 pause()（需处于 running）`);
    }
    const now = this.clock.now();
    assertFinite(now, "Clock.now() 返回值");
    this.#pausedAt = now;
    this.#wasDrivingBeforePause = this.#driving;
    this.#cancelDriveHandle();
    this.#driving = false;
    this.#state = "paused";
  }

  /**
   * 恢复会话：按暂停时长平移待触发定时器与上一帧时刻，避免暂停期间定时器
   * 堆积 / 帧间隔异常；若暂停前处于驱动模式则重新启动驱动。
   */
  resume(): void {
    this.#assertNotDisposed("resume");
    if (this.#state !== "paused") {
      throw new Error(`当前状态 ${this.#state} 不能 resume()（需处于 paused）`);
    }
    const now = this.clock.now();
    assertFinite(now, "Clock.now() 返回值");
    const pausedFor = Math.max(0, now - (this.#pausedAt ?? now));
    if (pausedFor > 0) {
      this.runtime.timers.shift(pausedFor);
      this.#lua?.shiftTimers(pausedFor);
      if (this.#lastFrameAt !== undefined) {
        this.#lastFrameAt += pausedFor;
      }
    }
    this.#pausedAt = undefined;
    this.#state = "running";
    const wasDriving = this.#wasDrivingBeforePause;
    this.#wasDrivingBeforePause = false;
    if (wasDriving) {
      this.startDriving();
    }
  }

  /**
   * 推进一帧：按「定时器 → 网络轮询 → 输入事件 → 排队重入事件 → 显存提交 →
   * 音频刷新」顺序处理。需要会话处于 `running`。
   *
   * `now` 省略时读取时钟。Guest 回调的访存异常或预算耗尽可能导致本帧返回
   * `fault` 并使会话进入 `faulted`（不抛出 Guest 异常）。
   */
  step(now?: number): MrpFrameResult {
    this.#assertNotDisposed("step");
    if (this.#state !== "running") {
      throw new Error(`当前状态 ${this.#state} 不能执行帧步进（需处于 running）`);
    }
    const timestamp = now ?? this.clock.now();
    assertFinite(timestamp, "step 时间戳");
    const deltaMs =
      this.#lastFrameAt === undefined
        ? 0
        : Math.max(0, timestamp - this.#lastFrameAt);
    this.#lastFrameAt = timestamp;
    const frame = ++this.#frameCount;
    if (this.#lua !== undefined) {
      return this.#stepLua(timestamp, deltaMs, frame);
    }
    const timers: TimerDispatchResult[] = [];
    const inputs: InputDispatchResult[] = [];
    const queuedEvents: QueuedGuestCallOutcome[] = [];
    const networkEvents: NetworkEvent[] = [];
    let networkPolled = false;
    let dirtyRegion: DirtyRegion | undefined;
    let audioBytes = 0;

    // ① 到期定时器回调（Host → Guest 重入）
    if (this.#state === "running") {
      try {
        const fired = this.runtime.pollTimers(timestamp, {
          instructionBudget: this.#frameInstructionBudget,
        });
        timers.push(...fired);
        for (const entry of fired) {
          if (!this.#checkOutcome(entry.outcome)) break;
        }
      } catch (error) {
        this.#recordError(error);
      }
    }

    // ② 轮询网络状态
    if (this.#state === "running" && this.#networkPoller !== undefined) {
      networkPolled = true;
      try {
        this.#networkPoller();
      } catch (error) {
        this.#recordError(error);
      }
    }
    if (this.#state === "running") {
      const pendingNetworkEvents = this.runtime.network.takeEvents();
      for (const networkEvent of pendingNetworkEvents) {
        if (this.#state !== "running") break;
        networkEvents.push(networkEvent);
        try {
          const outcome = this.runtime.dispatchEvent(
            MRP_NETWORK_EVENT,
            networkEvent.socketId,
            networkEvent.kind,
            { instructionBudget: this.#frameInstructionBudget },
          );
          if (outcome !== null && !this.#checkOutcome(outcome)) break;
        } catch (error) {
          this.#recordError(error);
          break;
        }
      }
    }

    // ③ 采集输入并派发事件回调
    if (this.#state === "running") {
      const pending = this.#inputQueue.splice(0);
      if (this.#inputSource !== undefined) {
        try {
          for (const event of this.#inputSource.poll()) {
            pending.push(validateInputEvent(event));
          }
        } catch (error) {
          this.#recordError(error);
        }
      }
      for (const event of pending) {
        if (this.#state !== "running") break;
        const { eventCode, p1, p2 } = encodeInputEvent(event);
        try {
          const outcome = this.runtime.dispatchEvent(eventCode, p1, p2, {
            instructionBudget: this.#frameInstructionBudget,
          });
          inputs.push({ event, outcome });
          if (outcome !== null && !this.#checkOutcome(outcome)) break;
        } catch (error) {
          inputs.push({ event, outcome: null });
          this.#recordError(error);
          break;
        }
      }
    }

    // ④ 派发重入期间排队的事件（每帧有上限，防止回调链无限占用单帧）
    if (this.#state === "running") {
      try {
        while (
          this.#state === "running" &&
          queuedEvents.length < this.#maxEventsPerFrame &&
          this.bridge.queuedCallCount > 0
        ) {
          const batch = this.bridge.dispatchQueuedGuestCalls({ maxEvents: 1 });
          if (batch.length === 0) break;
          queuedEvents.push(...batch);
          if (!this.#checkOutcome(batch[0]!.outcome)) break;
        }
      } catch (error) {
        this.#recordError(error);
      }
    }

    // ⑤ 提交显存脏区
    try {
      this.runtime.framebuffer.flush();
      dirtyRegion = this.runtime.framebuffer.takeCommittedRegion();
    } catch (error) {
      if (this.#fault === undefined) this.#computeInternalFault(error);
      else this.#recordError(error);
    }

    // ⑥ 刷新音频缓冲到宿主 AudioSink
    if (this.#fault === undefined) {
      try {
        audioBytes = this.runtime.flushAudio();
      } catch (error) {
        this.#recordError(error);
      }
    }

    const fault = this.#fault;
    return {
      frame,
      now: timestamp,
      deltaMs,
      timers,
      inputs,
      queuedEvents,
      networkPolled,
      networkEvents,
      dirtyRegion,
      audioBytes,
      budgetExceeded: fault?.kind === "budget",
      ...(fault !== undefined ? { fault } : {}),
    };
  }

  /**
   * 通过 `FrameScheduler`（浏览器端为 `requestAnimationFrame`）开始逐帧驱动。
   *
   * 每帧调用 `step(timestamp)`；帧出现故障 / 状态离开 `running` 时自动停止驱动。
   */
  startDriving(onFrame?: (frame: MrpFrameResult) => void): void {
    this.#assertNotDisposed("startDriving");
    if (this.#state !== "running") {
      throw new Error(
        `当前状态 ${this.#state} 不能开始帧驱动（需处于 running）`,
      );
    }
    if (onFrame !== undefined) this.#drivingCallback = onFrame;
    this.#driving = true;
    if (this.#driveHandle === undefined) this.#scheduleNextFrame();
  }

  /** 停止帧驱动（不影响会话状态）。 */
  stopDriving(): void {
    this.#driving = false;
    this.#wasDrivingBeforePause = false;
    this.#cancelDriveHandle();
  }

  /** 停止会话：取消驱动、清空定时器与待派发输入；可从任意状态调用（幂等）。 */
  stop(): void {
    this.#assertNotDisposed("stop");
    this.#driving = false;
    this.#wasDrivingBeforePause = false;
    this.#cancelDriveHandle();
    this.#inputQueue = [];
    this.#pausedAt = undefined;
    this.runtime.timers.clear();
    this.#lua?.stop();
    this.#state = "stopped";
  }

  /** 取诊断报告（API 调用日志、堆泄漏、定时器 / Socket、寄存器快照与故障）。 */
  diagnostics(): SessionDiagnostics {
    this.#assertNotDisposed("diagnostics");
    if (this.#lua !== undefined) return this.#luaDiagnostics();
    const snapshot = captureRegisterSnapshot(this.bridge.cpu);
    return {
      state: this.#state,
      frameCount: this.#frameCount,
      exited: this.runtime.exited,
      exitCode: this.runtime.exitCode,
      recentCalls: [...this.bridge.recentCalls],
      heapLeaks: this.runtime.heap.leaks(),
      timersPending: this.runtime.timers.size,
      sockets: this.runtime.network.listSockets(),
      snapshot,
      guestCallStack: scanGuestCallStack(this.bridge.cpu, snapshot.sp),
      apiTrace: this.tracer.report(),
      fault: this.#fault,
      modules: this.modules,
    };
  }

  /** 释放会话：停止驱动、清理运行时、关闭桥接器与 CPU；幂等。 */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#driving = false;
    this.#wasDrivingBeforePause = false;
    this.#cancelDriveHandle();
    this.#state = "stopped";
    try {
      this.#lua?.dispose();
    } finally {
      try {
        this.runtime.dispose();
      } finally {
        if (!this.bridge.closed) this.bridge.close();
      }
    }
  }

  #scheduleNextFrame(): void {
    if (
      this.#disposed ||
      !this.#driving ||
      this.#state !== "running" ||
      this.#driveHandle !== undefined
    ) {
      return;
    }
    this.#driveHandle = this.#scheduler.request((timestamp) => {
      this.#driveHandle = undefined;
      if (
        this.#disposed ||
        !this.#driving ||
        this.#state !== "running"
      ) {
        return;
      }
      let frame: MrpFrameResult;
      try {
        frame = this.step(timestamp);
      } catch (error) {
        this.#recordError(error);
        this.#driving = false;
        return;
      }
      try {
        (this.#drivingCallback ?? this.#onFrame)?.(frame);
      } catch (error) {
        // 宿主每帧回调异常不应破坏模拟器驱动，但要输出到控制台而非吞掉。
        console.error("宿主每帧回调抛出异常：", error);
      }
      if (frame.fault !== undefined || this.#state !== "running") {
        this.#driving = false;
        return;
      }
      if (this.#driving) this.#scheduleNextFrame();
    });
  }

  #cancelDriveHandle(): void {
    if (this.#driveHandle !== undefined) {
      this.#scheduler.cancel(this.#driveHandle);
      this.#driveHandle = undefined;
    }
  }

  #checkOutcome(outcome: GuestInvocationResult): boolean {
    if (outcome.status === "budget-exceeded") {
      this.#recordBudgetFault("Guest 回调", outcome.pc, outcome.mode);
      return false;
    }
    if (outcome.status === "stopped") {
      if (this.runtime.exited) {
        this.#state = "stopped";
        return false;
      }
    }
    return true;
  }

  #startLua(): void {
    const lua = this.#lua;
    if (lua === undefined) return;
    try {
      lua.start();
    } catch (error) {
      if (lua.exited) {
        this.#state = "stopped";
        return;
      }
      this.#recordLuaError(error);
      return;
    }
    if (lua.exited) {
      this.#state = "stopped";
      return;
    }
    this.#lastFrameAt = this.clock.now();
    this.#state = "running";
    this.#syncLuaFramebuffer();
    this.runtime.framebuffer.takeCommittedRegion();
    if (this.#autoDrive) this.startDriving();
  }

  /** 把真实扩展的显存改动复制到会话显存镜像，供两条路径共用 Web 输出。 */
  #syncLuaFramebuffer(): DirtyRegion | undefined {
    const lua = this.#lua;
    if (lua === undefined) return undefined;
    const update = lua.takeFramebufferUpdate();
    if (update === undefined) return undefined;
    const framebuffer = this.runtime.framebuffer;
    framebuffer.blitRgb565(
      update.x,
      update.y,
      update.width,
      update.height,
      update.pixels,
    );
    framebuffer.flush();
    return framebuffer.takeCommittedRegion();
  }

  #stepLua(timestamp: number, deltaMs: number, frame: number): MrpFrameResult {
    const lua = this.#lua;
    if (lua === undefined) {
      return this.#luaFrame(frame, timestamp, deltaMs, {
        firmwareTimer: false,
        extensionTimer: false,
      });
    }
    const pending = this.#inputQueue.splice(0);
    const inputs: InputDispatchResult[] = [];
    let firmwareTimer = false;
    let extensionTimer = false;
    let fault: SessionFault | undefined;
    try {
      const result = lua.poll(timestamp);
      firmwareTimer = result.firmwareTimer;
      extensionTimer = result.extensionTimer;
    } catch (error) {
      if (lua.exited) {
        this.#state = "stopped";
        inputs.push(...pending.map((event) => ({ event, outcome: null })));
        const dirtyRegion = this.#syncLuaFramebuffer();
        return this.#luaFrame(frame, timestamp, deltaMs, {
          firmwareTimer,
          extensionTimer,
          inputs,
          dirtyRegion,
        });
      }
      this.#recordLuaError(error);
      inputs.push(...pending.map((event) => ({ event, outcome: null })));
      const dirtyRegion = this.#syncLuaFramebuffer();
      return this.#luaFrame(frame, timestamp, deltaMs, {
        firmwareTimer,
        extensionTimer,
        inputs,
        dirtyRegion,
        fault: this.#fault,
      });
    }
    for (let index = 0; index < pending.length; index += 1) {
      const event = pending[index]!;
      if (this.#state !== "running") {
        inputs.push({ event, outcome: null });
        continue;
      }
      try {
        const call = lua.dispatchInput(event);
        inputs.push({
          event,
          outcome:
            call === null
              ? null
              : { status: "completed", result: call.returnValue >>> 0 },
        });
      } catch (error) {
        inputs.push({ event, outcome: null });
        if (lua.exited) {
          this.#state = "stopped";
        } else {
          this.#recordLuaError(error);
          fault = this.#fault;
        }
        for (let rest = index + 1; rest < pending.length; rest += 1) {
          inputs.push({ event: pending[rest]!, outcome: null });
        }
        break;
      }
      if (lua.exited) this.#state = "stopped";
    }
    if (lua.exited) this.#state = "stopped";
    const dirtyRegion = this.#syncLuaFramebuffer();
    return this.#luaFrame(frame, timestamp, deltaMs, {
      firmwareTimer,
      extensionTimer,
      inputs,
      dirtyRegion,
      ...(fault !== undefined ? { fault } : {}),
    });
  }

  #luaFrame(
    frame: number,
    timestamp: number,
    deltaMs: number,
    options: {
      readonly firmwareTimer: boolean;
      readonly extensionTimer: boolean;
      readonly inputs?: readonly InputDispatchResult[];
      readonly fault?: SessionFault;
      readonly dirtyRegion?: DirtyRegion;
    },
  ): MrpFrameResult {
    return {
      frame,
      now: timestamp,
      deltaMs,
      timers: [],
      inputs: options.inputs ?? [],
      queuedEvents: [],
      networkPolled: false,
      networkEvents: [],
      dirtyRegion: options.dirtyRegion,
      audioBytes: 0,
      budgetExceeded: options.fault?.kind === "budget",
      ...(options.fault !== undefined ? { fault: options.fault } : {}),
      extensionTimerFired: options.extensionTimer,
      firmwareTimerFired: options.firmwareTimer,
    };
  }

  #recordLuaError(error: unknown): void {
    let snapshot: RegisterSnapshot;
    const source = realExtFaultSnapshot(error);
    if (source !== undefined) {
      snapshot = source;
    } else {
      try {
        snapshot = captureRegisterSnapshot(this.#lua!.realExt.cpu);
      } catch {
        snapshot = emptyRegisterSnapshot();
      }
    }
    if (error instanceof LuaBudgetError || error instanceof RealExtBudgetError) {
      const pc =
        error instanceof RealExtBudgetError ? error.pc >>> 0 : snapshot.pc;
      const mode = snapshot.mode;
      this.#fault = {
        kind: "budget",
        message:
          error instanceof RealExtBudgetError
            ? error.message
            : `${error.message}（预算 ${this.#frameInstructionBudget} 条指令）`,
        codeName: "MRP_ERR_BUDGET",
        pc,
        mode,
        snapshot: { ...snapshot, pc, mode },
      };
    } else {
      this.#fault = {
        kind: "guest-fault",
        message: error instanceof Error ? error.message : String(error),
        codeName: error instanceof Error ? error.name : "LUA_ERROR",
        pc: snapshot.pc,
        mode: snapshot.mode,
        snapshot,
      };
    }
    this.#state = "faulted";
  }

  #luaDiagnostics(): SessionDiagnostics {
    const lua = this.#lua!;
    let snapshot: RegisterSnapshot;
    try {
      snapshot = captureRegisterSnapshot(lua.realExt.cpu);
    } catch {
      snapshot = emptyRegisterSnapshot();
    }
    const info = lua.diagnostics();
    return {
      state: this.#state,
      frameCount: this.#frameCount,
      exited: this.exited,
      exitCode: this.exitCode,
      recentCalls: lua.recentCalls,
      heapLeaks: [],
      timersPending:
        (lua.extensionTimerRunning ? 1 : 0) + (lua.firmwareTimerRunning ? 1 : 0),
      sockets: [],
      snapshot,
      guestCallStack: [],
      apiTrace: this.tracer.report(),
      fault: this.#fault,
      modules: this.modules,
      lua: info,
    };
  }

  #recordBudgetFault(
    phase: string,
    pc: number,
    mode: ArmMode | undefined,
  ): void {
    const current = captureRegisterSnapshot(this.bridge.cpu);
    const snapshot: RegisterSnapshot =
      mode === undefined
        ? { ...current, pc: pc >>> 0 }
        : {
            ...current,
            pc: pc >>> 0,
            mode,
            thumb: mode === "thumb",
          };
    this.#fault = {
      kind: "budget",
      message: `${phase}超出指令预算（预算 ${this.#frameInstructionBudget} 条指令），已在 PC=${toHex(snapshot.pc)} 处中断`,
      codeName: "MRP_ERR_BUDGET",
      pc: snapshot.pc,
      ...(mode !== undefined ? { mode } : {}),
      snapshot,
    };
    this.#state = "faulted";
  }

  #recordError(error: unknown): void {
    if (error instanceof GuestFaultError) {
      const snapshot = error.snapshot;
      this.#fault = {
        kind: "guest-fault",
        message: error.message,
        codeName: error.codeName,
        pc: snapshot.pc,
        mode: snapshot.mode,
        snapshot,
      };
      this.#state = "faulted";
      return;
    }
    if (error instanceof UnknownApiError) {
      const snapshot = error.snapshot;
      this.#fault = {
        kind: "guest-fault",
        message: error.message,
        codeName: "UNKNOWN_API",
        pc: snapshot.pc,
        mode: snapshot.mode,
        snapshot,
      };
      this.#state = "faulted";
      return;
    }
    this.#computeInternalFault(error);
  }

  #computeInternalFault(error: unknown): void {
    let snapshot: RegisterSnapshot;
    try {
      snapshot = captureRegisterSnapshot(this.bridge.cpu);
    } catch {
      snapshot = emptyRegisterSnapshot();
    }
    this.#fault = {
      kind: "internal",
      message: error instanceof Error ? error.message : String(error),
      codeName: "MRP_ERR_INTERNAL",
      pc: snapshot.pc,
      mode: snapshot.mode,
      snapshot,
    };
    this.#state = "faulted";
  }

  #assertNotDisposed(operation: string): void {
    if (this.#disposed) {
      throw new Error(`MrpSession 已释放，无法执行 ${operation}`);
    }
  }
}
