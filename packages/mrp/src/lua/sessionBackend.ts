/*
 * MRP 模拟器 —— Lua 启动脚本 + 真实 `.ext` ABI 的会话后端。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `MrpSession` 在包中存在 `start.mr` 且没有 `main.bin` / `main.ext` 时使用
 * 本后端：Lua 5.0 VM 执行 `start.mr`，`_strCom(800/801)` 驱动的真实 `.ext`
 * 由 `RealExtRuntime` 在自己的 Unicorn 实例中执行。显存、输入事件与故障现场
 * 均归属于本后端（ADR-0023）；会话不再为 Lua 路径创建空闲合成 runtime。
 */

import {
  VirtualFileSystem,
  type ApiCallRecord,
  type MrpPackage,
  type RegisterSnapshot,
} from "@gausszhou/mrp-core";
import type { InputEvent } from "@gausszhou/mrp-pal";
import {
  VgaFrameBuffer,
  type DirtyRegion,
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
  type LuaSessionDiagnostics,
  type MrpSessionModules,
  type SessionBackend,
  type SessionFault,
} from "../backend.ts";
import {
  REAL_EXT_STUB_BASE,
  RealExtBudgetError,
  RealExtError,
  RealExtRuntime,
  realExtensionSlotName,
  type RealExtAudioPort,
  type RealExtGlyphProvider,
  type RealExtRuntimeOptions,
  type RealSlotCallInfo,
} from "../realExt.ts";
import {
  MythroadFirmware,
  type MythroadSysInfo,
} from "./firmware.ts";
import { createLuaVm } from "./stdlib.ts";
import { LuaBudgetError } from "./value.ts";
import type { LuaVm } from "./vm.ts";

export type { LuaSessionDiagnostics } from "../backend.ts";

export interface LuaSessionBackendOptions {
  readonly package: MrpPackage;
  /** 宿主已有的原始 `.mrp` 字节；省略时从 package 复制。 */
  readonly packageBytes?: Uint8Array;
  /** 会话时钟（绝对毫秒）；后端内部换算为从创建时刻开始的相对时钟。 */
  readonly clock: () => number;
  /** 每次 Lua / 扩展调用的指令预算。 */
  readonly instructionBudget: number;
  /** 启动阶段的指令预算；省略时与 `instructionBudget` 相同。 */
  readonly startupInstructionBudget?: number;
  readonly width: number;
  readonly height: number;
  /** 保留的最近真实槽调用条数；0 表示不保留。 */
  readonly diagnosticsLimit: number;
  /** 将真实槽调用送入 `ApiTracer` 的可选回调。 */
  readonly onApiRecord?: (record: ApiCallRecord) => void;
  /** 真实扩展打印输出的可选回调。 */
  readonly onPrint?: (text: string) => void;
  /** 真实扩展的可选字形提供者。 */
  readonly glyphProvider?: RealExtGlyphProvider;
  /** 真实扩展音频 / 震动端口。 */
  readonly audio?: RealExtAudioPort;
  /**
   * 会话 VFS。真实槽 / Lua 固件的文件读写共用它，写入也会写穿到它的
   * `SandboxStorage`（如果配置了），从而把存档保留到下次会话。
   * 省略时新建一个仅本次会话有效、不持久化的 VFS。
   */
  readonly vfs?: VirtualFileSystem;
}

/** 合成输入码 → 真实 Mythroad 按键码。 */
function mapKeyCode(code: number): number | undefined {
  switch (code) {
    case 8:
      return 23; // MR_KEY_CLEAR
    case 9:
      return 20; // MR_KEY_SELECT
    case 13:
    case 32:
      return 20; // MR_KEY_SELECT
    case 27:
      return 17; // MR_KEY_SOFTLEFT
    case 35:
      return 11; // MR_KEY_POUND
    case 42:
      return 10; // MR_KEY_STAR
    case 37:
      return 14; // MR_KEY_LEFT
    case 38:
      return 12; // MR_KEY_UP
    case 39:
      return 15; // MR_KEY_RIGHT
    case 40:
      return 13; // MR_KEY_DOWN
    case 65:
      return 24; // MR_KEY_A
    case 66:
      return 25; // MR_KEY_B
    case 112:
      return 17; // MR_KEY_SOFTLEFT
    case 113:
      return 18; // MR_KEY_SOFTRIGHT
    default:
      break;
  }
  if (code >= 48 && code <= 57) return code - 48;
  // 测试或上层已经提供真实 Mythroad 按键码（0..MR_KEY_NONE）时透传。
  if (code >= 0 && code <= 27) return code;
  return undefined;
}

