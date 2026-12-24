/**
 * MRP 模拟器 —— 会话门面与主循环（`MrpSession`）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `MrpSession` 负责会话生命周期（ready → running ⇄ paused → stopped / faulted）、
 * 帧调度、输入队列与宿主适配；具体执行、显存提交与事件派发委托给活动的
 * `SessionBackend`（ADR-0023）：
 *   - 合成 ARM 路径：`ArmSessionBackend`（AbiBridge + MrpRuntime）；
 *   - Lua / 真实 `.ext` 路径：`LuaSessionBackend`（Lua VM + RealExtRuntime）。
 * 两条路径共享 `session.framebuffer` / `session.vfs` / `session.modules` /
 * `session.diagnostics()`，Lua 路径不再创建空闲合成 runtime。
 */

import {
  VirtualFileSystem,
  parseMrp,
  type AbiBridge,
  type ApiCallRecord,
  type MrpModuleLoader,
  type MrpPackage,
  type QueuedGuestCallOutcome,
  type RegisterSnapshot,
} from "@gausszhou/mrp-core";
import type {
  AudioSink,
  Clock,
  FrameScheduler,
  InputEvent,
  InputSource,
} from "@gausszhou/mrp-pal";
import type {
  BitmapFont,
  DirtyRegion,
  GlyphResolver,
  HeapBlockInfo,
  MrpRuntime,
  NetworkDriver,
  NetworkEvent,
  SocketSnapshot,
  TimerDispatchResult,
  VgaFrameBuffer,
} from "@gausszhou/mrp-runtime";
import { ApiTracer, type ApiTraceReport } from "./apiTracer.ts";
import { ArmSessionBackend } from "./armSessionBackend.ts";
import {
  createInternalFault,
  type BackendFrameOutcome,
  type BackendInputBatch,
  type BackendStartOutcome,
  type InputDispatchResult,
  type LuaSessionDiagnostics,
  type MrpSessionModules,
  type SessionBackend,
  type SessionFault,
} from "./backend.ts";
import { LuaSessionBackend } from "./lua/sessionBackend.ts";
import type { RealExtAudioPort, RealExtGlyphProvider } from "./realExt.ts";

export * from "./backend.ts";
export * from "./armProtocol.ts";

