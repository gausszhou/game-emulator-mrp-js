/*
 * MRP 模拟器 —— Lua 启动脚本 + 真实 `.ext` ABI 的会话后端。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `MrpSession` 在包中存在 `start.mr` 且没有 `main.bin` / `main.ext` 时使用
 * 本后端：Lua 5.0 VM 执行 `start.mr`，`_strCom(800/801)` 驱动的真实 `.ext`
 * 由 `RealExtRuntime` 在自己的 Unicorn 实例中执行。当前后端只负责执行、
 * 定时器与诊断；真实扩展的图形/输入槽仍在补齐中。
 */

import {
  VirtualFileSystem,
  type ApiCallRecord,
  type MrpPackage,
} from "@gausszhou/mrp-core";
import type { InputEvent } from "@gausszhou/mrp-pal";
import {
  REAL_EXT_STUB_BASE,
  RealExtRuntime,
  realExtensionSlotName,
  type RealExtFramebufferUpdate,
  type RealExtGlyphProvider,
  type RealExtRuntimeOptions,
  type RealSlotCallInfo,
} from "../realExt.ts";
import {
  MythroadFirmware,
  type MythroadSysInfo,
} from "./firmware.ts";
import { createLuaVm } from "./stdlib.ts";
import type { LuaVm } from "./vm.ts";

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
  /**
   * 会话 VFS。真实槽 / Lua 固件的文件读写共用它，写入也会写穿到它的
   * `SandboxStorage`（如果配置了），从而把存档保留到下次会话。
   * 省略时新建一个仅本次会话有效、不持久化的 VFS。
   */
  readonly vfs?: VirtualFileSystem;
}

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

export interface LuaSessionModules {
  readonly main: string;
  readonly extensions: readonly string[];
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

export class LuaSessionBackend {
  readonly #clockBase: number;
  readonly #vm: LuaVm;
  readonly #firmware: MythroadFirmware;
  readonly #realExt: RealExtRuntime;
  readonly #startMr: Uint8Array;
  readonly #extensionNames: readonly string[];
  readonly #instructionBudget: number;
  readonly #startupInstructionBudget: number;
  readonly #recentCalls: ApiCallRecord[] = [];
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
    };
    const realExt = await RealExtRuntime.create(realExtOptions);
    try {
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
      );
    } catch (error) {
      realExt.close();
      throw error;
    }
  }

  get modules(): LuaSessionModules {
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

  get started(): boolean {
    return this.#realExt.guestCalls > 0;
  }

  get printedOutput(): readonly string[] {
    return this.#realExt.printedOutput;
  }

  takeFramebufferUpdate(): RealExtFramebufferUpdate | undefined {
    return this.#realExt.takeFramebufferUpdate();
  }

  get hasActiveExtension(): boolean {
    return this.#realExt.hasActiveExtension;
  }

  dispatchInput(event: InputEvent) {
    const mapped = eventCodeOf(event);
    if (mapped === null) return null;
    return this.#realExt.dispatchEvent(mapped.type, mapped.param0, mapped.param1);
  }

  diagnostics(): LuaSessionDiagnostics {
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

  start(): void {
    // 启动阶段一次性初始化可能远高于帧回调预算；仅在该阶段放宽真实扩展
    // Guest 入口预算，进入帧循环后恢复。
    this.#realExt.setInstructionBudget(this.#startupInstructionBudget);
    try {
      this.#vm.execute(this.#startMr, [], this.#startupInstructionBudget);
    } finally {
      this.#realExt.setInstructionBudget(this.#instructionBudget);
    }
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