function eventCodeOf(event: InputEvent): {
  readonly type: number;
  readonly param0: number;
  readonly param1: number;
} | null {
  switch (event.kind) {
    case "keydown":
    case "keyup": {
      const key = mapKeyCode(event.code ?? 0);
      if (key === undefined) return null;
      return {
        type: event.kind === "keydown" ? 0 : 1, // MR_KEY_PRESS / MR_KEY_RELEASE
        param0: key,
        param1: 0,
      };
    }
    case "pointerdown":
    case "pointerup":
    case "pointermove":
      return {
        type:
          event.kind === "pointerdown"
            ? 2
            : event.kind === "pointerup"
              ? 3
              : 12, // MR_MOUSE_DOWN / UP / MOVE
        param0: event.x ?? 0,
        param1: event.y ?? 0,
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

interface LuaFrameOutcomeOptions {
  readonly inputs: readonly InputDispatchResult[];
  readonly dirtyRegion: DirtyRegion | undefined;
  readonly firmwareTimer: boolean;
  readonly extensionTimer: boolean;
  readonly fault: SessionFault | undefined;
  readonly exited: boolean;
}

export class LuaSessionBackend implements SessionBackend {
  readonly #clockBase: number;
  readonly #vm: LuaVm;
  readonly #firmware: MythroadFirmware;
  readonly #realExt: RealExtRuntime;
  readonly #startMr: Uint8Array;
  readonly #extensionNames: readonly string[];
  readonly #instructionBudget: number;
  readonly #startupInstructionBudget: number;
  readonly #recentCalls: ApiCallRecord[] = [];
  readonly #framebuffer: VgaFrameBuffer;
  readonly #vfs: VirtualFileSystem;
  #disposed = false;

  private constructor(
    instructionBudget: number,
    startupInstructionBudget: number,
    startMr: Uint8Array,
    extensionNames: readonly string[],
    clockBase: number,
    vm: LuaVm,
    firmware: MythroadFirmware,
    realExt: RealExtRuntime,
    recentCalls: ApiCallRecord[],
    framebuffer: VgaFrameBuffer,
    vfs: VirtualFileSystem,
  ) {
    this.#instructionBudget = instructionBudget;
    this.#startupInstructionBudget = startupInstructionBudget;
    this.#startMr = startMr;
    this.#extensionNames = extensionNames;
    this.#clockBase = clockBase;
    this.#vm = vm;
    this.#firmware = firmware;
    this.#realExt = realExt;
    this.#recentCalls = recentCalls;
    this.#framebuffer = framebuffer;
    this.#vfs = vfs;
  }

  static async create(options: LuaSessionBackendOptions): Promise<LuaSessionBackend> {
    const packageValue = options.package;
    const clockBase = options.clock();
    const luaClock = (): number => options.clock() - clockBase;
    const packFilename = packageValue.header.fileName.length > 0
      ? packageValue.header.fileName
      : "app.mrp";
    const rawPack = new Uint8Array(options.packageBytes ?? packageValue.rawBytes());

    const files = new Map<string, Uint8Array>();
    const names = [...new Set(packageValue.entries.map((entry) => entry.name))];
    await Promise.all(names.map(async (name) => {
      try {
        files.set(name, await packageValue.readEntry(name));
      } catch {
        // 单个损坏条目不应阻止会话建立；启动脚本缺失时会明确报错。
      }
    }));
    const startMr = files.get("start.mr");
    if (startMr === undefined) {
      throw new Error("Lua 会话缺少可读取的 start.mr");
    }
    files.set(packFilename, rawPack);

    const extensionNames = names
      .filter((name) => /\.ext$/i.test(name))
      .sort();
    const recentCalls: ApiCallRecord[] = [];
    let apiSequence = 0;
    const limit = Math.max(0, Math.trunc(options.diagnosticsLimit));
    const onSlotCall = (info: RealSlotCallInfo): void => {
      const record: ApiCallRecord = {
        sequence: ++apiSequence,
        address: (REAL_EXT_STUB_BASE + info.slot * 4) >>> 0,
        index: info.slot,
        name: realExtensionSlotName(info.slot) ?? null,
        args: [...info.args],
        ...(info.result !== undefined ? { result: info.result } : {}),
      };
      if (limit > 0) {
        recentCalls.push(record);
        if (recentCalls.length > limit) recentCalls.shift();
      }
      options.onApiRecord?.(record);
    };

    const vfs = options.vfs ?? new VirtualFileSystem();
    const vfsPath = (name: string): string | undefined => {
      if (name.length === 0) return undefined;
      return name.startsWith("/") ? name : `/${name}`;
    };
    const fs = {
      read: (name: string): Uint8Array | undefined => {
        const path = vfsPath(name);
        if (path !== undefined) {
          try {
            const stored = vfs.readFile(path);
            if (stored !== undefined) return stored;
          } catch {
            // 非法路径按不存在处理；包内只读条目仍按原样回退。
          }
        }
        return files.get(name);
      },
      write: (name: string, data: Uint8Array): boolean => {
        const path = vfsPath(name);
        if (path === undefined) return false;
        try {
          vfs.writeFile(path, data);
          return true;
        } catch {
          return false;
        }
      },
      exists: (name: string): boolean => {
        const path = vfsPath(name);
        if (path !== undefined) {
          try {
            if (vfs.exists(path)) return true;
          } catch {
            // 非法路径按不存在处理。
          }
        }
        return files.has(name);
      },
      remove: (name: string): void => {
        const path = vfsPath(name);
        if (path === undefined) return;
        try {
          vfs.deleteFile(path);
        } catch {
          // 非法路径或已删除按 no-op 处理。
        }
      },
    };
    const realExtOptions: RealExtRuntimeOptions = {
      filesystem: fs,
      clock: luaClock,
      screenWidth: options.width,
      screenHeight: options.height,
      packFilename,
      instructionBudget: options.instructionBudget,
      device: { hsman: "sdk", hstype: "sdk" },
      onSlotCall,
      ...(options.onPrint !== undefined ? { onPrint: options.onPrint } : {}),
      ...(options.glyphProvider !== undefined
        ? { glyphProvider: options.glyphProvider }
        : {}),
      ...(options.audio !== undefined ? { audio: options.audio } : {}),
    };
    const realExt = await RealExtRuntime.create(realExtOptions);
    try {
      // 唯一呈现帧缓冲绑定真实扩展自己的 Unicorn；不创建空闲合成 runtime。
      const framebuffer = new VgaFrameBuffer(realExt.cpu, {
        width: options.width,
        height: options.height,
      });
      const vm = createLuaVm({ instructionBudget: options.instructionBudget });
      const sysinfo: Partial<MythroadSysInfo> = {
        packname: packFilename,
        scrw: options.width,
        scrh: options.height,
        hsman: "sdk",
        hstype: "sdk",
        vmver: 1968,
      };
      const firmware = new MythroadFirmware(vm, {
        sysinfo,
        filesystem: fs,
        extensions: realExt,
        pointerStore: realExt,
        clock: luaClock,
      }).install();
      return new LuaSessionBackend(
        options.instructionBudget,
        options.startupInstructionBudget ?? options.instructionBudget,
        startMr,
        extensionNames,
        clockBase,
        vm,
        firmware,
        realExt,
        recentCalls,
        framebuffer,
        vfs,
      );
    } catch (error) {
      realExt.close();
      throw error;
    }
  }

  get framebuffer(): VgaFrameBuffer {
    return this.#framebuffer;
  }

  get vfs(): VirtualFileSystem {
    return this.#vfs;
  }

  get modules(): MrpSessionModules {
    return { main: "start.mr", extensions: this.#extensionNames };
  }

  get recentCalls(): readonly ApiCallRecord[] {
    return this.#recentCalls;
  }

  get realExt(): RealExtRuntime {
    return this.#realExt;
  }

  get extensionTimerRunning(): boolean {
    return this.#realExt.timerState.running;
  }

  get firmwareTimerRunning(): boolean {
    return this.#firmware.timerState.running;
  }

  get exited(): boolean {
    return this.#firmware.exited || this.#realExt.exited;
  }

  get exitCode(): number | undefined {
    return this.exited ? 0 : undefined;
  }

  get started(): boolean {
    return this.#realExt.guestCalls > 0;
  }

  get printedOutput(): readonly string[] {
    return this.#realExt.printedOutput;
  }

  get hasActiveExtension(): boolean {
    return this.#realExt.hasActiveExtension;
  }

  dispatchInput(event: InputEvent) {
    const mapped = eventCodeOf(event);
    if (mapped === null) return null;
    return this.#realExt.dispatchEvent(mapped.type, mapped.param0, mapped.param1);
  }

  captureSnapshot(): RegisterSnapshot {
    return captureSnapshotSafe(this.#realExt.cpu);
  }

  /** Lua / 真实扩展故障：保留恢复寄存器前的现场与预算分类。 */
  faultFromError(error: unknown, instructionBudget: number): SessionFault {
    const source = realExtFaultSnapshot(error);
    const snapshot = source ?? this.captureSnapshot();
    if (error instanceof LuaBudgetError || error instanceof RealExtBudgetError) {
      const pc =
        error instanceof RealExtBudgetError ? error.pc >>> 0 : snapshot.pc;
      const message =
        error instanceof RealExtBudgetError
          ? error.message
          : `${error.message}（预算 ${instructionBudget} 条指令）`;
      return createBudgetFault(message, snapshot, pc, snapshot.mode);
    }
    return createGuestFault(
      error instanceof Error ? error.message : String(error),
      error instanceof Error ? error.name : "LUA_ERROR",
      snapshot,
    );
  }

  diagnostics(): BackendDiagnosticsData {
    return {
      recentCalls: this.#recentCalls,
      heapLeaks: [],
      timersPending:
        (this.extensionTimerRunning ? 1 : 0) +
        (this.firmwareTimerRunning ? 1 : 0),
      sockets: [],
      snapshot: this.captureSnapshot(),
      guestCallStack: [],
      lua: this.#luaDiagnostics(),
    };
  }

  #luaDiagnostics(): LuaSessionDiagnostics {
    return {
      vmInstructions: this.#vm.instructionsExecuted,
      extensionImageLoads: this.#realExt.imageLoads,
      extensionGuestCalls: this.#realExt.guestCalls,
      extensionTimerRunning: this.#realExt.timerState.running,
      firmwareTimerRunning: this.#firmware.timerState.running,
      printedOutput: this.#realExt.printedOutput,
      registeredPointerBytes: this.#realExt.registeredPointerBytes,
      main: "start.mr",
      extensions: this.#extensionNames,
    };
  }

  start(): BackendStartOutcome {
    // 启动阶段一次性初始化可能远高于帧回调预算；仅在该阶段放宽真实扩展
    // Guest 入口预算，进入帧循环后恢复。
    this.#realExt.setInstructionBudget(this.#startupInstructionBudget);
    try {
      this.#vm.execute(this.#startMr, [], this.#startupInstructionBudget);
    } catch (error) {
      if (this.exited) return { stopped: true, fault: undefined };
      return {
        stopped: false,
        fault: this.faultFromError(error, this.#startupInstructionBudget),
      };
    } finally {
      this.#realExt.setInstructionBudget(this.#instructionBudget);
    }
    if (this.exited) return { stopped: true, fault: undefined };
    this.#syncFramebuffer();
    // 初始化阶段的绘制提交不计入第一帧的脏区。
    this.#framebuffer.takeCommittedRegion();
    return { stopped: false, fault: undefined };
  }

  step(request: BackendFrameRequest): BackendFrameOutcome {
    const batch = request.takeInputs();
    const pending = batch.events;
    const inputs: InputDispatchResult[] = [];
    let firmwareTimer = false;
    let extensionTimer = false;
    let fault: SessionFault | undefined;
    if (batch.error !== undefined) {
      fault = createInternalFault(batch.error, this.captureSnapshot());
      const dirtyRegion = this.#syncFramebuffer();
      return this.#frameOutcome({
        inputs,
        dirtyRegion,
        firmwareTimer,
        extensionTimer,
        fault,
        exited: this.exited,
      });
    }
    try {
      const result = this.poll(request.timestamp);
      firmwareTimer = result.firmwareTimer;
      extensionTimer = result.extensionTimer;
    } catch (error) {
      if (this.exited) {
        for (const event of pending) inputs.push({ event, outcome: null });
        const dirtyRegion = this.#syncFramebuffer();
        return this.#frameOutcome({
          inputs,
          dirtyRegion,
          firmwareTimer,
          extensionTimer,
          fault: undefined,
          exited: true,
        });
      }
      fault = this.faultFromError(error, request.instructionBudget);
      for (const event of pending) inputs.push({ event, outcome: null });
      const dirtyRegion = this.#syncFramebuffer();
      return this.#frameOutcome({
        inputs,
        dirtyRegion,
        firmwareTimer,
        extensionTimer,
        fault,
        exited: this.exited,
      });
    }
    for (let index = 0; index < pending.length; index += 1) {
      const event = pending[index]!;
      try {
        const call = this.dispatchInput(event);
        inputs.push({
          event,
          outcome:
            call === null
              ? null
              : { status: "completed", result: call.returnValue >>> 0 },
        });
      } catch (error) {
        inputs.push({ event, outcome: null });
        if (!this.exited) {
          fault = this.faultFromError(error, request.instructionBudget);
        }
        for (let rest = index + 1; rest < pending.length; rest += 1) {
          inputs.push({ event: pending[rest]!, outcome: null });
        }
        break;
      }
    }
    const dirtyRegion = this.#syncFramebuffer();
    return this.#frameOutcome({
      inputs,
      dirtyRegion,
      firmwareTimer,
      extensionTimer,
      fault,
      exited: this.exited,
    });
  }

  #frameOutcome(options: LuaFrameOutcomeOptions): BackendFrameOutcome {
    return {
      timers: [],
      inputs: options.inputs,
      queuedEvents: [],
      networkPolled: false,
      networkEvents: [],
      dirtyRegion: options.dirtyRegion,
      audioBytes: 0,
      extensionTimerFired: options.extensionTimer,
      firmwareTimerFired: options.firmwareTimer,
      fault: options.fault,
      exited: options.exited,
    };
  }

  /** 把真实扩展的显存改动同步进后端唯一的呈现帧缓冲，并提交本帧脏区。 */
  #syncFramebuffer(): DirtyRegion | undefined {
    const update = this.#realExt.takeFramebufferUpdate();
    if (update === undefined) return undefined;
    const framebuffer = this.#framebuffer;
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

  poll(now: number): { readonly firmwareTimer: boolean; readonly extensionTimer: boolean } {
    const relativeNow = now - this.#clockBase;
    const firmwareTimer = this.#firmware.pollTimer(relativeNow);
    const extensionTimer = this.#realExt.pollTimer(relativeNow);
    return { firmwareTimer, extensionTimer };
  }

  shiftTimers(deltaMs: number): void {
    this.#realExt.shiftTimer(deltaMs);
    this.#firmware.shiftTimer(deltaMs);
  }

  stop(): void {
    this.#realExt.stopTimer();
    this.#firmware.stopTimer();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#realExt.close();
  }
}