/** 会话状态机。 */
export type SessionState = "ready" | "running" | "paused" | "stopped" | "faulted";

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
  /** 真实扩展音频 / 震动端口（Lua/真实 .ext 路径）。 */
  readonly extAudio?: RealExtAudioPort;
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
  readonly package: MrpPackage;
  readonly clock: Clock;
  /** 常驻 API 黑盒追踪器（按调用聚合，有界内存）。 */
  readonly tracer: ApiTracer;

  readonly #backend: SessionBackend;
  readonly #arm: ArmSessionBackend | undefined;
  readonly #scheduler: FrameScheduler;
  readonly #inputSource: InputSource | undefined;
  readonly #frameInstructionBudget: number;
  readonly #maxEventsPerFrame: number;
  readonly #onFrame: ((frame: MrpFrameResult) => void) | undefined;
  readonly #autoDrive: boolean;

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
    backend: SessionBackend,
    arm: ArmSessionBackend | undefined,
    clock: Clock,
    tracer: ApiTracer,
    frameInstructionBudget: number,
    maxEventsPerFrame: number,
  ) {
    this.package = packageValue;
    this.clock = clock;
    this.tracer = tracer;
    this.#backend = backend;
    this.#arm = arm;
    this.#scheduler = options.scheduler ?? createTimeoutScheduler();
    this.#inputSource = options.inputSource;
    this.#frameInstructionBudget = frameInstructionBudget;
    this.#maxEventsPerFrame = maxEventsPerFrame;
    this.#onFrame = options.onFrame;
    this.#autoDrive = options.autoDrive === true;
  }

  /**
   * 创建会话：解析包（如有需要）、按包选择执行后端并加载主程序与扩展；
   * 返回处于 `ready` 状态的会话（尚未执行主程序）。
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
    const vfs = options.vfs ?? new VirtualFileSystem();
    const frameInstructionBudget =
      options.frameInstructionBudget ?? DEFAULT_FRAME_INSTRUCTION_BUDGET;
    const startupInstructionBudget =
      options.startupInstructionBudget ?? DEFAULT_STARTUP_INSTRUCTION_BUDGET;
    const maxEventsPerFrame =
      options.maxEventsPerFrame ?? DEFAULT_MAX_EVENTS_PER_FRAME;
    const diagnosticsLimit =
      options.diagnosticsLimit ?? DEFAULT_DIAGNOSTICS_LIMIT;
    let backend: SessionBackend | undefined;
    let arm: ArmSessionBackend | undefined;
    try {
      if (isLuaStartPackage(packageValue)) {
        backend = await LuaSessionBackend.create({
          package: packageValue,
          ...(options.packageBytes !== undefined
            ? { packageBytes: options.packageBytes }
            : {}),
          clock: () => clock.now(),
          instructionBudget: frameInstructionBudget,
          startupInstructionBudget,
          width: options.width ?? (packageValue.header.screenWidth || 240),
          height: options.height ?? (packageValue.header.screenHeight || 320),
          diagnosticsLimit,
          onApiRecord: (record) => tracer.record(record),
          vfs,
          ...(options.extGlyphProvider !== undefined
            ? { glyphProvider: options.extGlyphProvider }
            : {}),
          ...(options.extAudio !== undefined
            ? { audio: options.extAudio }
            : {}),
        });
      } else {
        arm = await ArmSessionBackend.create({
          package: packageValue,
          clock,
          instructionBudget: frameInstructionBudget,
          diagnosticsLimit,
          vfs,
          onApiRecord: (record) => tracer.record(record),
          ...(options.audio !== undefined ? { audio: options.audio } : {}),
          ...(options.audioRingCapacityBytes !== undefined
            ? { audioRingCapacityBytes: options.audioRingCapacityBytes }
            : {}),
          ...(options.font !== undefined ? { font: options.font } : {}),
          ...(options.width !== undefined ? { width: options.width } : {}),
          ...(options.height !== undefined ? { height: options.height } : {}),
          ...(options.networkDriver !== undefined
            ? { networkDriver: options.networkDriver }
            : {}),
          ...(options.networkPoller !== undefined
            ? { networkPoller: options.networkPoller }
            : {}),
        });
        backend = arm;
      }
      return new MrpSession(
        options,
        packageValue,
        backend,
        arm,
        clock,
        tracer,
        frameInstructionBudget,
        maxEventsPerFrame,
      );
    } catch (error) {
      if (backend !== undefined) {
        try {
          backend.dispose();
        } catch {
          // 保留原始创建错误
        }
      }
      throw error;
    }
  }

  /** 当前活动后端的呈现帧缓冲（合成路径与 Lua 路径统一由此上屏）。 */
  get framebuffer(): VgaFrameBuffer {
    return this.#backend.framebuffer;
  }

  /** 本会话共享的虚拟文件系统；两条执行路径使用同一个实例。 */
  get vfs(): VirtualFileSystem {
    return this.#backend.vfs;
  }

  /** 合成 ARM 后端的桥接器；Lua / 真实 ABI 路径不提供。 */
  get bridge(): AbiBridge {
    return this.#requireArm("AbiBridge").bridge;
  }

  /** 合成 ARM 后端的运行时；Lua / 真实 ABI 路径不提供。 */
  get runtime(): MrpRuntime {
    return this.#requireArm("MrpRuntime").runtime;
  }

  /** 合成 ARM 后端的模块加载器；Lua / 真实 ABI 路径不提供。 */
  get loader(): MrpModuleLoader {
    return this.#requireArm("MrpModuleLoader").loader;
  }

  #requireArm(component: string): ArmSessionBackend {
    if (this.#arm === undefined) {
      throw new Error(
        `当前会话使用 Lua / 真实 ABI 后端，不提供合成 ${component}`,
      );
    }
    return this.#arm;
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
    return this.#backend.modules;
  }

  get exited(): boolean {
    return this.#backend.exited;
  }

  get exitCode(): number | undefined {
    return this.#backend.exitCode;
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
   * 初始化阶段由 `mr_exit` / `Exit` 退出则进入 `stopped`；预算耗尽 / 访存异常
   * 会记录 `fault` 并进入 `faulted`（不向调用方抛出 Guest 异常）。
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
    let outcome: BackendStartOutcome;
    try {
      outcome = this.#backend.start();
    } catch (error) {
      outcome = {
        stopped: false,
        fault: createInternalFault(error, this.#backend.captureSnapshot()),
      };
    }
    if (outcome.fault !== undefined) {
      this.#fault = outcome.fault;
      this.#state = "faulted";
      return;
    }
    if (outcome.stopped || this.#backend.exited) {
      this.#state = "stopped";
      return;
    }
    this.#lastFrameAt = this.clock.now();
    this.#state = "running";
    if (this.#autoDrive) this.startDriving();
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
      this.#backend.shiftTimers(pausedFor);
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

  /** 采集本帧输入：先取 `enqueueInput` 队列，再轮询宿主 `InputSource`。 */
  #takeInputs(): BackendInputBatch {
    const events = this.#inputQueue.splice(0);
    if (this.#inputSource !== undefined) {
      try {
        for (const event of this.#inputSource.poll()) {
          events.push(validateInputEvent(event));
        }
      } catch (error) {
        return { events, error };
      }
    }
    return { events };
  }

  /**
   * 推进一帧：由活动后端按「定时器 → 网络 / 输入事件 → 重入排队 → 显存提交 →
   * 音频刷新」处理，宿主不再按主程序类型分叉。需要会话处于 `running`。
   *
   * Guest 回调的访存异常或预算耗尽可能导致本帧返回 `fault` 并使会话进入
   * `faulted`（不抛出 Guest 异常）。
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
    const request = {
      timestamp,
      deltaMs,
      frame,
      instructionBudget: this.#frameInstructionBudget,
      maxEventsPerFrame: this.#maxEventsPerFrame,
      takeInputs: () => this.#takeInputs(),
    };
    let outcome: BackendFrameOutcome;
    try {
      outcome = this.#backend.step(request);
    } catch (error) {
      outcome = {
        timers: [],
        inputs: [],
        queuedEvents: [],
        networkPolled: false,
        networkEvents: [],
        dirtyRegion: undefined,
        audioBytes: 0,
        fault: createInternalFault(error, this.#backend.captureSnapshot()),
        exited: this.#backend.exited,
      };
    }
    if (outcome.fault !== undefined) {
      this.#fault = outcome.fault;
      this.#state = "faulted";
    } else if (outcome.exited) {
      this.#state = "stopped";
    }
    return {
      frame,
      now: timestamp,
      deltaMs,
      timers: outcome.timers,
      inputs: outcome.inputs,
      queuedEvents: outcome.queuedEvents,
      networkPolled: outcome.networkPolled,
      networkEvents: outcome.networkEvents,
      dirtyRegion: outcome.dirtyRegion,
      audioBytes: outcome.audioBytes,
      budgetExceeded: outcome.fault?.kind === "budget",
      ...(outcome.fault !== undefined ? { fault: outcome.fault } : {}),
      ...(outcome.extensionTimerFired !== undefined
        ? { extensionTimerFired: outcome.extensionTimerFired }
        : {}),
      ...(outcome.firmwareTimerFired !== undefined
        ? { firmwareTimerFired: outcome.firmwareTimerFired }
        : {}),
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
    this.#backend.stop();
    this.#state = "stopped";
  }

  /** 取诊断报告（API 调用日志、堆泄漏、定时器 / Socket、寄存器快照与故障）。 */
  diagnostics(): SessionDiagnostics {
    this.#assertNotDisposed("diagnostics");
    const data = this.#backend.diagnostics();
    return {
      state: this.#state,
      frameCount: this.#frameCount,
      exited: this.#backend.exited,
      exitCode: this.#backend.exitCode,
      recentCalls: data.recentCalls,
      heapLeaks: data.heapLeaks,
      timersPending: data.timersPending,
      sockets: data.sockets,
      snapshot: data.snapshot,
      guestCallStack: data.guestCallStack,
      apiTrace: this.tracer.report(),
      fault: this.#fault,
      modules: this.modules,
      ...(data.lua !== undefined ? { lua: data.lua } : {}),
    };
  }

  /** 释放会话：停止驱动并释放活动后端（含 CPU / 桥接器）；幂等。 */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#driving = false;
    this.#wasDrivingBeforePause = false;
    this.#cancelDriveHandle();
    this.#state = "stopped";
    this.#backend.dispose();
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
        this.#fault = createInternalFault(error, this.#backend.captureSnapshot());
        this.#state = "faulted";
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

  #assertNotDisposed(operation: string): void {
    if (this.#disposed) {
      throw new Error(`MrpSession 已释放，无法执行 ${operation}`);
    }
  }
}
