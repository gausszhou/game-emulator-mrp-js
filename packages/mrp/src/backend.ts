/**
 * MRP 模拟器 —— 会话执行后端公共契约。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `MrpSession` 只负责状态机、帧调度、输入队列与宿主适配；具体的 Guest 执行、
 * 显存提交与事件派发由 `SessionBackend` 实现。合成 ARM 路径使用
 * `ArmSessionBackend`（AbiBridge + MrpRuntime），Lua / 真实 `.ext` 路径使用
 * `LuaSessionBackend`（Lua VM + RealExtRuntime）。两条路径共享帧结果、故障与
 * 诊断结构，会话不再依赖空闲的合成运行时。
 */

import {
  captureRegisterSnapshot,
  type ApiCallRecord,
  type ArmMode,
  type GuestInvocationResult,
  type QueuedGuestCallOutcome,
  type RegisterSnapshot,
  type UnicornCpu,
  type VirtualFileSystem,
} from "@gausszhou/mrp-core";
import type { InputEvent } from "@gausszhou/mrp-pal";
import type {
  DirtyRegion,
  HeapBlockInfo,
  NetworkEvent,
  SocketSnapshot,
  TimerDispatchResult,
  VgaFrameBuffer,
} from "@gausszhou/mrp-runtime";

/** 会话状态机中的故障类别。 */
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

export interface InputDispatchResult {
  readonly event: InputEvent;
  /** Guest 事件回调结果；未注册回调时为 `null`。 */
  readonly outcome: GuestInvocationResult | null;
}

/** 会话当前主程序与扩展模块信息；两条路径共用。 */
export interface MrpSessionModules {
  readonly main: string | undefined;
  readonly extensions: readonly string[];
}

/** Lua / 真实 ABI 路径的诊断信息（`SessionDiagnostics.lua`）。 */
export interface LuaSessionDiagnostics {
  readonly vmInstructions: number;
  readonly extensionImageLoads: number;
  readonly extensionGuestCalls: number;
  readonly extensionTimerRunning: boolean;
  readonly firmwareTimerRunning: boolean;
  readonly printedOutput: readonly string[];
  /** 真实扩展登记的 guest 字符串 / 文件指针占用字节数（诊断用）。 */
  readonly registeredPointerBytes?: number;
  readonly main: string;
  readonly extensions: readonly string[];
}

/** 本帧输入采集结果；`error` 表示宿主输入源采集失败。 */
export interface BackendInputBatch {
  readonly events: readonly InputEvent[];
  readonly error?: unknown;
}

export interface BackendFrameRequest {
  readonly timestamp: number;
  readonly deltaMs: number;
  readonly frame: number;
  /** 本帧回调与 Guest 入口使用的指令预算。 */
  readonly instructionBudget: number;
  readonly maxEventsPerFrame: number;
  /**
   * 在当前后端的输入阶段采集本帧事件：先取宿主队列，再轮询 `InputSource`。
   * 后端决定何时调用（合成路径在定时器 / 网络之后；Lua 路径在定时器轮询前
   * 采集队列并在轮询后派发）。
   */
  readonly takeInputs: () => BackendInputBatch;
}

export interface BackendStartOutcome {
  /** Guest 在启动阶段退出（`mr_exit` / `Exit`），会话应进入 `stopped`。 */
  readonly stopped: boolean;
  readonly fault: SessionFault | undefined;
}

export interface BackendFrameOutcome {
  readonly timers: readonly TimerDispatchResult[];
  readonly inputs: readonly InputDispatchResult[];
  readonly queuedEvents: readonly QueuedGuestCallOutcome[];
  readonly networkPolled: boolean;
  readonly networkEvents: readonly NetworkEvent[];
  readonly dirtyRegion: DirtyRegion | undefined;
  readonly audioBytes: number;
  readonly extensionTimerFired?: boolean;
  readonly firmwareTimerFired?: boolean;
  readonly fault: SessionFault | undefined;
  /** 本帧结束后会话是否已退出。 */
  readonly exited: boolean;
}

