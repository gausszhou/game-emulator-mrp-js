/**
 * MRP 模拟器 —— 合成 ARM 路径的会话后端。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `ArmSessionBackend` 包装 `AbiBridge` / `MrpRuntime` / `MrpModuleLoader`，
 * 实现 ADR-0006 的六步帧顺序与合成 HLE 事件约定；显存、事件与故障现场都归属
 * 本后端，`MrpSession` 不再直接操作合成的 CPU 或运行时。
 */

import {
  AbiBridge,
  CODE_END,
  CODE_START,
  GuestFaultError,
  STACK_TOP,
  UnknownApiError,
  MrpModuleLoader,
  type ApiCallRecord,
  type ArmMode,
  type GuestInvocationResult,
  type MrpPackage,
  type QueuedGuestCallOutcome,
  type RegisterSnapshot,
  type UnicornCpu,
  type VirtualFileSystem,
} from "@gausszhou/mrp-core";
import type { AudioSink, Clock } from "@gausszhou/mrp-pal";
import {
  MrpRuntime,
  type BitmapFont,
  type DirtyRegion,
  type GlyphResolver,
  type NetworkDriver,
  type NetworkEvent,
  type TimerDispatchResult,
} from "@gausszhou/mrp-runtime";
import {
  captureSnapshotSafe,
  createBudgetFault,
  createGuestFault,
  createInternalFault,
  type BackendDiagnosticsData,
  type BackendFrameOutcome,
  type BackendFrameRequest,
  type BackendStartOutcome,
  type InputDispatchResult,
  type MrpSessionModules,
  type SessionBackend,
  type SessionFault,
} from "./backend.ts";
import { encodeInputEvent, MRP_NETWORK_EVENT } from "./armProtocol.ts";

export interface ArmSessionBackendOptions {
  readonly package: MrpPackage;
  readonly clock: Clock;
  readonly audio?: AudioSink;
  readonly audioRingCapacityBytes?: number;
  readonly font?: BitmapFont | GlyphResolver;
  readonly width?: number;
  readonly height?: number;
  readonly vfs: VirtualFileSystem;
  readonly networkDriver?: NetworkDriver;
  readonly networkPoller?: () => void;
  readonly instructionBudget: number;
  readonly diagnosticsLimit: number;
  readonly onApiRecord?: (record: ApiCallRecord) => void;
}

const STACK_SCAN_WORDS = 64;
const MAX_CALL_STACK_ENTRIES = 8;