export interface BackendDiagnosticsData {
  readonly recentCalls: readonly ApiCallRecord[];
  readonly heapLeaks: readonly HeapBlockInfo[];
  readonly timersPending: number;
  readonly sockets: readonly SocketSnapshot[];
  readonly snapshot: RegisterSnapshot;
  readonly guestCallStack: readonly number[];
  readonly lua?: LuaSessionDiagnostics;
}

/** 可替换的会话执行后端；显存、事件与诊断均归属于活动后端。 */
export interface SessionBackend {
  /** 当前后端的呈现帧缓冲（合成路径绑定桥接 CPU，Lua 路径绑定真实扩展 CPU）。 */
  readonly framebuffer: VgaFrameBuffer;
  readonly vfs: VirtualFileSystem;
  readonly modules: MrpSessionModules;
  readonly exited: boolean;
  readonly exitCode: number | undefined;
  /** 运行主程序初始化；永不向宿主抛出 Guest 异常。 */
  start(): BackendStartOutcome;
  /** 推进一帧；永不向宿主抛出 Guest 异常。 */
  step(request: BackendFrameRequest): BackendFrameOutcome;
  /** 暂停 / 恢复时平移未到期的定时器。 */
  shiftTimers(deltaMs: number): void;
  /** 停止定时器（会话 `stop()`）。 */
  stop(): void;
  /** 释放资源；幂等。 */
  dispose(): void;
  /** 取当前 CPU 的寄存器快照（失败时返回全零快照）。 */
  captureSnapshot(): RegisterSnapshot;
  /** 将异常转换为会话故障报告。 */
  faultFromError(error: unknown, instructionBudget: number): SessionFault;
  /** 读取后端诊断数据。 */
  diagnostics(): BackendDiagnosticsData;
}

/** 空寄存器快照，用于 CPU 已不可读时的诊断兜底。 */
export function emptyRegisterSnapshot(): RegisterSnapshot {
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

/** 读取 CPU 快照，异常 / 已释放时回退空快照。 */
export function captureSnapshotSafe(cpu: UnicornCpu): RegisterSnapshot {
  try {
    return captureRegisterSnapshot(cpu);
  } catch {
    return emptyRegisterSnapshot();
  }
}

/** 生成 `guest-fault` 类别故障（保留故障现场快照）。 */
export function createGuestFault(
  message: string,
  codeName: string,
  snapshot: RegisterSnapshot,
): SessionFault {
  return {
    kind: "guest-fault",
    message,
    codeName,
    pc: snapshot.pc,
    mode: snapshot.mode,
    snapshot,
  };
}

/**
 * 生成 `budget` 类别故障。
 *
 * `mode` 省略时只覆盖 `pc`（合成路径的调用方未提供 ARM 模式）；提供时同时修正
 * 快照的 `mode` / `thumb` 与故障报告的 `mode`。
 */
export function createBudgetFault(
  message: string,
  snapshot: RegisterSnapshot,
  pc: number,
  mode: ArmMode | undefined,
): SessionFault {
  const normalized: RegisterSnapshot = {
    ...snapshot,
    pc: pc >>> 0,
    ...(mode !== undefined ? { mode, thumb: mode === "thumb" } : {}),
  };
  return {
    kind: "budget",
    message,
    codeName: "MRP_ERR_BUDGET",
    pc: normalized.pc,
    ...(mode !== undefined ? { mode } : {}),
    snapshot: normalized,
  };
}

/** 生成 `internal` 类别故障（宿主内部错误，或未预期的非 Guest 异常）。 */
export function createInternalFault(
  error: unknown,
  snapshot: RegisterSnapshot,
): SessionFault {
  return {
    kind: "internal",
    message: error instanceof Error ? error.message : String(error),
    codeName: "MRP_ERR_INTERNAL",
    pc: snapshot.pc,
    mode: snapshot.mode,
    snapshot,
  };
}