function toHex(value: number): string {
  return `0x${(value >>> 0).toString(16).padStart(8, "0")}`;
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

export class ArmSessionBackend implements SessionBackend {
  readonly bridge: AbiBridge;
  readonly runtime: MrpRuntime;
  readonly loader: MrpModuleLoader;

  readonly #networkPoller: (() => void) | undefined;
  readonly #instructionBudget: number;
  #disposed = false;

  private constructor(
    bridge: AbiBridge,
    runtime: MrpRuntime,
    loader: MrpModuleLoader,
    options: ArmSessionBackendOptions,
  ) {
    this.bridge = bridge;
    this.runtime = runtime;
    this.loader = loader;
    this.#networkPoller = options.networkPoller;
    this.#instructionBudget = options.instructionBudget;
  }

  static async create(
    options: ArmSessionBackendOptions,
  ): Promise<ArmSessionBackend> {
    const bridge = await AbiBridge.create({
      callLogLimit: options.diagnosticsLimit,
      ...(options.onApiRecord !== undefined
        ? { onApiCall: options.onApiRecord }
        : {}),
    });
    let runtime: MrpRuntime | undefined;
    try {
      runtime = new MrpRuntime({
        bridge,
        clock: options.clock,
        ...(options.audio !== undefined ? { audio: options.audio } : {}),
        ...(options.audioRingCapacityBytes !== undefined
          ? { audioRingCapacityBytes: options.audioRingCapacityBytes }
          : {}),
        ...(options.font !== undefined ? { font: options.font } : {}),
        ...(options.width !== undefined ? { width: options.width } : {}),
        ...(options.height !== undefined ? { height: options.height } : {}),
        vfs: options.vfs,
        ...(options.networkDriver !== undefined
          ? { networkDriver: options.networkDriver }
          : {}),
      });
      const loader = new MrpModuleLoader(bridge, options.package);
      const main = await loader.loadMain();
      for (const entry of options.package.entries) {
        if (/\.ext$/i.test(entry.name) && entry.name !== main.name) {
          await loader.loadExtension(entry.name);
        }
      }
      return new ArmSessionBackend(bridge, runtime, loader, options);
    } catch (error) {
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

  get framebuffer() {
    return this.runtime.framebuffer;
  }

  get vfs(): VirtualFileSystem {
    return this.runtime.vfs;
  }

  get modules(): MrpSessionModules {
    return {
      main: this.loader.main?.name,
      extensions: this.loader.extensions.map((extension) => extension.name),
    };
  }

  get exited(): boolean {
    return this.runtime.exited;
  }

  get exitCode(): number | undefined {
    return this.runtime.exitCode;
  }

  captureSnapshot(): RegisterSnapshot {
    return captureSnapshotSafe(this.bridge.cpu);
  }

  /** 合成路径故障：Guest 异常 / 未知 API 保留快照，其余归为内部错误。 */
  faultFromError(error: unknown, _instructionBudget: number): SessionFault {
    if (error instanceof GuestFaultError) {
      return createGuestFault(error.message, error.codeName, error.snapshot);
    }
    if (error instanceof UnknownApiError) {
      return createGuestFault(error.message, "UNKNOWN_API", error.snapshot);
    }
    return createInternalFault(error, this.captureSnapshot());
  }

  #budgetFault(
    phase: string,
    pc: number,
    mode: ArmMode | undefined,
    budget: number,
  ): SessionFault {
    const message = `${phase}超出指令预算（预算 ${budget} 条指令），已在 PC=${toHex(pc)} 处中断`;
    return createBudgetFault(message, captureSnapshotSafe(this.bridge.cpu), pc, mode);
  }

  #checkOutcome(
    outcome: GuestInvocationResult,
    budget: number,
  ): { readonly stop: boolean; readonly fault?: SessionFault } {
    if (outcome.status === "budget-exceeded") {
      return {
        stop: true,
        fault: this.#budgetFault(
          "Guest 回调",
          outcome.pc,
          outcome.mode,
          budget,
        ),
      };
    }
    if (outcome.status === "stopped" && this.runtime.exited) {
      return { stop: true };
    }
    return { stop: false };
  }

  start(): BackendStartOutcome {
    try {
      const run = this.loader.startMain({
        instructionBudget: this.#instructionBudget,
      });
      if (this.runtime.exited) return { stopped: true, fault: undefined };
      if (run.reason === "budget") {
        return {
          stopped: false,
          fault: this.#budgetFault(
            "主程序初始化",
            run.pc,
            run.mode,
            this.#instructionBudget,
          ),
        };
      }
      // 初始化阶段的绘制提交不计入第一帧的脏区。
      this.runtime.framebuffer.takeCommittedRegion();
      return { stopped: false, fault: undefined };
    } catch (error) {
      return {
        stopped: false,
        fault: this.faultFromError(error, this.#instructionBudget),
      };
    }
  }

  step(request: BackendFrameRequest): BackendFrameOutcome {
    const timers: TimerDispatchResult[] = [];
    const inputs: InputDispatchResult[] = [];
    const queuedEvents: QueuedGuestCallOutcome[] = [];
    const networkEvents: NetworkEvent[] = [];
    let networkPolled = false;
    let dirtyRegion: DirtyRegion | undefined;
    let audioBytes = 0;
    let fault: SessionFault | undefined;
    let active = !this.runtime.exited;
    const fail = (error: unknown): void => {
      if (fault === undefined) {
        fault = this.faultFromError(error, request.instructionBudget);
      }
      active = false;
    };
    const handleOutcome = (outcome: GuestInvocationResult | null): boolean => {
      if (outcome === null) return true;
      const check = this.#checkOutcome(outcome, request.instructionBudget);
      if (!check.stop) return true;
      if (check.fault !== undefined) fault = check.fault;
      active = false;
      return false;
    };

    // ① 到期定时器回调（Host → Guest 重入）
    if (active) {
      try {
        const fired = this.runtime.pollTimers(request.timestamp, {
          instructionBudget: request.instructionBudget,
        });
        timers.push(...fired);
        for (const entry of fired) {
          if (!handleOutcome(entry.outcome)) break;
        }
      } catch (error) {
        fail(error);
      }
    }

    // ② 轮询网络状态并派发网络事件
    if (active && this.#networkPoller !== undefined) {
      networkPolled = true;
      try {
        this.#networkPoller();
      } catch (error) {
        fail(error);
      }
    }
    if (active) {
      try {
        const pendingNetworkEvents = this.runtime.network.takeEvents();
        for (const networkEvent of pendingNetworkEvents) {
          if (!active) break;
          networkEvents.push(networkEvent);
          const outcome = this.runtime.dispatchEvent(
            MRP_NETWORK_EVENT,
            networkEvent.socketId,
            networkEvent.kind,
            { instructionBudget: request.instructionBudget },
          );
          if (!handleOutcome(outcome)) break;
        }
      } catch (error) {
        fail(error);
      }
    }

    // ③ 采集输入并派发事件回调
    if (active) {
      const batch = request.takeInputs();
      if (batch.error !== undefined) {
        fault = createInternalFault(batch.error, this.captureSnapshot());
        active = false;
      } else {
        for (const event of batch.events) {
          if (!active) break;
          const { eventCode, p1, p2 } = encodeInputEvent(event);
          try {
            const outcome = this.runtime.dispatchEvent(eventCode, p1, p2, {
              instructionBudget: request.instructionBudget,
            });
            inputs.push({ event, outcome });
            if (!handleOutcome(outcome)) break;
          } catch (error) {
            inputs.push({ event, outcome: null });
            fail(error);
            break;
          }
        }
      }
    }

    // ④ 派发重入期间排队的事件（每帧有上限，防止回调链无限占用单帧）
    if (active) {
      try {
        while (
          active &&
          queuedEvents.length < request.maxEventsPerFrame &&
          this.bridge.queuedCallCount > 0
        ) {
          const batch = this.bridge.dispatchQueuedGuestCalls({ maxEvents: 1 });
          if (batch.length === 0) break;
          queuedEvents.push(...batch);
          if (!handleOutcome(batch[0]!.outcome)) break;
        }
      } catch (error) {
        fail(error);
      }
    }

    // ⑤ 提交显存脏区
    try {
      this.runtime.framebuffer.flush();
      dirtyRegion = this.runtime.framebuffer.takeCommittedRegion();
    } catch (error) {
      if (fault === undefined) {
        fault = this.faultFromError(error, request.instructionBudget);
      }
    }

    // ⑥ 刷新音频缓冲到宿主 AudioSink
    if (fault === undefined) {
      try {
        audioBytes = this.runtime.flushAudio();
      } catch (error) {
        fault = this.faultFromError(error, request.instructionBudget);
      }
    }

    return {
      timers,
      inputs,
      queuedEvents,
      networkPolled,
      networkEvents,
      dirtyRegion,
      audioBytes,
      fault,
      exited: this.runtime.exited,
    };
  }

  shiftTimers(deltaMs: number): void {
    this.runtime.timers.shift(deltaMs);
  }

  stop(): void {
    this.runtime.timers.clear();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    try {
      this.runtime.dispose();
    } finally {
      if (!this.bridge.closed) this.bridge.close();
    }
  }

  diagnostics(): BackendDiagnosticsData {
    const snapshot = this.captureSnapshot();
    return {
      recentCalls: [...this.bridge.recentCalls],
      heapLeaks: this.runtime.heap.leaks(),
      timersPending: this.runtime.timers.size,
      sockets: this.runtime.network.listSockets(),
      snapshot,
      guestCallStack: scanGuestCallStack(this.bridge.cpu, snapshot.sp),
    };
  }
}

