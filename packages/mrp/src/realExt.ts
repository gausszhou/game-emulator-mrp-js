/**
 * MRP 模拟器 —— 真实 `.ext` 的 150 槽 ABI 运行时（Real-ABI）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 设计边界（见 docs/adr/0012-mythroad-lua50-runtime.md）：
 *   - 与合成 `AbiBridge` 的 33 个 HLE 跳板完全隔离，使用独立 Unicorn 实例；
 *   - 在 `0x0001_0000` 放置真实固件的 150 槽函数表：函数槽指向独立桩区，
 *     由代码钩子拦截；数据槽指向 guest 内存中的固件全局 / 数组；
 *   - `.ext` 镜像从 Lua / guest 传入后复制到代码区（RWX），在 `+0` 写入函数表指针，
 *     再调用 `+8` 的 `mr_c_function_load(code)`；`_mr_c_function_new` 负责分配
 *     `mr_c_function_st` 并把 P 写回当前加载镜像的 `+4`；
 *   - 宿主 → `.ext` 调用按真实 ABI：R0=P、R1=code、R2=input、R3=len、R9=ER_RW，
 *     栈参数依次为 `&output`、`&output_len`；
 *   - 所有 guest 内存访问都校验范围；单次调用有指令预算；
 *   - 尚未实现的函数槽抛出带槽号的 RealExtError，按真实样本逐步补齐。
 */

import {
  CODE_SIZE,
  CODE_START,
  CodeRegionAllocator,
  FALLBACK_ARM_LOOP,
  FALLBACK_THUMB_LOOP,
  FRAMEBUFFER_SIZE,
  FRAMEBUFFER_START,
  HEAP_SIZE,
  HEAP_START,
  MEMORY_PERMISSION,
  PAGE_SIZE,
  SENTINEL_ADDRESS,
  SENTINEL_STOP_ADDRESS,
  STACK_START,
  STACK_SIZE,
  STACK_TOP,
  TRAMPOLINE_SIZE,
  TRAMPOLINE_START,
  UnicornCpu,
  UnicornError,
  captureRegisterSnapshot,
  normalizeCodeAddress,
  readUint32,
  writeUint32,
  type CodeHookHandle,
  type MemoryPermission,
  type RegisterSnapshot,
} from "@gausszhou/mrp-core";
import {
  HeapAllocator,
  HeapError,
  packRgb565,
  unpackRgb565,
} from "@gausszhou/mrp-runtime";
import { bytesToLuaString, luaStringToBytes } from "./lua/byteString.ts";
import { MD5_STATE_SIZE, md5Append, md5Finish, md5Init } from "./md5.ts";
import { gunzipSync, isGzipData, SyncGzipError } from "./syncGzip.ts";
import type {
  MythroadExtensionBridge,
  MythroadExtensionCall,
  MythroadExtensionInput,
  MythroadPointerStore,
} from "./lua/firmware.ts";

/** 真实 150 槽函数表基址（与合成跳板区同址，但运行时实例隔离）。 */
export const REAL_EXT_TABLE_BASE = 0x0001_0000;
export const REAL_EXT_TABLE_SLOTS = 150;
export const REAL_EXT_TABLE_BYTES = REAL_EXT_TABLE_SLOTS * 4;
export const REAL_EXT_TABLE_END = REAL_EXT_TABLE_BASE + REAL_EXT_TABLE_BYTES - 1;
/**
 * 函数槽的可执行桩区（与表数据分开）。
 *
 * 表项保存桩地址，而不是槽位自身的地址：扩展加载表项并调用时，PC 落在
 * 填满 `b .` 的桩上，代码钩子在执行前接管。这样既避免执行表数据触发
 * Unicorn Wasm 的访存缺陷，也保留真实 ABI 的“表项即函数指针”语义。
 */
export const REAL_EXT_STUB_BASE = 0x0001_1000;
export const REAL_EXT_STUB_END = REAL_EXT_STUB_BASE + REAL_EXT_TABLE_BYTES - 1;

export const DEFAULT_REAL_EXT_INSTRUCTION_BUDGET = 2_000_000;

const SENTINEL_BYTES_SIZE = 4;
const MAX_COPY_BYTES = 64 * 1024 * 1024;
const MAX_CSTRING_BYTES = 1 * 1024 * 1024;
const MAX_FORMAT_OUTPUT = 1 * 1024 * 1024;
const DEFAULT_MAX_INPUT_BYTES = 256 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// 字符串 / 文件指针同样是 guest 堆内的分配；上限不再额外压到 4 MiB，
// 而由 8 MiB 的 guest 堆本身约束，避免长流程中合法文件缓冲区被提前判错。
const DEFAULT_MAX_POINTER_BYTES = HEAP_SIZE;
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_PRINT_CHARS = 64 * 1024;
const EXT_IMAGE_MAGIC = [0x4d, 0x52, 0x50, 0x47, 0x43, 0x4d, 0x41, 0x50] as const;
const REAL_SLOT_STACK_ARG_COUNT = 8;
/** MRC 装载器会在 ram 文件解压缓冲区尾部写元数据；host 侧多留空间避免越界。 */
const REAL_RAM_FILE_BUFFER_PADDING_BYTES = 0x2000;
const MAX_RAM_FILENAME_BYTES = 256;
const MAX_IMAGE_BYTES = CODE_SIZE;
/**
 * 将 guest 堆拆成两个互不重叠的 arena：
 * - host arena：宿主 `mr_malloc` / `mr_free`（slot 0 / 1）与运行时自身的
 *   字符串、文件缓冲区；
 * - 扩展内存管理器 arena：真实固件 `LG_mem_*` 全局（slot 108–111 / 135 / 136）
 *   暴露给 `.ext` 的地址空间，供扩展自带的 MRC 内存管理器分配。
 *
 * 参考固件的 `mr_malloc` 与 `LG_mem_*` 由同一分配器维护；本模拟器用 JS
 * `HeapAllocator` 实现 slot 0，而真实 `.ext`（cfunction / game）会在 guest
 * 内存中自带一份 MRC 分配器并直接按 `LG_mem_*` 管理整块区域。若两者共享
 * 同一 arena，任一方写入都会破坏另一方的块头 / 空闲链表，表现为启动阶段
 * 在空链表处死循环并耗尽指令预算。分开后两边各自独占一块连续区域。
 */
const HOST_HEAP_SIZE = 0x0060_0000;
const EXT_MEMORY_START = HEAP_START + HOST_HEAP_SIZE;
const EXT_MEMORY_SIZE = HEAP_SIZE - HOST_HEAP_SIZE;
const EXT_MEMORY_END = EXT_MEMORY_START + EXT_MEMORY_SIZE;
/** 真实扩展可访问的固定平台内存（参考平台布局，2 MiB）。 */
const PLATFORM_MEMORY_START = 0x4000_0000;
const PLATFORM_MEMORY_SIZE = 0x0020_0000;
const MAX_GUEST_PATH_CHARS = 1024;
const PATH_OUTPUT_BUFFER_BYTES = 4096;
const DATA_SLOTS = new Set<number>([
  23, 24,
  91, 92, 93, 94, 95, 96, 97, 98, 99,
  100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112,
  135, 136, 138, 139, 140, 142, 143, 144, 146,
]);
const NULL_SLOTS = new Set<number>([21, 66, 149]);

/** 真实固件 150 槽函数表的中文 / 符号名（用于诊断与 API 追踪）。 */
const REAL_EXT_SLOT_NAMES: Readonly<Record<number, string>> = {
  0: "mr_malloc",
  1: "mr_free",
  2: "mr_realloc",
  3: "memcpy",
  4: "memmove",
  5: "strcpy",
  6: "strncpy",
  7: "strcat",
  8: "strncat",
  9: "memcmp",
  10: "strcmp",
  11: "strncmp",
  12: "strcoll",
  13: "memchr",
  14: "memset",
  15: "strlen",
  16: "strstr",
  17: "sprintf",
  18: "atoi",
  19: "strtoul",
  20: "mr_rand",
  22: "mr_stop_ex",
  25: "_mr_c_function_new",
  26: "mr_printf",
  27: "mr_mem_get",
  28: "mr_mem_free",
  29: "mr_drawBitmap",
  30: "mr_getCharBitmap",
  31: "mr_timerStart",
  32: "mr_timerStop",
  33: "mr_getTime",
  34: "mr_getDatetime",
  35: "mr_getUserInfo",
  36: "mr_sleep",
  37: "mr_plat",
  38: "mr_platEx",
  39: "mr_ferrno",
  40: "mr_open",
  41: "mr_close",
  42: "mr_info",
  43: "mr_write",
  44: "mr_read",
  45: "mr_seek",
  46: "mr_getLen",
  47: "mr_remove",
  48: "mr_rename",
  49: "mr_mkDir",
  50: "mr_rmDir",
  51: "mr_findStart",
  52: "mr_findGetNext",
  53: "mr_findStop",
  54: "mr_exit",
  55: "mr_startShake",
  56: "mr_stopShake",
  57: "mr_playSound",
  58: "mr_stopSound",
  59: "mr_sendSms",
  60: "mr_call",
  61: "mr_getNetworkID",
  62: "mr_connectWAP",
  63: "mr_menuCreate",
  64: "mr_menuSetItem",
  65: "mr_menuShow",
  67: "mr_menuRelease",
  68: "mr_menuRefresh",
  69: "mr_dialogCreate",
  70: "mr_dialogRelease",
  71: "mr_dialogRefresh",
  72: "mr_textCreate",
  73: "mr_textRelease",
  74: "mr_textRefresh",
  75: "mr_editCreate",
  76: "mr_editRelease",
  77: "mr_editGetText",
  78: "mr_winCreate",
  79: "mr_winRelease",
  80: "mr_getScreenInfo",
  81: "mr_initNetwork",
  82: "mr_closeNetwork",
  83: "mr_getHostByName",
  84: "mr_socket",
  85: "mr_connect",
  86: "mr_closeSocket",
  87: "mr_recv",
  88: "mr_recvfrom",
  89: "mr_send",
  90: "mr_sendto",
  113: "mr_md5_init",
  114: "mr_md5_append",
  115: "mr_md5_finish",
  116: "_mr_load_sms_cfg",
  117: "_mr_save_sms_cfg",
  118: "DispUpEx",
  119: "DrawPoint",
  120: "DrawBitmap",
  121: "DrawBitmapEx",
  122: "DrawRect",
  123: "DrawText",
  124: "BitmapCheck",
  125: "mr_readFile",
  126: "wstrlen",
  127: "mr_registerAPP",
  128: "DrawTextEx",
  129: "EffSetCon",
  130: "mr_TestCom",
  131: "mr_TestCom1",
  132: "c2u",
  133: "mr_div",
  134: "mr_mod",
  135: "LG_mem_min",
  136: "LG_mem_top",
  137: "mr_updcrc",
  138: "start_fileparameter",
  139: "mr_sms_return_flag",
  140: "mr_sms_return_val",
  141: "mr_unzip",
  142: "mr_exit_cb",
  143: "mr_exit_cb_data",
  144: "mr_entry",
  145: "mr_platDrawChar",
  146: "LG_mem_free",
  147: "mr_transbitmapDraw",
  148: "mr_drawRegion",
};

/** 返回函数槽的可读名称；未登记返回 undefined（由追踪器计为未知 API）。 */
export function realExtensionSlotName(slot: number): string | undefined {
  return REAL_EXT_SLOT_NAMES[slot];
}

const BITMAPMAX = 30;
const BITMAP_STRUCT_SIZE = 16;
const TILEMAX = 3;
const TILE_STRUCT_SIZE = 20;
const SOUNDMAX = 5;
const SOUND_STRUCT_SIZE = 12;
const SPRITEMAX = 10;
const SPRITE_STRUCT_SIZE = 2;
const FILENAME_SIZE = 128;
const SMS_CFG_SIZE = 120 * 36;

const ARGUMENT_REGISTERS = ["r0", "r1", "r2", "r3"] as const;
const SAVED_REGISTERS = [
  "r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9", "r10", "r11", "r12",
  "sp", "lr", "pc", "cpsr",
] as const;

export type RealExtErrorCode =
  | "UNSUPPORTED_SLOT"
  | "NULL_SLOT"
  | "INVALID_TABLE_CALL"
  | "GUEST_FAULT"
  | "BUDGET"
  | "HEAP"
  | "IMAGE"
  | "FILE"
  | "PROTOCOL"
  | "CLOSED";

/** Real-ABI 运行时错误；`slot` 表示触发问题的函数槽（如适用）。 */
export class RealExtError extends Error {
  readonly code: RealExtErrorCode;
  readonly slot: number | undefined;
  /** 触发故障时的寄存器现场；在 `#runGuestCall` 恢复保存寄存器之前抓取。 */
  snapshot: RegisterSnapshot | undefined;

  constructor(
    message: string,
    code: RealExtErrorCode,
    options: {
      readonly slot?: number;
      readonly cause?: unknown;
      readonly snapshot?: RegisterSnapshot;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RealExtError";
    this.code = code;
    this.slot = options.slot;
    this.snapshot = options.snapshot;
  }
}

/** `.ext` 调用了尚未实现的函数槽。 */
export class RealExtUnsupportedSlotError extends RealExtError {
  readonly slot: number;

  constructor(slot: number) {
    super(
      `真实 .ext 调用了尚未实现的函数槽 ${slot}（桩地址 0x${(
        REAL_EXT_STUB_BASE +
        slot * 4
      ).toString(16)}）`,
      "UNSUPPORTED_SLOT",
      { slot },
    );
    this.name = "RealExtUnsupportedSlotError";
    this.slot = slot;
  }
}

/** `.ext` 单次调用耗尽 ARM 指令预算。 */
export class RealExtBudgetError extends RealExtError {
  readonly pc: number;

  constructor(pc: number, snapshot?: RegisterSnapshot) {
    super(
      `真实 .ext 指令预算耗尽（PC=0x${(pc >>> 0).toString(16)}）`,
      "BUDGET",
      { snapshot },
    );
    this.name = "RealExtBudgetError";
    this.pc = pc;
  }
}

export interface RealExtFileSystem {
  /**
   * 以下路径均已由运行时按当前工作目录（`mr_platEx(1204)`）解析：
   * 以 `/` 分隔、相对包根目录、不带前导 `/`；A/B 盘分别带 `a/`、`b/` 前缀。
   */
  readonly read?: (name: string) => Uint8Array | undefined;
  readonly write?: (name: string, bytes: Uint8Array) => boolean;
  readonly exists?: (name: string) => boolean;
  readonly remove?: (name: string) => void;
}

export interface RealExtDeviceInfo {
  readonly hsman: string;
  readonly hstype: string;
  readonly IMEI: string;
  readonly IMSI: string;
  readonly hsver: number;
}

/** 由宿主提供的 16x16 点阵字形；`data` 为按行打包的 1bpp 位图。 */
export interface RealExtGlyph {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** 按 Unicode 字符取字形；返回 undefined 时回退到包内 `system/gb16.uc2`。 */
export type RealExtGlyphProvider = (
  character: number,
) => RealExtGlyph | undefined;

/** 真实扩展音频 / 震动端口；未提供时音频槽保持“假装成功”的兼容行为。 */
export interface RealExtAudioPort {
  /** 播放声音缓冲（type 见 MR_SOUND_TYPE：0=MIDI,1=WAV,2=MP3,3=AMR,4=PCM）。返回 MR_SUCCESS(0)/MR_FAILED(-1)。 */
  readonly playSound?: (type: number, data: Uint8Array, loop: boolean) => number;
  /** 停止指定类型声音。返回 MR_SUCCESS(0)/MR_FAILED(-1)。 */
  readonly stopSound?: (type: number) => number;
  /** 启动震动（毫秒）。返回 MR_SUCCESS(0)/MR_FAILED(-1)。 */
  readonly startShake?: (ms: number) => number;
  /** 停止震动。返回 MR_SUCCESS(0)/MR_FAILED(-1)。 */
  readonly stopShake?: () => number;
}

export interface RealSlotCallInfo {
  readonly slot: number;
  /** 调用时的 R0–R3（栈参数不包含在内）。 */
  readonly args: readonly number[];
  /** 调用时栈上的前 8 个字（对应 AAPCS 第 5–12 个参数）；越界时省略。 */
  readonly stackArgs?: readonly number[];
  /** 调用者的返回地址（LR）。 */
  readonly lr: number;
  readonly result: number | void;
}

export interface RealExtRuntimeOptions {
  readonly filesystem?: RealExtFileSystem;
  /** 单调时钟（毫秒），用于 `mr_getTime` / 定时器；默认从 0 开始的进程内计时。 */
  readonly clock?: () => number;
  readonly dateTime?: () => Date;
  readonly screenWidth?: number;
  readonly screenHeight?: number;
  readonly packFilename?: string;
  readonly startFilename?: string;
  readonly parameter?: string;
  readonly entry?: string;
  readonly device?: Partial<RealExtDeviceInfo>;
  readonly instructionBudget?: number;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
  readonly maxPointerBytes?: number;
  readonly maxFileBytes?: number;
  readonly maxPrintChars?: number;
  readonly onPrint?: (text: string) => void;
  /** 每次函数槽调用后触发的诊断回调（异常不会影响 Guest）。 */
  readonly onSlotCall?: (info: RealSlotCallInfo) => void;
  /**
   * 可选字形提供者。Web 宿主可用浏览器字体按需生成，使真实扩展的
   * `mr_getCharBitmap` / `DrawText` 在包内没有 `system/gb16.uc2` 时仍可显示文字。
   */
  readonly glyphProvider?: RealExtGlyphProvider;
  /** 可选音频 / 震动端口；接入后 55–58 槽会把参数转发给宿主。 */
  readonly audio?: RealExtAudioPort;
}

/** 一帧内更新过的真实显存区域（像素为 RGB565，按行排列）。 */
export interface RealExtFramebufferUpdate {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint16Array;
}

interface RealFileHandle {
  readonly name: string;
  data: Uint8Array;
  position: number;
  readonly writable: boolean;
}

interface RealSlotCall {
  readonly context: RealSlotContext;
}

type RealSlotHandler = (call: RealSlotCall) => number | void;

/** 槽位函数调用上下文：AAPCS 参数、栈参数与 guest 内存访问。 */
export class RealSlotContext {
  readonly runtime: RealExtRuntime;
  readonly slot: number;
  readonly r0: number;
  readonly r1: number;
  readonly r2: number;
  readonly r3: number;
  readonly sp: number;
  readonly lr: number;

  constructor(runtime: RealExtRuntime, slot: number) {
    this.runtime = runtime;
    this.slot = slot;
    const cpu = runtime.cpu;
    this.r0 = cpu.readRegister("r0");
    this.r1 = cpu.readRegister("r1");
    this.r2 = cpu.readRegister("r2");
    this.r3 = cpu.readRegister("r3");
    this.sp = cpu.readRegister("sp");
    this.lr = cpu.readRegister("lr");
  }

  /** AAPCS 第 index 个参数（前 4 个在寄存器，其余在栈上）。 */
  arg(index: number): number {
    if (!Number.isInteger(index) || index < 0) {
      throw new RangeError(`参数下标非法：${String(index)}`);
    }
    switch (index) {
      case 0:
        return this.r0;
      case 1:
        return this.r1;
      case 2:
        return this.r2;
      case 3:
        return this.r3;
      default:
        return this.runtime.readU32((this.sp + (index - 4) * 4) >>> 0);
    }
  }

  readU32(address: number): number {
    return this.runtime.readU32(address);
  }

  writeU32(address: number, value: number): void {
    this.runtime.writeU32(address, value);
  }

  readBytes(address: number, length: number): Uint8Array {
    return this.runtime.readBytes(address, length);
  }

  writeBytes(address: number, bytes: Uint8Array): void {
    this.runtime.writeBytes(address, bytes);
  }

  readCString(address: number): string {
    return this.runtime.readCString(address);
  }

  writeCString(address: number, text: string): void {
    this.runtime.writeCString(address, text);
  }
}

/** 真实 `.ext` 运行时；同时实现 Lua 固件层的扩展桥与指针存储端口。 */
export class RealExtRuntime
  implements MythroadExtensionBridge, MythroadPointerStore
{
  readonly cpu: UnicornCpu;

  readonly #filesystem: RealExtFileSystem;
  readonly #codeAllocator = new CodeRegionAllocator();
  readonly #heap: HeapAllocator;
  readonly #clock: () => number;
  readonly #dateTime: () => Date;
  #instructionBudget: number;
  readonly #maxInputBytes: number;
  readonly #maxOutputBytes: number;
  readonly #maxPointerBytes: number;
  readonly #maxFileBytes: number;
  readonly #maxPrintChars: number;
  readonly #onPrint: ((text: string) => void) | undefined;
  readonly #onSlotCall: ((info: RealSlotCallInfo) => void) | undefined;
  readonly #glyphProvider: RealExtGlyphProvider | undefined;
  readonly #audio: RealExtAudioPort | undefined;
  readonly #device: RealExtDeviceInfo;
  readonly #width: number;
  readonly #height: number;
  readonly #packFilename: string;
  readonly #startFilename: string;
  readonly #parameter: string;
  readonly #entry: string;

  readonly #handlers = new Map<number, RealSlotHandler>();
  readonly #dataSlots = new Map<number, number>();
  readonly #hooks: CodeHookHandle[] = [];
  readonly #fileHandles = new Map<number, RealFileHandle>();
  readonly #fileCache = new Map<string, Uint8Array>();
  readonly #pointerLengths = new Map<number, number>();
  readonly #pointerAllocations = new Map<number, number>();
  readonly #printed: string[] = [];
  readonly #glyphCache = new Map<number, RealExtGlyph>();

  #busy = false;
  #closed = false;
  #exited = false;
  #nextFileHandle = 1;
  #pointerBytesUsed = 0;
  #printedChars = 0;
  #randState = 0x1234_5678;

  #scratchAddress = 0;
  #scratchSize = 0;
  #outputPointerAddress = 0;
  #outputLengthAddress = 0;
  #pathOutputBuffer = 0;
  #diskInfoAddress = 0;
  #workDrive = "c";
  #workPath = "";

  #mrCfunctionP: number | undefined;
  #mrHelper: number | undefined;
  #loadingImage = 0;
  #lastLoadedBase: number | undefined;
  #lastLoadedSize = 0;
  /** 最近一次 `mr_readFile` 读到的扩展镜像；私有加载器在 cacheSync 阶段才把它搬进目标地址。 */
  #lastExtensionImage: Uint8Array | undefined;

  #timerRunning = false;
  #timerDueAt: number | undefined;
  #timerIntervalMs = 0;
  #eventFunction: number | undefined;
  #timerFunction: number | undefined;

  #imageLoads = 0;
  #guestCalls = 0;
  #fontBitmapAddress = 0;
  #fontData: Uint8Array | null | undefined;
  #dirtyFramebuffer: { x0: number; y0: number; x1: number; y1: number } | undefined;

  private constructor(cpu: UnicornCpu, options: RealExtRuntimeOptions) {
    this.cpu = cpu;
    this.#filesystem = options.filesystem ?? {};
    const startedAt = Date.now();
    this.#clock = options.clock ?? (() => Math.max(0, Date.now() - startedAt));
    this.#dateTime = options.dateTime ?? (() => new Date());
    this.#instructionBudget = positiveInteger(
      options.instructionBudget,
      DEFAULT_REAL_EXT_INSTRUCTION_BUDGET,
    );
    this.#maxInputBytes = positiveInteger(options.maxInputBytes, DEFAULT_MAX_INPUT_BYTES);
    this.#maxOutputBytes = positiveInteger(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES);
    this.#maxPointerBytes = positiveInteger(options.maxPointerBytes, DEFAULT_MAX_POINTER_BYTES);
    this.#maxFileBytes = positiveInteger(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
    this.#maxPrintChars = positiveInteger(options.maxPrintChars, DEFAULT_MAX_PRINT_CHARS);
    this.#onPrint = options.onPrint;
    this.#onSlotCall = options.onSlotCall;
    this.#glyphProvider = options.glyphProvider;
    this.#audio = options.audio;
    this.#width = positiveInteger(options.screenWidth, 240);
    this.#height = positiveInteger(options.screenHeight, 320);
    this.#packFilename = options.packFilename ?? "app.mrp";
    this.#startFilename = options.startFilename ?? "start.mr";
    this.#parameter = options.parameter ?? "";
    this.#entry = options.entry ?? "_dsm";
    const device = options.device ?? {};
    this.#device = {
      hsman: device.hsman ?? "sdk",
      hstype: device.hstype ?? "sdk",
      IMEI: device.IMEI ?? "000000000000000",
      IMSI: device.IMSI ?? "000000000000000",
      hsver: device.hsver ?? 0,
    };
    this.#heap = new HeapAllocator(cpu, {
      start: HEAP_START,
      size: HOST_HEAP_SIZE,
    });
  }

  static async create(options: RealExtRuntimeOptions = {}): Promise<RealExtRuntime> {
    const cpu = await UnicornCpu.create();
    try {
      mapRealExtMemory(cpu);
      const runtime = new RealExtRuntime(cpu, options);
      runtime.#initialize();
      return runtime;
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

  get exited(): boolean {
    return this.#exited;
  }

  get imageLoads(): number {
    return this.#imageLoads;
  }

  get guestCalls(): number {
    return this.#guestCalls;
  }

  /** 当前 guest 堆已分配 / 剩余字节，供诊断与测试观察。 */
  get heapAllocatedBytes(): number {
    return this.#heap.allocatedBytes;
  }

  get heapFreeBytes(): number {
    return this.#heap.freeBytes;
  }

  get printedOutput(): readonly string[] {
    return [...this.#printed];
  }

  /** 已登记字符串 / 文件指针占用字节数（诊断用）。 */
  get registeredPointerBytes(): number {
    return this.#pointerBytesUsed;
  }

  /** 字符串 / 文件指针区上限字节数。 */
  get maxRegisteredPointerBytes(): number {
    return this.#maxPointerBytes;
  }

  /**
   * 临时调整后续 Guest 入口（Host → Guest）的指令预算。
   *
   * 会话启动阶段可能执行一次性资源初始化，耗时远高于普通帧回调；调用方
   * 可在此期间切换为启动预算，结束后恢复帧预算。始终要求正整数。
   */
  setInstructionBudget(limit: number): void {
    this.#instructionBudget = positiveInteger(limit, DEFAULT_REAL_EXT_INSTRUCTION_BUDGET);
  }

  get currentFunctionPointer(): number | undefined {
    return this.#mrCfunctionP;
  }

  get currentHelper(): number | undefined {
    return this.#mrHelper;
  }

  get lastLoadedExtension(): { readonly base: number; readonly size: number } | undefined {
    if (this.#lastLoadedBase === undefined) return undefined;
    return { base: this.#lastLoadedBase, size: this.#lastLoadedSize };
  }

  get timerState(): {
    readonly running: boolean;
    readonly intervalMs: number;
    readonly dueAtMs: number | undefined;
  } {
    return {
      running: this.#timerRunning,
      intervalMs: this.#timerIntervalMs,
      dueAtMs: this.#timerDueAt,
    };
  }

  /** 是否已加载了可通过 helper 调用的 `.ext`。 */
  get hasActiveExtension(): boolean {
    return this.#mrCfunctionP !== undefined && this.#mrHelper !== undefined;
  }

  get framebufferWidth(): number {
    return this.#width;
  }

  get framebufferHeight(): number {
    return this.#height;
  }

  /** 是否有尚未取走的真实显存改动。 */
  get framebufferDirty(): boolean {
    return this.#dirtyFramebuffer !== undefined;
  }

  /**
   * 取走自上次调用以来真实显存（`FRAMEBUFFER_START`）的改动区域与像素。
   *
   * 返回像素为 RGB565、按行排列，长度等于 `width * height`；没有改动时返回
   * `undefined`。直接由 guest 写入显存而未经绘图槽时会由 `mr_drawBitmap`
   * / `DispUpEx` 标记整屏，覆盖这类路径。
   */
  takeFramebufferUpdate(): RealExtFramebufferUpdate | undefined {
    const dirty = this.#dirtyFramebuffer;
    if (dirty === undefined) return undefined;
    this.#dirtyFramebuffer = undefined;
    const width = dirty.x1 - dirty.x0 + 1;
    const height = dirty.y1 - dirty.y0 + 1;
    const pixels = new Uint16Array(width * height);
    const rowBytes = width * 2;
    for (let row = 0; row < height; row += 1) {
      const address =
        FRAMEBUFFER_START + ((dirty.y0 + row) * this.#width + dirty.x0) * 2;
      const bytes = this.readBytes(address >>> 0, rowBytes);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let column = 0; column < width; column += 1) {
        pixels[row * width + column] = view.getUint16(column * 2, true);
      }
    }
    return {
      x: dirty.x0,
      y: dirty.y0,
      width,
      height,
      pixels,
    };
  }

  /** 加载 `.ext` 镜像并调用其 `+8` 入口 `mr_c_function_load(code)`。 */
  loadExtension(input: MythroadExtensionInput, code: number): number {
    this.#assertUsable();
    if (this.#busy) {
      throw new RealExtError("真实 .ext 正在执行，不能嵌套加载", "PROTOCOL");
    }
    const bytes = this.#resolveExtensionImage(input);
    const allocation = this.#codeAllocator.allocate(bytes.length > 0 ? bytes.length : 1, "ext");
    this.cpu.writeMemory(allocation.start, bytes);
    // 真实固件在 _mr_TestCom1(800) 中把函数表指针写到扩展镜像 +0；
    // +4 的数据（仅用于向后兼容）由 _mr_c_function_new 写回 P。
    writeUint32(this.cpu, allocation.start, REAL_EXT_TABLE_BASE);
    this.#imageLoads += 1;
    this.#loadingImage = allocation.start;
    try {
      const returnValue = this.#runGuestCall({
        entry: (allocation.start + 8) >>> 0,
        args: [code >>> 0, 0, 0, 0],
      });
      this.#lastLoadedBase = allocation.start;
      this.#lastLoadedSize = bytes.length;
      return returnValue;
    } finally {
      this.#loadingImage = 0;
    }
  }

  /** 调用当前 `.ext` 的 helper（真实固件 `mr_c_function`）。 */
  callExtension(
    input: MythroadExtensionInput,
    code: number,
  ): MythroadExtensionCall {
    this.#assertUsable();
    if (this.#busy) {
      throw new RealExtError("真实 .ext 正在执行，不能嵌套调用", "PROTOCOL");
    }
    if (this.#mrCfunctionP === undefined || this.#mrHelper === undefined) {
      throw new RealExtError("尚未加载可调用的 .ext（缺少 mr_c_function_P）", "PROTOCOL");
    }
    const pointer =
      input.pointer !== undefined
        ? input.pointer >>> 0
        : this.#copyInputToScratch(input.bytes ?? new Uint8Array(0));
    const length = input.pointer !== undefined ? input.length : input.length;
    writeUint32(this.cpu, this.#outputPointerAddress, 0);
    writeUint32(this.cpu, this.#outputLengthAddress, 0);
    const r9 = this.readU32(this.#mrCfunctionP);
    const returnValue = this.#runGuestCall({
      entry: this.#mrHelper,
      args: [
        this.#mrCfunctionP,
        code >>> 0,
        pointer,
        length >>> 0,
      ],
      r9,
      stackArgs: [this.#outputPointerAddress, this.#outputLengthAddress],
    });
    const outputPointer = this.readU32(this.#outputPointerAddress);
    const outputLength = this.readU32(this.#outputLengthAddress);
    if (outputPointer === 0 || outputLength === 0) {
      return { output: new Uint8Array(0), returnValue };
    }
    if (outputLength > this.#maxOutputBytes) {
      throw new RealExtError(
        `扩展输出长度 ${outputLength} 超过上限 ${this.#maxOutputBytes}`,
        "PROTOCOL",
      );
    }
    return { output: this.readBytes(outputPointer, outputLength), returnValue };
  }

  /** 登记一段字符串字节到 guest 内存并返回 guest 指针（用于 `string.subV`）。 */
  register(bytes: Uint8Array): number {
    this.#assertUsable();
    const size = bytes.length === 0 ? 1 : bytes.length;
    if (this.#pointerBytesUsed + size > this.#maxPointerBytes) {
      throw new RealExtError("guest 字符串指针区超出上限", "HEAP");
    }
    const pointer = this.#malloc(size);
    if (bytes.length > 0) {
      this.cpu.writeMemory(pointer, bytes);
    }
    this.#pointerBytesUsed += size;
    this.#pointerAllocations.set(pointer, size);
    this.#pointerLengths.set(pointer, bytes.length);
    return pointer;
  }

  #registerWithPadding(bytes: Uint8Array, padding: number): number {
    this.#assertUsable();
    const contentSize = bytes.length === 0 ? 1 : bytes.length;
    const allocationSize = contentSize + padding;
    if (this.#pointerBytesUsed + allocationSize > this.#maxPointerBytes) {
      throw new RealExtError("guest 字符串指针区超出上限", "HEAP");
    }
    const pointer = this.#malloc(allocationSize);
    if (bytes.length > 0) {
      this.cpu.writeMemory(pointer, bytes);
    }
    if (padding > 0) {
      this.cpu.writeMemory((pointer + contentSize) >>> 0, new Uint8Array(padding));
    }
    this.#pointerBytesUsed += allocationSize;
    this.#pointerAllocations.set(pointer, allocationSize);
    this.#pointerLengths.set(pointer, bytes.length);
    return pointer;
  }

  /** 从 guest 指针读取字节（供 Lua 固件解析表参数、或测试读取）。 */
  resolve(pointer: number, length?: number): Uint8Array | undefined {
    if (pointer === 0) return undefined;
    const effectiveLength = length ?? this.#pointerLengths.get(pointer >>> 0);
    if (effectiveLength === undefined) return undefined;
    try {
      return this.readBytes(pointer, effectiveLength);
    } catch {
      return undefined;
    }
  }

  /** 触发到期的扩展定时器（调用 helper code 2）。 */
  pollTimer(now: number = this.#clock()): boolean {
    if (!this.#timerRunning || this.#timerDueAt === undefined) return false;
    if (now < this.#timerDueAt) return false;
    this.#timerRunning = false;
    this.#timerDueAt = undefined;
    if (this.#timerFunction !== undefined) {
      this.#runGuestCall({ entry: this.#timerFunction, args: [] });
      return true;
    }
    if (this.#mrCfunctionP === undefined || this.#mrHelper === undefined) return false;
    this.callExtension({ bytes: new Uint8Array(0), length: 0 }, 2);
    return true;
  }

  /**
   * 向扩展派发一条真实事件（Mythroad `mr_c_event_st`）。
   *
   * 未注册 `_mr_TestCom(2, fn)` 时走 `.ext` helper 的 code=1 事件通道；
   * 注册了事件函数时按真实固件行为直接调用该函数。未加载扩展返回 null。
   */
  dispatchEvent(
    type: number,
    param0: number,
    param1: number,
  ): MythroadExtensionCall | null {
    this.#assertUsable();
    if (this.#eventFunction !== undefined) {
      const result = this.#runGuestCall({
        entry: this.#eventFunction,
        args: [type >>> 0, param0 >>> 0, param1 >>> 0],
      });
      return { output: new Uint8Array(0), returnValue: result };
    }
    if (!this.hasActiveExtension) return null;
    const bytes = new Uint8Array(20);
    const view = new DataView(bytes.buffer);
    view.setInt32(0, type | 0, true);
    view.setInt32(4, param0 | 0, true);
    view.setInt32(8, param1 | 0, true);
    return this.callExtension({ bytes, length: bytes.length }, 1);
  }

  /** 暂停/恢复时平移扩展定时器到期时刻，避免暂停后立即补发。 */
  shiftTimer(deltaMs: number): void {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0) return;
    if (this.#timerRunning && this.#timerDueAt !== undefined) {
      this.#timerDueAt += deltaMs;
    }
  }

  /** 停止扩展定时器（会话 stop / dispose）。 */
  stopTimer(): void {
    this.#timerRunning = false;
    this.#timerDueAt = undefined;
  }

  readU32(address: number): number {
    try {
      return readUint32(this.cpu, address >>> 0);
    } catch (error) {
      throw this.#memoryError("readU32", address, 4, error);
    }
  }

  writeU32(address: number, value: number): void {
    try {
      writeUint32(this.cpu, address >>> 0, value >>> 0);
    } catch (error) {
      throw this.#memoryError("writeU32", address, 4, error);
    }
  }

  readBytes(address: number, length: number): Uint8Array {
    if (!Number.isInteger(length) || length < 0 || length > MAX_COPY_BYTES) {
      throw new RealExtError(`读取长度非法：${String(length)}`, "PROTOCOL");
    }
    if (length === 0) return new Uint8Array(0);
    const start = address >>> 0;
    if (start + length > 0x1_0000_0000) {
      throw new RealExtError("guest 读取越过 32 位地址空间", "GUEST_FAULT");
    }
    try {
      return this.cpu.readMemory(start, length);
    } catch (error) {
      throw this.#memoryError("readMemory", start, length, error);
    }
  }

  writeBytes(address: number, bytes: Uint8Array): void {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError("writeBytes 需要 Uint8Array");
    }
    if (bytes.length === 0) return;
    if (bytes.length > MAX_COPY_BYTES) {
      throw new RealExtError("guest 写入超过上限", "PROTOCOL");
    }
    const start = address >>> 0;
    if (start + bytes.length > 0x1_0000_0000) {
      throw new RealExtError("guest 写入越过 32 位地址空间", "GUEST_FAULT");
    }
    try {
      this.cpu.writeMemory(start, bytes);
    } catch (error) {
      throw this.#memoryError("writeMemory", start, bytes.length, error);
    }
  }

  readCString(address: number): string {
    if (address === 0) {
      throw new RealExtError("读取空指针 C 字符串", "GUEST_FAULT");
    }
    let result = "";
    let offset = 0;
    while (offset < MAX_CSTRING_BYTES) {
      const chunkSize = Math.min(256, MAX_CSTRING_BYTES - offset);
      const chunk = this.readBytes((address + offset) >>> 0, chunkSize);
      const nul = chunk.indexOf(0);
      if (nul >= 0) {
        return result + bytesToLuaString(chunk.subarray(0, nul));
      }
      result += bytesToLuaString(chunk);
      offset += chunk.length;
    }
    throw new RealExtError("C 字符串超过长度上限", "PROTOCOL");
  }

  writeCString(address: number, text: string): void {
    const bytes = luaStringToBytes(text);
    const terminated = new Uint8Array(bytes.length + 1);
    terminated.set(bytes);
    this.writeBytes(address, terminated);
  }

  close(): void {
    if (this.#closed) return;
    if (this.#busy) {
      throw new RealExtError("真实 .ext 正在执行，不能关闭运行时", "PROTOCOL");
    }
    this.#closed = true;
    for (const hook of this.#hooks.splice(0)) {
      try {
        hook.remove();
      } catch {
        // 关闭期忽略钩子移除失败
      }
    }
    this.cpu.close();
  }

  #initialize(): void {
    this.#scratchSize = this.#maxInputBytes;
    this.#scratchAddress = this.#malloc(this.#scratchSize);
    this.#outputPointerAddress = this.#malloc(4);
    this.#outputLengthAddress = this.#malloc(4);
    this.#pathOutputBuffer = this.#malloc(PATH_OUTPUT_BUFFER_BYTES);
    this.#registerDefaultHandlers();
    this.#installTable();
    this.#installHooks();
  }

  #installHooks(): void {
    this.#hooks.push(
      this.cpu.hookCode(
        (address) => this.#handleTableCall(address),
        { begin: REAL_EXT_STUB_BASE, end: REAL_EXT_STUB_END },
      ),
    );
  }

  #installTable(): void {
    const table = new Uint8Array(REAL_EXT_TABLE_BYTES);
    const view = new DataView(table.buffer);

    const allocate = (bytes: number): number => this.#malloc(bytes);
    const allocateVariable = (slot: number, value: number): number => {
      const address = allocate(4);
      writeUint32(this.cpu, address, value);
      this.#dataSlots.set(slot, address);
      view.setUint32(slot * 4, address, true);
      return address;
    };
    const allocateFixedString = (slot: number, text: string): number => {
      const address = allocate(FILENAME_SIZE);
      const bytes = luaStringToBytes(text);
      const buffer = new Uint8Array(FILENAME_SIZE);
      buffer.set(bytes.subarray(0, FILENAME_SIZE - 1));
      this.cpu.writeMemory(address, buffer);
      this.#dataSlots.set(slot, address);
      view.setUint32(slot * 4, address, true);
      return address;
    };
    const allocateData = (slot: number, bytes: number): number => {
      const address = allocate(bytes);
      this.#dataSlots.set(slot, address);
      view.setUint32(slot * 4, address, true);
      return address;
    };

    const internalTable = allocateData(23, 78 * 4);
    allocateData(24, 4 * 4);

    // _mr_c_internal_table：真实固件通过该表暴露若干宿主全局变量与回调。
    // 这里至少填充数据项；Lua C API 等函数项在对应能力接入后再填。
    const allocateInternalVariable = (entry: number, value: number): number => {
      const address = allocate(4);
      writeUint32(this.cpu, address, value);
      writeUint32(this.cpu, internalTable + entry * 4, address);
      return address;
    };
    const m0Files = allocate(26 * 4);
    writeUint32(this.cpu, internalTable, m0Files);
    // vm_state：真实固件是 mrp_State*，当前由宿主 Lua 固件以 JS 实现；
    // 先提供一个非空占位，供 Guest 做空指针判断时通过。
    const vmStateDummy = allocate(0x40);
    allocateInternalVariable(1, vmStateDummy);
    allocateInternalVariable(2, 1); // mr_state = MR_STATE_RUN
    allocateInternalVariable(3, 0); // bi
    allocateInternalVariable(4, 0); // mr_timer_p
    allocateInternalVariable(5, 0); // mr_timer_state
    allocateInternalVariable(6, 0); // mr_timer_run_without_pause
    allocateInternalVariable(7, 0); // mr_gzInBuf
    allocateInternalVariable(8, 0); // mr_gzOutBuf
    allocateInternalVariable(9, 0); // LG_gzinptr
    allocateInternalVariable(10, 0); // LG_gzoutcnt
    allocateInternalVariable(11, 0); // mr_sms_cfg_need_save
    allocateVariable(91, FRAMEBUFFER_START);
    allocateVariable(92, this.#width);
    allocateVariable(93, this.#height);
    allocateVariable(94, 16);

    const bitmap = allocateData(95, (BITMAPMAX + 1) * BITMAP_STRUCT_SIZE);
    this.cpu.writeMemory(bitmap + BITMAPMAX * BITMAP_STRUCT_SIZE, (() => {
      const entry = new Uint8Array(BITMAP_STRUCT_SIZE);
      const entryView = new DataView(entry.buffer);
      entryView.setUint16(0, this.#width, true);
      entryView.setUint16(2, this.#height, true);
      entryView.setUint32(4, this.#width * this.#height * 2, true);
      entryView.setUint32(8, 0, true); // MR_SCREEN_FIRST_BUF
      entryView.setUint32(12, FRAMEBUFFER_START, true);
      return entry;
    })());
    allocateData(96, TILEMAX * TILE_STRUCT_SIZE);
    allocateData(97, TILEMAX * 4);
    allocateData(98, SOUNDMAX * SOUND_STRUCT_SIZE);
    allocateData(99, SPRITEMAX * SPRITE_STRUCT_SIZE);

    allocateFixedString(100, this.#packFilename);
    allocateFixedString(101, this.#startFilename);
    allocateFixedString(102, "");
    allocateFixedString(103, "");
    allocateVariable(104, 0);
    allocateVariable(105, 0);
    allocateVariable(106, 0);
    allocateVariable(107, 0);
    allocateVariable(108, EXT_MEMORY_START);
    allocateVariable(109, EXT_MEMORY_SIZE);
    allocateVariable(110, EXT_MEMORY_END);
    const memLeft = allocateVariable(111, EXT_MEMORY_SIZE);
    allocateData(112, SMS_CFG_SIZE);
    const memMin = allocateVariable(135, EXT_MEMORY_SIZE);
    const memTop = allocateVariable(136, 0);
    allocateFixedString(138, this.#parameter);
    allocateVariable(139, 0);
    allocateVariable(140, 0);
    allocateVariable(142, 0);
    allocateVariable(143, 0);
    allocateFixedString(144, this.#entry);
    allocateData(146, 8);

    // 按参考固件 `_mr_mem_init` 初始化扩展内存管理器：首个空闲块位于
    // EXT_MEMORY_START，`next` / `len` 均记录整块长度；head 结构（slot 146）
    // 保持 next=0、len=0，表示链表首节点就是基址块。
    writeUint32(this.cpu, EXT_MEMORY_START, EXT_MEMORY_SIZE);
    writeUint32(this.cpu, (EXT_MEMORY_START + 4) >>> 0, EXT_MEMORY_SIZE);
    writeUint32(this.cpu, memLeft, EXT_MEMORY_SIZE);
    writeUint32(this.cpu, memMin, EXT_MEMORY_SIZE);
    writeUint32(this.cpu, memTop, 0);

    for (let slot = 0; slot < REAL_EXT_TABLE_SLOTS; slot += 1) {
      if (DATA_SLOTS.has(slot)) continue;
      if (NULL_SLOTS.has(slot)) {
        view.setUint32(slot * 4, 0, true);
      } else {
        view.setUint32(slot * 4, (REAL_EXT_STUB_BASE + slot * 4) >>> 0, true);
      }
    }
    this.cpu.writeMemory(REAL_EXT_TABLE_BASE, table);
  }

  #handleTableCall(address: number): void {
    const normalized = normalizeCodeAddress(address);
    const offset = normalized - REAL_EXT_STUB_BASE;
    if (offset < 0 || offset >= REAL_EXT_TABLE_BYTES || offset % 4 !== 0) {
      throw new RealExtError(
        `执行了函数桩区中的非法地址 0x${normalized.toString(16)}`,
        "INVALID_TABLE_CALL",
      );
    }
    const slot = offset / 4;
    if (DATA_SLOTS.has(slot)) {
      throw new RealExtError(
        `把数据槽 ${slot} 当作函数调用了（0x${normalized.toString(16)}）`,
        "INVALID_TABLE_CALL",
        { slot },
      );
    }
    if (NULL_SLOTS.has(slot)) {
      throw new RealExtError(`调用了空函数槽 ${slot}`, "NULL_SLOT", { slot });
    }
    const handler = this.#handlers.get(slot);
    if (handler === undefined) {
      throw new RealExtUnsupportedSlotError(slot);
    }
    const context = new RealSlotContext(this, slot);
    const result = handler({ context });
    const returnAddress = context.lr;
    if (this.#onSlotCall !== undefined) {
      try {
        const stackArgs = this.#readStackArgs(context.sp);
        this.#onSlotCall({
          slot,
          args: [context.r0, context.r1, context.r2, context.r3],
          ...(stackArgs !== undefined ? { stackArgs } : {}),
          lr: context.lr,
          result,
        });
      } catch (error) {
        // 诊断回调异常不应影响 Guest，但需保留到控制台。
        console.error("真实扩展槽位回调抛出异常：", error);
      }
    }
    if (result !== undefined) {
      this.cpu.writeRegister("r0", result >>> 0);
    }
    this.cpu.writeRegister("pc", returnAddress);
  }

  /** 读取调用现场栈上的前若干参数；栈越界时返回 undefined。 */
  #readStackArgs(sp: number): number[] | undefined {
    const byteLength = REAL_SLOT_STACK_ARG_COUNT * 4;
    try {
      const bytes = this.cpu.readMemory(sp, byteLength);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const args: number[] = [];
      for (let index = 0; index < REAL_SLOT_STACK_ARG_COUNT; index += 1) {
        args.push(view.getUint32(index * 4, true));
      }
      return args;
    } catch {
      return undefined;
    }
  }

  #runGuestCall(spec: {
    readonly entry: number;
    readonly args?: readonly number[];
    readonly r9?: number;
    readonly stackArgs?: readonly number[];
  }): number {
    if (this.#busy) {
      throw new RealExtError("真实 .ext 正在执行，不能嵌套运行", "PROTOCOL");
    }
    this.#busy = true;
    const saved = new Map<string, number>();
    for (const register of SAVED_REGISTERS) {
      saved.set(register, this.cpu.readRegister(register));
    }
    try {
      const stackArgs = spec.stackArgs ?? [];
      const sp = (STACK_TOP - stackArgs.length * 4) & ~7;
      for (let index = 0; index < stackArgs.length; index += 1) {
        writeUint32(this.cpu, (sp + index * 4) >>> 0, stackArgs[index]!);
      }
      for (let index = 0; index < ARGUMENT_REGISTERS.length; index += 1) {
        this.cpu.writeRegister(ARGUMENT_REGISTERS[index]!, (spec.args?.[index] ?? 0) >>> 0);
      }
      this.cpu.writeRegister("sp", sp >>> 0);
      this.cpu.writeRegister("lr", SENTINEL_ADDRESS);
      this.cpu.writeRegister("r9", (spec.r9 ?? 0) >>> 0);
      this.#guestCalls += 1;
      let run;
      try {
        run = this.cpu.emuStart(spec.entry >>> 0, {
          until: SENTINEL_STOP_ADDRESS,
          instructionBudget: this.#instructionBudget,
        });
      } catch (error) {
        throw this.#guestError(error, this.#captureSnapshotSafe());
      }
      if (run.reason === "budget") {
        const snapshot = this.#captureSnapshotSafe();
        throw new RealExtBudgetError(run.pc, snapshot);
      }
      if (run.reason === "stopped" && !this.#exited) {
        throw new RealExtError(
          `真实 .ext 在 PC=0x${run.pc.toString(16)} 被停止`,
          "GUEST_FAULT",
        );
      }
      return this.cpu.readRegister("r0");
    } finally {
      for (const register of SAVED_REGISTERS) {
        this.cpu.writeRegister(register, saved.get(register)!);
      }
      this.#busy = false;
    }
  }

  #guestError(error: unknown, snapshot?: RegisterSnapshot): RealExtError {
    const faultPc = snapshot?.pc;
    if (error instanceof RealExtError) {
      if (error.snapshot === undefined) error.snapshot = snapshot;
      return error;
    }
    const suffix =
      faultPc === undefined ? "" : `（PC=0x${(faultPc >>> 0).toString(16)}）`;
    if (error instanceof UnicornError) {
      return new RealExtError(
        `真实 .ext 执行失败：${error.message}${suffix}`,
        "GUEST_FAULT",
        { cause: error, snapshot },
      );
    }
    return new RealExtError(
      `真实 .ext 执行失败：${error instanceof Error ? error.message : String(error)}${suffix}`,
      "GUEST_FAULT",
      { cause: error, snapshot },
    );
  }

  #captureSnapshotSafe(): RegisterSnapshot | undefined {
    try {
      return captureRegisterSnapshot(this.cpu);
    } catch {
      return undefined;
    }
  }

  #memoryError(
    operation: string,
    address: number,
    length: number,
    cause: unknown,
  ): RealExtError {
    const message = cause instanceof Error ? cause.message : String(cause);
    return new RealExtError(
      `${operation} 访问 guest 内存失败（0x${(address >>> 0).toString(16)}, ${length} 字节）：${message}`,
      "GUEST_FAULT",
      { cause },
    );
  }

  #resolveExtensionImage(input: MythroadExtensionInput): Uint8Array {
    if (input.pointer !== undefined && input.length > 0) {
      if (input.length > MAX_IMAGE_BYTES) {
        throw new RealExtError(
          `扩展镜像 ${input.length} 字节超过代码区上限 ${MAX_IMAGE_BYTES}`,
          "IMAGE",
        );
      }
      try {
        const bytes = this.readBytes(input.pointer, input.length);
        if (bytes.length > 0) return bytes;
      } catch {
        // 指针不可读时回退到调用方提供的字节
      }
    }
    if (input.bytes !== undefined) {
      if (input.bytes.length > MAX_IMAGE_BYTES) {
        throw new RealExtError(
          `扩展镜像 ${input.bytes.length} 字节超过代码区上限 ${MAX_IMAGE_BYTES}`,
          "IMAGE",
        );
      }
      return new Uint8Array(input.bytes);
    }
    if (input.length === 0) return new Uint8Array(0);
    throw new RealExtError("扩展镜像既无指针也无字节", "IMAGE");
  }

  #copyInputToScratch(bytes: Uint8Array): number {
    if (bytes.length > this.#scratchSize) {
      throw new RealExtError(
        `扩展输入 ${bytes.length} 字节超过上限 ${this.#scratchSize}`,
        "PROTOCOL",
      );
    }
    if (bytes.length > 0) {
      this.cpu.writeMemory(this.#scratchAddress, bytes);
    }
    return this.#scratchAddress;
  }

  #malloc(size: number): number {
    try {
      const pointer = this.#heap.malloc(size);
      if (pointer === 0 && size > 0) {
        throw new RealExtError(`guest 堆分配失败（${size} 字节）`, "HEAP");
      }
      return pointer;
    } catch (error) {
      if (error instanceof RealExtError) throw error;
      if (error instanceof HeapError) {
        throw new RealExtError(`guest 堆分配失败：${error.message}`, "HEAP", {
          cause: error,
        });
      }
      throw error;
    }
  }

  #free(pointer: number): void {
    if (pointer === 0) return;
    const registeredSize = this.#pointerAllocations.get(pointer >>> 0);
    if (registeredSize !== undefined) {
      this.#pointerAllocations.delete(pointer >>> 0);
      this.#pointerLengths.delete(pointer >>> 0);
      this.#pointerBytesUsed = Math.max(0, this.#pointerBytesUsed - registeredSize);
    }
    try {
      this.#heap.free(pointer);
    } catch (error) {
      if (error instanceof HeapError) {
        // 真实固件 mr_free 只检查指针落在堆范围内，并不校验是否为分配起点；
        // MRC 库会释放缓冲区尾部等内部指针。这里忽略这类非法释放，避免
        // 宿主侧分配器抛错中断 Guest。
        return;
      }
      throw error;
    }
  }

  #registerSlot(slot: number, handler: RealSlotHandler): void {
    if (DATA_SLOTS.has(slot) || NULL_SLOTS.has(slot)) {
      throw new Error(`槽位 ${slot} 不是函数槽`);
    }
    this.#handlers.set(slot, handler);
  }

  #assertUsable(): void {
    if (this.#closed) {
      throw new RealExtError("真实 .ext 运行时已关闭", "CLOSED");
    }
  }

  #registerDefaultHandlers(): void {
    this.#registerSlot(0, (call) => this.#malloc(call.context.arg(0) >>> 0));
    this.#registerSlot(1, (call) => {
      this.#free(call.context.arg(0));
    });
    this.#registerSlot(2, (call) => this.#realloc(call.context.arg(0), call.context.arg(1), call.context.arg(2)));
    this.#registerSlot(3, (call) => this.#copyMemory(call.context));
    this.#registerSlot(4, (call) => this.#copyMemory(call.context));
    this.#registerSlot(5, (call) => this.#strcpy(call.context));
    this.#registerSlot(6, (call) => this.#strncpy(call.context));
    this.#registerSlot(7, (call) => this.#strcat(call.context));
    this.#registerSlot(8, (call) => this.#strncat(call.context));
    this.#registerSlot(9, (call) => this.#memcmp(call.context));
    this.#registerSlot(10, (call) => this.#strcmp(call.context));
    this.#registerSlot(11, (call) => this.#strncmp(call.context));
    this.#registerSlot(12, (call) => this.#strcmp(call.context));
    this.#registerSlot(13, (call) => this.#memchr(call.context));
    this.#registerSlot(14, (call) => this.#memset(call.context));
    this.#registerSlot(15, (call) => this.contextString(call.context, 0).length);
    this.#registerSlot(16, (call) => this.#strstr(call.context));
    this.#registerSlot(17, (call) => this.#sprintf(call.context));
    this.#registerSlot(18, (call) => parseIntPrefix(this.contextString(call.context, 0), false));
    this.#registerSlot(19, (call) => this.#strtoul(call.context));
    this.#registerSlot(20, () => this.#nextRandom() & 0x7fffffff);
    this.#registerSlot(22, (call) => {
      void call;
      this.#exited = true;
      this.cpu.emuStop();
      return 0;
    });
    this.#registerSlot(25, (call) => this.#cFunctionNew(call.context));
    this.#registerSlot(26, (call) => {
      this.#printf(call.context, 0, 1);
    });
    this.#registerSlot(27, (call) => {
      const context = call.context;
      const memBase = context.arg(0);
      const memLen = context.arg(1);
      if (memBase !== 0) context.writeU32(memBase, EXT_MEMORY_START);
      if (memLen !== 0) context.writeU32(memLen, EXT_MEMORY_SIZE);
      return 0;
    });
    this.#registerSlot(28, () => 0);
    this.#registerSlot(29, (call) => {
      this.#mrDrawBitmap(call.context);
    });
    this.#registerSlot(30, (call) => this.#getCharBitmap(call.context));
    this.#registerSlot(31, (call) => {
      this.#timerIntervalMs = call.context.arg(0) & 0xffff;
      this.#timerDueAt = this.#clock() + this.#timerIntervalMs;
      this.#timerRunning = true;
      return 0;
    });
    this.#registerSlot(32, () => {
      this.#timerRunning = false;
      this.#timerDueAt = undefined;
      return 0;
    });
    this.#registerSlot(33, () => this.#clock() >>> 0);
    this.#registerSlot(34, (call) => this.#getDatetime(call.context));
    this.#registerSlot(35, (call) => this.#getUserInfo(call.context));
    this.#registerSlot(36, () => 0);
    this.#registerSlot(37, () => 0);
    this.#registerSlot(38, (call) => this.#platEx(call.context));
    this.#registerSlot(39, () => 0);
    this.#registerSlot(40, (call) => this.#fileOpen(call.context));
    this.#registerSlot(41, (call) => this.#fileClose(call.context));
    this.#registerSlot(42, (call) => this.#fileInfo(call.context));
    this.#registerSlot(43, (call) => this.#fileWrite(call.context));
    this.#registerSlot(44, (call) => this.#fileRead(call.context));
    this.#registerSlot(45, (call) => this.#fileSeek(call.context));
    this.#registerSlot(46, (call) => this.#fileGetLen(call.context));
    this.#registerSlot(47, (call) => this.#fileRemove(call.context));
    this.#registerSlot(48, (call) => this.#fileRename(call.context));
    this.#registerSlot(49, () => 0);
    this.#registerSlot(50, () => 0);
    // 目录枚举、菜单 / 对话框 / 输入框等宿主 UI 与网络能力尚未完整接入；
    // 这里先按参考固件返回失败 / 忽略，避免启动阶段因未登记槽而直接崩溃。
    this.#registerSlot(51, () => -1);
    this.#registerSlot(52, () => -1);
    this.#registerSlot(53, () => 0);
    this.#registerSlot(54, () => {
      this.#exited = true;
      this.cpu.emuStop();
      return 0;
    });
    this.#registerSlot(55, (call) =>
      this.#callAudioPort(() => this.#audio?.startShake?.(call.context.arg(0) | 0)),
    );
    this.#registerSlot(56, () =>
      this.#callAudioPort(() => this.#audio?.stopShake?.()),
    );
    this.#registerSlot(57, (call) => this.#playSoundSlot(call.context));
    this.#registerSlot(58, (call) =>
      this.#callAudioPort(() =>
        this.#audio?.stopSound?.(call.context.arg(0) | 0),
      ),
    );
    this.#registerSlot(59, () => 0);
    this.#registerSlot(60, () => 0);
    this.#registerSlot(61, () => 0);
    this.#registerSlot(62, () => 0);
    this.#registerSlot(63, () => -1);
    this.#registerSlot(64, () => -1);
    this.#registerSlot(65, () => 1);
    this.#registerSlot(67, () => 1);
    this.#registerSlot(68, () => 1);
    this.#registerSlot(69, () => -1);
    this.#registerSlot(70, () => 0);
    this.#registerSlot(71, () => 0);
    this.#registerSlot(72, () => -1);
    this.#registerSlot(73, () => 0);
    this.#registerSlot(74, () => 0);
    this.#registerSlot(75, () => -1);
    this.#registerSlot(76, () => 0);
    this.#registerSlot(77, () => 0);
    this.#registerSlot(78, () => 1);
    this.#registerSlot(79, () => 1);
    this.#registerSlot(80, (call) => this.#getScreenInfo(call.context));
    // 离线环境没有真实网络：短信 / 拨号与网络初始化假装成功，让依赖它们才能继续的
    // 应用（例如幻想三国的拨号流程）越过提示，而不是停在“拨号失败”。
    this.#registerSlot(81, () => 0);
    this.#registerSlot(82, () => 0);
    this.#registerSlot(83, () => 0);
    this.#registerSlot(84, () => 1);
    this.#registerSlot(85, () => 0);
    this.#registerSlot(86, () => 0);
    this.#registerSlot(87, () => 0);
    this.#registerSlot(88, () => 0);
    this.#registerSlot(89, (call) => call.context.arg(2) | 0);
    this.#registerSlot(90, (call) => call.context.arg(2) | 0);
    this.#registerSlot(113, (call) => this.#md5InitSlot(call.context));
    this.#registerSlot(114, (call) => this.#md5AppendSlot(call.context));
    this.#registerSlot(115, (call) => this.#md5FinishSlot(call.context));
    this.#registerSlot(118, (call) => this.#dispUpEx(call.context));
    this.#registerSlot(119, (call) => this.#drawPointSlot(call.context));
    this.#registerSlot(120, (call) => this.#drawBitmapSlot(call.context));
    this.#registerSlot(121, (call) => this.#drawBitmapExSlot(call.context));
    this.#registerSlot(122, (call) => this.#drawRectSlot(call.context));
    this.#registerSlot(123, (call) => this.#drawTextSlot(call.context));
    this.#registerSlot(124, (call) => this.#bitmapCheckSlot(call.context));
    this.#registerSlot(125, (call) => this.#readFile(call.context));
    this.#registerSlot(126, (call) => this.#wideStringLength(call.context));
    this.#registerSlot(127, () => 0);
    this.#registerSlot(128, (call) => this.#drawTextExSlot(call.context));
    this.#registerSlot(129, (call) => this.#effectSetCon(call.context));
    this.#registerSlot(130, (call) => this.#testCom(call.context));
    this.#registerSlot(131, (call) => this.#testCom1(call.context));
    this.#registerSlot(133, (call) => {
      const left = call.context.arg(0) | 0;
      const right = call.context.arg(1) | 0;
      if (right === 0) throw new RealExtError("guest 除法除数为 0", "GUEST_FAULT");
      return (left / right) | 0;
    });
    this.#registerSlot(134, (call) => {
      const right = call.context.arg(1) | 0;
      if (right === 0) throw new RealExtError("guest 取模除数为 0", "GUEST_FAULT");
      return ((call.context.arg(0) | 0) % right) | 0;
    });
    this.#registerSlot(145, () => undefined);
    this.#registerSlot(147, () => undefined);
    this.#registerSlot(148, () => undefined);
  }

  contextString(context: RealSlotContext, index: number): string {
    return this.readCString(context.arg(index));
  }

  #copyMemory(context: RealSlotContext): number {
    const destination = context.arg(0);
    const source = context.arg(1);
    const length = context.arg(2);
    const bytes = context.readBytes(source, length);
    context.writeBytes(destination, bytes);
    return destination;
  }

  #realloc(pointer: number, oldLength: number, newLength: number): number {
    const nextLength = newLength >>> 0;
    if (pointer === 0) return this.#malloc(nextLength);
    if (nextLength === 0) {
      this.#free(pointer);
      return 0;
    }
    const info = this.#heap.blockInfo(pointer);
    if (info === undefined) {
      throw new RealExtError(`realloc 收到无效指针 0x${(pointer >>> 0).toString(16)}`, "HEAP");
    }
    const copyLength = Math.min(info.payloadSize, oldLength >>> 0, nextLength);
    const next = this.#malloc(nextLength);
    if (copyLength > 0) {
      this.cpu.writeMemory(next, this.cpu.readMemory(pointer, copyLength));
    }
    this.#free(pointer);
    return next;
  }

  #strcpy(context: RealSlotContext): number {
    const destination = context.arg(0);
    context.writeCString(destination, this.readCString(context.arg(1)));
    return destination;
  }

  #strncpy(context: RealSlotContext): number {
    const destination = context.arg(0);
    const source = context.arg(1);
    const length = context.arg(2) >>> 0;
    const sourceBytes = new Uint8Array(length);
    if (length > 0) {
      const input = context.readBytes(source, length);
      const nul = input.indexOf(0);
      sourceBytes.set(nul < 0 ? input : input.subarray(0, nul));
    }
    context.writeBytes(destination, sourceBytes);
    return destination;
  }

  #strcat(context: RealSlotContext): number {
    const destination = context.arg(0);
    const source = this.readCString(context.arg(1));
    const existing = this.readCString(destination);
    this.writeCString(destination, existing + source);
    return destination;
  }

  #strncat(context: RealSlotContext): number {
    const destination = context.arg(0);
    const source = context.arg(1);
    const limit = context.arg(2) >>> 0;
    const existing = this.readCString(destination);
    const bytes = luaStringToBytes(this.readCString(source)).subarray(0, limit);
    this.writeCString(destination, existing + bytesToLuaString(bytes));
    return destination;
  }

  #memcmp(context: RealSlotContext): number {
    const left = context.readBytes(context.arg(0), context.arg(2) >>> 0);
    const right = context.readBytes(context.arg(1), context.arg(2) >>> 0);
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) {
        return (left[index]! - right[index]!) | 0;
      }
    }
    return 0;
  }

  #strcmp(context: RealSlotContext): number {
    const left = luaStringToBytes(this.readCString(context.arg(0)));
    const right = luaStringToBytes(this.readCString(context.arg(1)));
    return compareBytes(left, right);
  }

  #strncmp(context: RealSlotContext): number {
    const limit = context.arg(2) >>> 0;
    const left = luaStringToBytes(this.readCString(context.arg(0))).subarray(0, limit);
    const right = luaStringToBytes(this.readCString(context.arg(1))).subarray(0, limit);
    return compareBytes(left, right);
  }

  #memchr(context: RealSlotContext): number {
    const address = context.arg(0);
    const value = context.arg(1) & 0xff;
    const bytes = context.readBytes(address, context.arg(2) >>> 0);
    const index = bytes.indexOf(value);
    return index < 0 ? 0 : (address + index) >>> 0;
  }

  #memset(context: RealSlotContext): number {
    const destination = context.arg(0);
    const value = context.arg(1) & 0xff;
    const length = context.arg(2) >>> 0;
    if (length > MAX_COPY_BYTES) {
      throw new RealExtError("memset 长度超过上限", "PROTOCOL");
    }
    const bytes = new Uint8Array(length);
    bytes.fill(value);
    context.writeBytes(destination, bytes);
    return destination;
  }

  #strstr(context: RealSlotContext): number {
    const haystack = context.arg(0);
    const haystackText = this.readCString(haystack);
    const needle = this.readCString(context.arg(1));
    const index = haystackText.indexOf(needle);
    return index < 0 ? 0 : (haystack + index) >>> 0;
  }

  #sprintf(context: RealSlotContext): number {
    const destination = context.arg(0);
    const text = this.#format(context, 1, 2);
    this.writeCString(destination, text);
    return luaStringToBytes(text).length;
  }

  #printf(context: RealSlotContext, formatIndex: number, firstValueIndex: number): void {
    const text = this.#format(context, formatIndex, firstValueIndex);
    this.#printed.push(text);
    this.#printedChars += text.length;
    while (this.#printed.length > 1 && this.#printedChars > this.#maxPrintChars) {
      const removed = this.#printed.shift();
      this.#printedChars -= removed?.length ?? 0;
    }
    this.#onPrint?.(text);
  }

  #format(context: RealSlotContext, formatIndex: number, firstValueIndex: number): string {
    const format = this.readCString(context.arg(formatIndex));
    let output = "";
    let valueIndex = firstValueIndex;
    for (let index = 0; index < format.length; index += 1) {
      const character = format[index]!;
      if (character !== "%") {
        output += character;
        continue;
      }
      index += 1;
      if (format[index] === "%") {
        output += "%";
        continue;
      }
      let spec = "";
      while (index < format.length && /[-+ #0\d.]/.test(format[index]!)) {
        spec += format[index];
        index += 1;
      }
      const kind = format[index];
      if (kind === undefined) {
        throw new RealExtError("printf 格式字符串不完整", "PROTOCOL");
      }
      const value = context.arg(valueIndex);
      valueIndex += 1;
      let text: string;
      switch (kind) {
        case "d":
        case "i":
        case "u":
        case "x":
        case "X":
        case "o": {
          const number = kind === "d" || kind === "i" ? value | 0 : value >>> 0;
          const base = kind === "x" || kind === "X" ? 16 : kind === "o" ? 8 : 10;
          text = number.toString(base);
          if (kind === "X") text = text.toUpperCase();
          break;
        }
        case "c":
          text = String.fromCharCode(value & 0xff);
          break;
        case "s":
          text = value === 0 ? "(null)" : this.readCString(value);
          break;
        case "p":
          text = `0x${(value >>> 0).toString(16).padStart(8, "0")}`;
          break;
        case "f":
        case "g": {
          const digits = /\.(\d+)/.exec(spec);
          const precision = digits === null ? 6 : Number.parseInt(digits[1]!, 10);
          text = (value | 0).toFixed(precision);
          spec = spec.replace(/\.\d+/, "");
          break;
        }
        default:
          throw new RealExtError(`printf 不支持的格式 '%${kind}'`, "PROTOCOL");
      }
      output += padFormat(text, spec, kind);
      if (output.length > MAX_FORMAT_OUTPUT) {
        throw new RealExtError("printf 输出超过上限", "PROTOCOL");
      }
    }
    return output;
  }

  #strtoul(context: RealSlotContext): number {
    const text = this.readCString(context.arg(0));
    const endPointer = context.arg(1);
    const baseArg = context.arg(2);
    let index = 0;
    while (index < text.length && /\s/.test(text[index]!)) index += 1;
    let negative = false;
    if (text[index] === "+" || text[index] === "-") {
      negative = text[index] === "-";
      index += 1;
    }
    let base = baseArg & 0xffff;
    if (base === 0) {
      if (text[index] === "0" && (text[index + 1] === "x" || text[index + 1] === "X")) {
        base = 16;
        index += 2;
      } else if (text[index] === "0") {
        base = 8;
      } else {
        base = 10;
      }
    } else if (base === 16 && text[index] === "0" && (text[index + 1] === "x" || text[index + 1] === "X")) {
      index += 2;
    }
    if (base < 2 || base > 36) {
      throw new RealExtError(`strtoul 基数非法：${base}`, "PROTOCOL");
    }
    let value = 0;
    let digits = 0;
    while (index < text.length) {
      const code = text.charCodeAt(index);
      const digit =
        code >= 48 && code <= 57
          ? code - 48
          : code >= 97 && code <= 122
            ? code - 87
            : code >= 65 && code <= 90
              ? code - 55
              : -1;
      if (digit < 0 || digit >= base) break;
      value = value * base + digit;
      index += 1;
      digits += 1;
    }
    if (digits === 0) {
      if (endPointer !== 0) this.writeU32(endPointer, context.arg(0));
      return 0;
    }
    if (endPointer !== 0) {
      this.writeU32(endPointer, (context.arg(0) + index) >>> 0);
    }
    return negative ? ((-value) >>> 0) : (value >>> 0);
  }

  #nextRandom(): number {
    this.#randState = (Math.imul(this.#randState, 1103515245) + 12345) & 0x7fff_ffff;
    return this.#randState;
  }

  #cFunctionNew(context: RealSlotContext): number {
    const helper = context.arg(0);
    const length = context.arg(1) >>> 0;
    if (this.#loadingImage === 0) {
      throw new RealExtError("_mr_c_function_new 只能在 .ext 加载期间调用", "PROTOCOL");
    }
    if (this.#mrCfunctionP !== undefined) {
      this.#free(this.#mrCfunctionP);
    }
    let pointer: number;
    try {
      pointer = this.#malloc(length);
    } catch {
      return 0xffff_ffff;
    }
    this.#mrCfunctionP = pointer;
    this.#mrHelper = helper >>> 0;
    // 参考实现：*((void**)(mr_load_c_function) - 1) = mr_c_function_P，
    // 即把 P 写回当前扩展镜像的 +4。
    writeUint32(this.cpu, (this.#loadingImage + 4) >>> 0, pointer);
    return 0;
  }

  #getCharBitmap(context: RealSlotContext): number {
    const character = context.arg(0) & 0xffff;
    const glyph = this.#glyphFor(character);
    if (context.arg(2) !== 0) this.writeU32(context.arg(2), glyph.width);
    if (context.arg(3) !== 0) this.writeU32(context.arg(3), glyph.height);
    if (this.#fontBitmapAddress === 0) {
      this.#fontBitmapAddress = this.#malloc(32);
    }
    this.writeBytes(this.#fontBitmapAddress, glyph.data);
    return this.#fontBitmapAddress;
  }

  /** 读取真实固件的 16x16 点阵字库（`system/gb16.uc2`，每字 32 字节）。 */
  #loadFontData(): Uint8Array | null {
    if (this.#fontData !== undefined) return this.#fontData;
    const data = this.#readFileData("system/gb16.uc2");
    this.#fontData = data === undefined ? null : data;
    return this.#fontData;
  }

  /**
   * 取一个字符的点阵与宽高。
   *
   * ASCII 按 8x16、其余按 16x16 处理；字库缺失或越界时返回全零的点阵，
   * 仍然保证返回位于 guest 内存中的可读缓冲区。字库文件没有随商业样本
   * 分发时，文字不会显示，但不会导致扩展崩溃。
   */
  #glyphFor(character: number): {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8Array;
  } {
    const cached = this.#glyphCache.get(character);
    if (cached !== undefined) return cached;
    if (this.#glyphProvider !== undefined) {
      try {
        const provided = this.#glyphProvider(character);
        if (provided !== undefined) {
          const width = Math.trunc(provided.width);
          const height = Math.trunc(provided.height);
          const bytesPerRow = (width + 7) >> 3;
          const needed = bytesPerRow * height;
          if (
            width > 0 &&
            height > 0 &&
            width <= 16 &&
            height <= 16 &&
            needed <= 32 &&
            provided.data.length >= needed
          ) {
            const data = new Uint8Array(32);
            data.set(provided.data.subarray(0, needed));
            const glyph = { width, height, data };
            this.#glyphCache.set(character, glyph);
            return glyph;
          }
        }
      } catch {
        // 宿主字形提供者异常时回退到包内字库，不能中断 Guest。
      }
    }
    const width = character < 0x80 ? 8 : 16;
    const data = new Uint8Array(32);
    const font = this.#loadFontData();
    if (font !== null) {
      const offset = character * 32;
      if (offset >= 0 && offset + 32 <= font.length) {
        data.set(font.subarray(offset, offset + 32));
      }
    }
    const glyph = { width, height: 16, data };
    this.#glyphCache.set(character, glyph);
    return glyph;
  }

  #readTextCodes(address: number, unicode: boolean): number[] {
    const codes: number[] = [];
    if (unicode) {
      for (let index = 0; index < 4096; index += 1) {
        const bytes = this.readBytes((address + index * 2) >>> 0, 2);
        const character = (bytes[0]! << 8) | bytes[1]!;
        if (character === 0) break;
        codes.push(character);
      }
      return codes;
    }
    const bytes = luaStringToBytes(this.readCString(address));
    let text: string;
    try {
      text = new TextDecoder("gbk").decode(bytes);
    } catch {
      text = bytesToLuaString(bytes);
    }
    for (const character of text) {
      if (codes.length >= 4096) break;
      codes.push(character.codePointAt(0)!);
    }
    return codes;
  }

  #drawGlyph(
    x: number,
    y: number,
    glyph: {
      readonly width: number;
      readonly height: number;
      readonly data: Uint8Array;
    },
    color: number,
    clip?: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number },
  ): void {
    const bytesPerRow = (glyph.width + 7) >> 3;
    for (let row = 0; row < glyph.height; row += 1) {
      const py = y + row;
      if (py < 0 || py >= this.#height) continue;
      if (clip !== undefined && (py < clip.top || py >= clip.bottom)) continue;
      for (let column = 0; column < glyph.width; column += 1) {
        const byte = glyph.data[row * bytesPerRow + (column >> 3)] ?? 0;
        if ((byte & (0x80 >> (column & 7))) === 0) continue;
        const px = x + column;
        if (px < 0 || px >= this.#width) continue;
        if (clip !== undefined && (px < clip.left || px >= clip.right)) continue;
        this.#writeFramebufferPixel(px, py, color);
      }
    }
  }

  #drawTextAt(
    address: number,
    x: number,
    y: number,
    color: number,
    unicode: boolean,
  ): number {
    const lineHeight = 16;
    let cursorX = x;
    let cursorY = y;
    let drawn = 0;
    for (const character of this.#readTextCodes(address, unicode)) {
      if (character === 0x0a || character === 0x0d) {
        cursorX = x;
        cursorY += lineHeight;
        continue;
      }
      const glyph = this.#glyphFor(character);
      this.#drawGlyph(cursorX, cursorY, glyph, color);
      cursorX += glyph.width;
      drawn += 1;
    }
    return drawn;
  }

  #drawRectSlot(context: RealSlotContext): void {
    const x = toInt16(context.arg(0));
    const y = toInt16(context.arg(1));
    const width = toInt16(context.arg(2));
    const height = toInt16(context.arg(3));
    const color = packRgb565(
      context.arg(4) & 0xff,
      context.arg(5) & 0xff,
      context.arg(6) & 0xff,
    );
    this.#fillFramebuffer(x, y, width, height, color);
  }

  #drawPointSlot(context: RealSlotContext): void {
    this.#writeFramebufferPixel(
      toInt16(context.arg(0)),
      toInt16(context.arg(1)),
      context.arg(2) & 0xffff,
    );
  }

  #mrDrawBitmap(context: RealSlotContext): void {
    const source = context.arg(0);
    const x = toInt16(context.arg(1));
    const y = toInt16(context.arg(2));
    const width = context.arg(3) & 0xffff;
    const height = context.arg(4) & 0xffff;
    if (source !== FRAMEBUFFER_START) {
      this.#blitBitmap(source, x, y, width, height, 2, 0, 0, 0, width);
    }
    // `_DispUpEx` 传入的是整屏缓冲；`mr_drawBitmap` 是宿主呈现边界，
    // 因此无论源缓冲是否就是显存，都标记整屏，覆盖 guest 直接写显存的路径。
    this.#markFramebufferRect(0, 0, this.#width, this.#height);
  }

  #dispUpEx(context: RealSlotContext): number {
    const x = toInt16(context.arg(0));
    const y = toInt16(context.arg(1));
    const width = context.arg(2) & 0xffff;
    const height = context.arg(3) & 0xffff;
    if (width > 0 && height > 0) {
      this.#markFramebufferRect(x, y, width, height);
    }
    return 0;
  }

  #drawBitmapSlot(context: RealSlotContext): void {
    this.#blitBitmap(
      context.arg(0),
      toInt16(context.arg(1)),
      toInt16(context.arg(2)),
      context.arg(3) & 0xffff,
      context.arg(4) & 0xffff,
      context.arg(5) & 0xffff,
      context.arg(6) & 0xffff,
      toInt16(context.arg(7)),
      toInt16(context.arg(8)),
      toInt16(context.arg(9)),
    );
  }

  #drawBitmapExSlot(context: RealSlotContext): void {
    const source = this.#readBitmapDrawStruct(context.arg(0));
    const destination = this.#readBitmapDrawStruct(context.arg(1));
    const width = context.arg(2) & 0xffff;
    const height = context.arg(3) & 0xffff;
    const transform = this.#readTransMatrix(context.arg(4));
    const transparent = context.arg(5) & 0xffff;
    const a = transform.A;
    const b = transform.B;
    const c = transform.C;
    const d = transform.D;
    const det = a * d - b * c;
    if (det === 0) return;
    const centerX = (destination.x + Math.trunc(width / 2)) | 0;
    const centerY = (destination.y + Math.trunc(height / 2)) | 0;
    let maxY = (Math.abs(c) * width + Math.abs(d) * height) >> 9;
    maxY = Math.min(maxY, destination.h - centerY);
    let minY = 0 - maxY;
    minY = Math.max(minY, 0 - centerY);
    for (let dy = minY; dy < maxY; dy += 1) {
      let maxX = Math.min(
        d === 0
          ? 999
          : Math.trunc(
              Math.max(
                ((width * det) >> 9) + b * dy,
                b * dy - ((width * det) >> 9),
              ) / d,
            ),
        c === 0
          ? 999
          : Math.trunc(
              Math.max(
                a * dy + ((height * det) >> 9),
                a * dy - ((height * det) >> 9),
              ) / c,
            ),
      );
      let minX = Math.max(
        d === 0
          ? -999
          : Math.trunc(
              Math.min(
                b * dy - ((width * det) >> 9),
                ((width * det) >> 9) + b * dy,
              ) / d,
            ),
        c === 0
          ? -999
          : Math.trunc(
              Math.min(
                a * dy - ((height * det) >> 9),
                a * dy + ((height * det) >> 9),
              ) / c,
            ),
      );
      maxX = Math.min(maxX, destination.w - centerX);
      minX = Math.max(minX, 0 - centerX);
      for (let dx = minX; dx < maxX; dx += 1) {
        const offsetY = Math.trunc(((a * dy - c * dx) << 8) / det) + Math.trunc(height / 2);
        const offsetX = Math.trunc(((d * dx - b * dy) << 8) / det) + Math.trunc(width / 2);
        if (offsetY < 0 || offsetY >= height || offsetX < 0 || offsetX >= width) {
          continue;
        }
        const sourceX = offsetX + source.x;
        const sourceY = offsetY + source.y;
        if (sourceX < 0 || sourceY < 0 || sourceX >= source.w || sourceY >= source.h) {
          continue;
        }
        const pixel = this.#readGuestPixel(
          source.p + (sourceY * source.w + sourceX) * 2,
        );
        if (transform.rop !== 2 && (transform.rop !== 6 || pixel === transparent)) {
          continue;
        }
        const destX = dx + centerX;
        const destY = dy + centerY;
        if (
          destX < 0 ||
          destY < 0 ||
          destX >= destination.w ||
          destY >= destination.h
        ) {
          continue;
        }
        this.#writeGuestPixel(
          destination.p + (destY * destination.w + destX) * 2,
          pixel,
        );
      }
    }
    // 目标缓冲区通常是显存；统一标记对应屏幕，交给会话侧裁剪。
    if (
      destination.p >= FRAMEBUFFER_START &&
      destination.p < FRAMEBUFFER_START + this.#width * this.#height * 2
    ) {
      this.#markFramebufferRect(0, 0, this.#width, this.#height);
    }
  }

  #readBitmapDrawStruct(address: number): {
    readonly p: number;
    readonly w: number;
    readonly h: number;
    readonly x: number;
    readonly y: number;
  } {
    const bytes = this.readBytes(address, 12);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      p: view.getUint32(0, true),
      w: view.getUint16(4, true),
      h: view.getUint16(6, true),
      x: view.getUint16(8, true),
      y: view.getUint16(10, true),
    };
  }

  #readTransMatrix(address: number): {
    readonly A: number;
    readonly B: number;
    readonly C: number;
    readonly D: number;
    readonly rop: number;
  } {
    const bytes = this.readBytes(address, 10);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      A: view.getInt16(0, true),
      B: view.getInt16(2, true),
      C: view.getInt16(4, true),
      D: view.getInt16(6, true),
      rop: view.getUint16(8, true),
    };
  }

  #bitmapCheckSlot(context: RealSlotContext): number {
    const source = context.arg(0);
    const x = toInt16(context.arg(1));
    const y = toInt16(context.arg(2));
    const width = context.arg(3) & 0xffff;
    const height = context.arg(4) & 0xffff;
    const transparent = context.arg(5) & 0xffff;
    const colorCheck = context.arg(6) & 0xffff;
    if (width === 0 || height === 0) return 0;
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const right = Math.min(this.#width, x + width);
    const bottom = Math.min(this.#height, y + height);
    if (left >= right || top >= bottom) return 0;
    let count = 0;
    for (let row = top; row < bottom; row += 1) {
      for (let column = left; column < right; column += 1) {
        const sourceOffset =
          source + ((row - y) * width + (column - x)) * 2;
        const pixel = this.#readGuestPixel(sourceOffset);
        if (pixel === transparent) continue;
        if (this.#readFramebufferPixel(column, row) !== colorCheck) count += 1;
      }
    }
    return count;
  }

  #drawTextSlot(context: RealSlotContext): number {
    const color = packRgb565(
      context.arg(3) & 0xff,
      context.arg(4) & 0xff,
      context.arg(5) & 0xff,
    );
    this.#drawTextAt(
      context.arg(0),
      toInt16(context.arg(1)),
      toInt16(context.arg(2)),
      color,
      context.arg(6) !== 0,
    );
    return 0;
  }

  #drawTextExSlot(context: RealSlotContext): number {
    const address = context.arg(0);
    const x = toInt16(context.arg(1));
    const y = toInt16(context.arg(2));
    // AAPCS：前三个参数占用 r0-r3 中的三个，8 字节 rect 整体溢出到栈，
    // 之后依次是 colorst、flag、font。rect 位于 stackArgs[0..1]。
    const rectWord0 = context.arg(4);
    const rectWord1 = context.arg(5);
    const rect = {
      x: rectWord0 & 0xffff,
      y: (rectWord0 >>> 16) & 0xffff,
      w: rectWord1 & 0xffff,
      h: (rectWord1 >>> 16) & 0xffff,
    };
    const colorWord = context.arg(6);
    const flag = context.arg(7) | 0;
    const unicode = (flag & 1) !== 0;
    const autoNewline = (flag & 2) !== 0;
    const color = packRgb565(
      colorWord & 0xff,
      (colorWord >>> 8) & 0xff,
      (colorWord >>> 16) & 0xff,
    );
    const codes = this.#readTextCodes(address, unicode);
    const clip = {
      left: Math.max(0, x),
      top: Math.max(0, y),
      right: Math.min(this.#width, x + rect.w),
      bottom: Math.min(this.#height, y + rect.h),
    };
    const bytesPerCharacter = unicode ? 2 : 1;
    let cursorX = x;
    let cursorY = y;
    let lineHeight = 0;
    let endCharacter = 0;
    for (let index = 0; index < codes.length; index += 1) {
      const character = codes[index]!;
      if (!autoNewline && (cursorX > x + rect.w || character === 0x0a)) break;
      const glyph = this.#glyphFor(character);
      if (
        autoNewline &&
        (cursorX + glyph.width > x + rect.w || character === 0x0a)
      ) {
        if (cursorY + lineHeight < y + rect.h) {
          endCharacter = index * bytesPerCharacter;
        }
        cursorX = x;
        cursorY += lineHeight + 2;
        lineHeight = 0;
        if (cursorY > y + rect.h) break;
        if (character === 0x0a) continue;
      } else if (cursorX + glyph.width > x + rect.w) {
        endCharacter = index * bytesPerCharacter;
      }
      if (character !== 0x0a && character !== 0x0d) {
        this.#drawGlyph(cursorX, cursorY, glyph, color, clip);
        lineHeight = Math.max(lineHeight, glyph.height);
      }
      cursorX += glyph.width;
    }
    return endCharacter;
  }

  #effectSetCon(context: RealSlotContext): number {
    const x = toInt16(context.arg(0));
    const y = toInt16(context.arg(1));
    const width = toInt16(context.arg(2));
    const height = toInt16(context.arg(3));
    const redScale = toInt16(context.arg(4));
    const greenScale = toInt16(context.arg(5));
    const blueScale = toInt16(context.arg(6));
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const right = Math.min(this.#width, x + width);
    const bottom = Math.min(this.#height, y + height);
    if (left >= right || top >= bottom) return 0;
    for (let row = top; row < bottom; row += 1) {
      for (let column = left; column < right; column += 1) {
        const color = this.#readFramebufferPixel(column, row);
        const next =
          ((((color & 0xf800) * redScale) >> 8) & 0xf800) |
          ((((color & 0x07e0) * greenScale) >> 8) & 0x07e0) |
          ((((color & 0x001f) * blueScale) >> 8) & 0x001f);
        this.#writeFramebufferPixel(column, row, next & 0xffff);
      }
    }
    return 0;
  }

  #fillFramebuffer(
    x: number,
    y: number,
    width: number,
    height: number,
    color: number,
  ): void {
    if (width <= 0 || height <= 0) return;
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const right = Math.min(this.#width, x + width);
    const bottom = Math.min(this.#height, y + height);
    if (left >= right || top >= bottom) return;
    const pixels = new Uint16Array((right - left) * (bottom - top));
    pixels.fill(color & 0xffff);
    this.#writeFramebufferRegion(left, top, right - left, bottom - top, pixels);
  }

  #markFramebufferRect(
    x: number,
    y: number,
    width: number,
    height: number,
  ): void {
    if (width <= 0 || height <= 0) return;
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(this.#width - 1, x + width - 1);
    const y1 = Math.min(this.#height - 1, y + height - 1);
    if (x0 > x1 || y0 > y1) return;
    if (this.#dirtyFramebuffer === undefined) {
      this.#dirtyFramebuffer = { x0, y0, x1, y1 };
      return;
    }
    const dirty = this.#dirtyFramebuffer;
    dirty.x0 = Math.min(dirty.x0, x0);
    dirty.y0 = Math.min(dirty.y0, y0);
    dirty.x1 = Math.max(dirty.x1, x1);
    dirty.y1 = Math.max(dirty.y1, y1);
  }

  #writeFramebufferPixel(x: number, y: number, color: number): void {
    if (x < 0 || y < 0 || x >= this.#width || y >= this.#height) return;
    const address = FRAMEBUFFER_START + (y * this.#width + x) * 2;
    this.#writeGuestPixel(address, color);
    this.#markFramebufferRect(x, y, 1, 1);
  }

  #readFramebufferPixel(x: number, y: number): number {
    return this.#readGuestPixel(FRAMEBUFFER_START + (y * this.#width + x) * 2);
  }

  #writeGuestPixel(address: number, color: number): void {
    const bytes = new Uint8Array(2);
    bytes[0] = color & 0xff;
    bytes[1] = (color >>> 8) & 0xff;
    this.writeBytes(address >>> 0, bytes);
  }

  #readGuestPixel(address: number): number {
    const bytes = this.readBytes(address >>> 0, 2);
    return (bytes[0]! | (bytes[1]! << 8)) & 0xffff;
  }

  #writeFramebufferRegion(
    x: number,
    y: number,
    width: number,
    height: number,
    pixels: Uint16Array,
  ): void {
    if (width <= 0 || height <= 0) return;
    if (pixels.length < width * height) {
      throw new RealExtError("显存写入像素数量不足", "PROTOCOL");
    }
    if (x === 0 && width === this.#width) {
      const bytes = new Uint8Array(width * height * 2);
      const view = new DataView(bytes.buffer);
      for (let index = 0; index < width * height; index += 1) {
        view.setUint16(index * 2, pixels[index]!, true);
      }
      this.writeBytes(
        (FRAMEBUFFER_START + y * this.#width * 2) >>> 0,
        bytes,
      );
    } else {
      const rowBytes = new Uint8Array(width * 2);
      const rowView = new DataView(rowBytes.buffer);
      for (let row = 0; row < height; row += 1) {
        for (let column = 0; column < width; column += 1) {
          rowView.setUint16(
            column * 2,
            pixels[row * width + column]!,
            true,
          );
        }
        this.writeBytes(
          (FRAMEBUFFER_START + ((y + row) * this.#width + x) * 2) >>> 0,
          rowBytes,
        );
      }
    }
    this.#markFramebufferRect(x, y, width, height);
  }

  #blitBitmap(
    source: number,
    x: number,
    y: number,
    width: number,
    height: number,
    rop: number,
    transparent: number,
    sourceX: number,
    sourceY: number,
    sourceWidth: number,
  ): void {
    if (width === 0 || height === 0) return;
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const right = Math.min(this.#width, x + width);
    const bottom = Math.min(this.#height, y + height);
    if (left >= right || top >= bottom) return;
    const regionWidth = right - left;
    const regionHeight = bottom - top;
    if (rop > 0x400) {
      this.#blitIndexedBitmap(
        source,
        x,
        y,
        width,
        height,
        rop,
        transparent,
        left,
        top,
        right,
        bottom,
      );
      return;
    }
    const stride = sourceWidth > 0 ? sourceWidth : width;
    const region = new Uint16Array(regionWidth * regionHeight);
    for (let row = 0; row < regionHeight; row += 1) {
      const sourceRow = sourceY + (top + row - y);
      if (sourceRow < 0) {
        continue;
      }
      const sourceColumn = sourceX + (left - x);
      if (sourceColumn < 0 || sourceColumn + regionWidth > stride) {
        continue;
      }
      const bytes = this.readBytes(
        (source + (sourceRow * stride + sourceColumn) * 2) >>> 0,
        regionWidth * 2,
      );
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let column = 0; column < regionWidth; column += 1) {
        region[row * regionWidth + column] = view.getUint16(column * 2, true);
      }
    }
    const needsDestination = rop !== 2;
    const destination = needsDestination
      ? new Uint16Array(regionWidth * regionHeight)
      : undefined;
    if (destination !== undefined) {
      // 每行按屏幕宽度可能不连续，逐行读取更稳妥。
      for (let row = 0; row < regionHeight; row += 1) {
        const rowBytes = this.readBytes(
          (FRAMEBUFFER_START + ((top + row) * this.#width + left) * 2) >>> 0,
          regionWidth * 2,
        );
        const rowView = new DataView(
          rowBytes.buffer,
          rowBytes.byteOffset,
          rowBytes.byteLength,
        );
        for (let column = 0; column < regionWidth; column += 1) {
          destination[row * regionWidth + column] = rowView.getUint16(
            column * 2,
            true,
          );
        }
      }
    }
    for (let index = 0; index < region.length; index += 1) {
      const pixel = region[index]!;
      switch (rop) {
        case 0:
          region[index] = (pixel | destination![index]!) & 0xffff;
          break;
        case 1:
          region[index] = (pixel ^ destination![index]!) & 0xffff;
          break;
        case 2:
          break;
        case 3:
          region[index] = (~pixel) & 0xffff;
          break;
        case 4:
          region[index] = ((~pixel) | destination![index]!) & 0xffff;
          break;
        case 5:
          region[index] = ((~pixel) & destination![index]!) & 0xffff;
          break;
        case 6:
          if (pixel === transparent) {
            region[index] = destination![index]!;
          }
          break;
        case 7:
          region[index] = (pixel & destination![index]!) & 0xffff;
          break;
        case 8:
          if (pixel !== transparent) {
            region[index] = this.#grayscale565(pixel);
          } else {
            region[index] = destination?.[index] ?? 0;
          }
          break;
        case 9:
          if (pixel !== transparent) {
            region[index] = (~pixel) & 0xffff;
          } else {
            region[index] = destination?.[index] ?? 0;
          }
          break;
        default:
          break;
      }
    }
    this.#writeFramebufferRegion(left, top, regionWidth, regionHeight, region);
  }

  #blitIndexedBitmap(
    source: number,
    x: number,
    y: number,
    width: number,
    height: number,
    rop: number,
    transparent: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
  ): void {
    const bitmapRop = rop & 0x3ff;
    if (bitmapRop !== 2 && bitmapRop !== 6) return;
    const flags = rop >>> 11;
    const mode = flags & 0x3;
    const flip = (flags & 0x4) !== 0;
    for (let dy = top; dy < bottom; dy += 1) {
      for (let dx = left; dx < right; dx += 1) {
        let sourceRow: number;
        let sourceColumn: number;
        switch (mode) {
          case 0:
            sourceRow = flip ? height - 1 - (dy - y) : dy - y;
            sourceColumn = dx - x;
            break;
          case 1:
            sourceRow = flip ? height - 1 - (dx - x) : dx - x;
            sourceColumn = flip ? width - 1 - (dy - y) : width - 1 - (dy - y);
            break;
          case 2:
            sourceRow = flip ? dy - y : height - 1 - (dy - y);
            sourceColumn = width - 1 - (dx - x);
            break;
          default:
            sourceRow = flip ? dx - x : height - 1 - (dx - x);
            sourceColumn = dy - y;
            break;
        }
        if (
          sourceRow < 0 ||
          sourceRow >= height ||
          sourceColumn < 0 ||
          sourceColumn >= width
        ) {
          continue;
        }
        const pixel = this.#readGuestPixel(
          source + (sourceRow * width + sourceColumn) * 2,
        );
        if (bitmapRop === 6 && pixel === transparent) continue;
        this.#writeFramebufferPixel(dx, dy, pixel);
      }
    }
  }

  #grayscale565(pixel: number): number {
    const { red, green, blue } = unpackRgb565(pixel);
    const value = Math.round(0.299 * red + 0.587 * green + 0.114 * blue);
    return packRgb565(value, value, value);
  }

  #getDatetime(context: RealSlotContext): number {
    const destination = context.arg(0);
    if (destination === 0) return -1;
    const date = this.#dateTime();
    const bytes = new Uint8Array(8);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, date.getFullYear(), true);
    bytes[2] = date.getMonth() + 1;
    bytes[3] = date.getDate();
    bytes[4] = date.getHours();
    bytes[5] = date.getMinutes();
    bytes[6] = date.getSeconds();
    context.writeBytes(destination, bytes);
    return 0;
  }

  #getUserInfo(context: RealSlotContext): number {
    const destination = context.arg(0);
    if (destination === 0) return -1;
    const bytes = new Uint8Array(64);
    const view = new DataView(bytes.buffer);
    writeFixedString(bytes, 0, 16, this.#device.IMEI);
    writeFixedString(bytes, 16, 16, this.#device.IMSI);
    writeFixedString(bytes, 32, 8, this.#device.hsman);
    writeFixedString(bytes, 40, 8, this.#device.hstype);
    view.setUint32(48, this.#device.hsver >>> 0, true);
    context.writeBytes(destination, bytes);
    return 0;
  }

  /**
   * 调用音频 / 震动端口并容错：端口缺失时保持旧「假装成功」语义（返回 0），
   * 端口抛错时返回 `MR_FAILED(-1)`，不让宿主异常中断 Guest。
   */
  #callAudioPort(call: () => number | undefined): number {
    try {
      return call() ?? 0;
    } catch {
      return -1;
    }
  }

  #playSoundSlot(context: RealSlotContext): number {
    const type = context.arg(0) | 0;
    const dataPtr = context.arg(1) >>> 0;
    const dataLen = context.arg(2) >>> 0;
    const loop = (context.arg(3) | 0) !== 0;
    const audio = this.#audio;
    if (audio?.playSound === undefined) return 0;
    let data: Uint8Array;
    if (dataPtr === 0 || dataLen === 0) {
      data = new Uint8Array(0);
    } else {
      const capped = Math.min(dataLen, this.#maxInputBytes);
      try {
        data = context.readBytes(dataPtr, capped);
      } catch {
        return -1;
      }
    }
    return this.#callAudioPort(() => audio.playSound?.(type, data, loop));
  }

  #getScreenInfo(context: RealSlotContext): number {
    const destination = context.arg(0);
    if (destination === 0) return -1;
    const bytes = new Uint8Array(12);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, this.#width, true);
    view.setUint32(4, this.#height, true);
    view.setUint32(8, 16, true);
    context.writeBytes(destination, bytes);
    return 0;
  }

  /** 把 guest 风格的工作目录与文件名解析为文件系统路径（不带前导 `/`）。 */
  #resolveFilePath(rawName: string): string | undefined {
    if (rawName.length === 0) return undefined;
    const slashed = rawName.replace(/\\/g, "/");
    let drive: string;
    let relative: string;
    let absolute = false;
    if (/^[A-Za-z]:/.test(slashed)) {
      drive = slashed[0]!.toLowerCase();
      relative = slashed.slice(2).replace(/^\/+/, "");
      absolute = true;
    } else if (slashed.startsWith("/")) {
      drive = this.#workDrive;
      relative = slashed.replace(/^\/+/, "");
      absolute = true;
    } else {
      drive = this.#workDrive;
      relative = slashed;
    }
    const combined = !absolute && this.#workPath.length > 0
      ? `${this.#workPath}/${relative}`
      : relative;
    const normalized = this.#normalizeGuestPath(combined);
    if (normalized === undefined || normalized.length === 0) return undefined;
    const prefix =
      drive === "a" || drive === "b" || drive === "x" ? `${drive}/` : "";
    return `${prefix}${normalized}`;
  }

  #normalizeGuestPath(path: string): string | undefined {
    if (path.length > MAX_GUEST_PATH_CHARS || path.includes("\0")) return undefined;
    const segments: string[] = [];
    for (const segment of path.replace(/\\/g, "/").split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (segments.length === 0) return undefined;
        segments.pop();
        continue;
      }
      segments.push(segment);
    }
    return segments.join("/");
  }

  #guestWorkPath(): string {
    return this.#workPath.length > 0
      ? `${this.#workDrive}:/${this.#workPath}/`
      : `${this.#workDrive}:/`;
  }

  /**
   * 处理 `mr_platEx(1204)` 的路径切换：参考固件中 `Y` 查询当前路径，
   * `Z` 回到初始根目录，`X` 进入隐藏盘，`A:/`、`B:/`、`C:/` 切换盘符与目录；
   * 空串等价于回到 C 盘根目录。
   */
  #changeGuestPath(input: string): boolean {
    if (input.length > MAX_GUEST_PATH_CHARS) return false;
    if (input.length === 0) {
      this.#workDrive = "c";
      this.#workPath = "";
      return true;
    }
    const drive = input[0]!.toLowerCase();
    if (drive === "z") {
      this.#workDrive = "c";
      this.#workPath = "";
      return true;
    }
    if (drive === "x") {
      this.#workDrive = "x";
      this.#workPath = "";
      return true;
    }
    if (drive !== "a" && drive !== "b" && drive !== "c") return false;
    let rest = input.slice(1);
    if (rest.startsWith(":")) rest = rest.slice(1);
    rest = rest.replace(/^\/+/, "");
    const normalized = this.#normalizeGuestPath(rest);
    if (normalized === undefined) return false;
    this.#workDrive = drive;
    this.#workPath = normalized;
    return true;
  }

  /**
   * `mr_platEx(1305)` 查询指定盘符的可用空间，返回 16 字节结构
   * `{ total, tunit, account, unit }`（单位：块 / 每块字节数）。
   *
   * 参考固件的 A 盘较小；项目把 B / C 盘作为可写存储卡，返回与 C 盘相同
   * 的名义容量，避免应用因存储卡空间不足拒绝继续（同时覆盖直接按 `'B'`
   * 或 `'C'` 查询、只传盘符首字节的调用方）。未知盘符返回 `MR_IGNORE`。
   */
  #getDiskSpace(context: RealSlotContext): number {
    const inputAddress = context.arg(1);
    const outputPointerAddress = context.arg(3);
    const outputLengthAddress = context.arg(4);
    if (inputAddress === 0 || outputPointerAddress === 0 || outputLengthAddress === 0) {
      return -1;
    }
    let drive: string;
    try {
      drive = this.readCString(inputAddress).slice(0, 1).toUpperCase();
    } catch {
      return -1;
    }
    let info: readonly [number, number, number, number];
    if (drive === "A") {
      info = [1722, 1024, 1271, 1024];
    } else if (drive === "B" || drive === "C") {
      info = [1874, 1024 * 1024, 1873, 1024 * 1024];
    } else {
      return 1;
    }
    if (this.#diskInfoAddress === 0) {
      this.#diskInfoAddress = this.#malloc(16);
    }
    for (let index = 0; index < 4; index += 1) {
      this.writeU32((this.#diskInfoAddress + index * 4) >>> 0, info[index]!);
    }
    this.writeU32(outputPointerAddress, this.#diskInfoAddress);
    this.writeU32(outputLengthAddress, 16);
    return 0;
  }

  #platEx(context: RealSlotContext): number {
    const code = context.arg(0) | 0;
    const outputPointerAddress = context.arg(3);
    const outputLengthAddress = context.arg(4);
    if (code === 1305) return this.#getDiskSpace(context);
    if (outputPointerAddress !== 0) this.writeU32(outputPointerAddress, 0);
    if (outputLengthAddress !== 0) this.writeU32(outputLengthAddress, 0);
    if (code === 1001) {
      if (outputPointerAddress !== 0) this.writeU32(outputPointerAddress, FRAMEBUFFER_START);
      if (outputLengthAddress !== 0) {
        this.writeU32(outputLengthAddress, this.#width * this.#height * 2);
      }
      return 0;
    }
    if (code === 1204) {
      const inputAddress = context.arg(1);
      if (inputAddress === 0) return -1;
      const input = this.readCString(inputAddress);
      if (input.length > 0 && input[0]!.toLowerCase() === "y") {
        if (outputPointerAddress === 0 || outputLengthAddress === 0) return -1;
        const path = this.#guestWorkPath();
        const bytes = luaStringToBytes(path);
        if (bytes.length + 1 > PATH_OUTPUT_BUFFER_BYTES) return -1;
        this.cpu.writeMemory(this.#pathOutputBuffer, bytes);
        this.cpu.writeMemory((this.#pathOutputBuffer + bytes.length) >>> 0, new Uint8Array(1));
        this.writeU32(outputPointerAddress, this.#pathOutputBuffer);
        this.writeU32(outputLengthAddress, bytes.length);
        return 0;
      }
      return this.#changeGuestPath(input) ? 0 : 1;
    }
    return 0;
  }

  #fileOpen(context: RealSlotContext): number {
    const name = this.#resolveFilePath(this.readCString(context.arg(0)));
    if (name === undefined) return 0;
    const mode = context.arg(1) >>> 0;
    const writable = (mode & 2) !== 0 || (mode & 4) !== 0;
    const create = (mode & 8) !== 0 || (mode & 16) !== 0;
    const recreate = (mode & 16) !== 0;
    let data = recreate ? new Uint8Array(0) : this.#readFileData(name);
    if (data === undefined) {
      if (!create) return 0;
      data = new Uint8Array(0);
    }
    if (recreate) this.#storeFileData(name, data);
    const handle = this.#nextFileHandle;
    this.#nextFileHandle = (handle + 1) || 1;
    this.#fileHandles.set(handle, {
      name,
      data: new Uint8Array(data),
      position: 0,
      writable,
    });
    return handle | 0;
  }

  #fileClose(context: RealSlotContext): number {
    const handle = context.arg(0) | 0;
    const file = this.#fileHandles.get(handle);
    if (file === undefined) return -1;
    this.#fileHandles.delete(handle);
    return 0;
  }

  #fileInfo(context: RealSlotContext): number {
    const name = this.#resolveFilePath(this.readCString(context.arg(0)));
    return name !== undefined && this.#fileExists(name) ? 1 : 8;
  }

  #fileRead(context: RealSlotContext): number {
    const handle = context.arg(0) | 0;
    const buffer = context.arg(1);
    const length = context.arg(2) >>> 0;
    const file = this.#fileHandles.get(handle);
    if (file === undefined) return -1;
    if (file.position >= file.data.length) return 0;
    const end = Math.min(file.position + length, file.data.length);
    const chunk = file.data.subarray(file.position, end);
    context.writeBytes(buffer, chunk);
    file.position = end;
    return chunk.length;
  }

  #fileWrite(context: RealSlotContext): number {
    const handle = context.arg(0) | 0;
    const buffer = context.arg(1);
    const length = context.arg(2) >>> 0;
    const file = this.#fileHandles.get(handle);
    if (file === undefined || !file.writable) return -1;
    if (file.data.length + length > this.#maxFileBytes) {
      throw new RealExtError("guest 文件大小超过上限", "HEAP");
    }
    const bytes = context.readBytes(buffer, length);
    const required = Math.max(file.data.length, file.position + length);
    const target = new Uint8Array(required);
    target.set(file.data);
    target.set(bytes, file.position);
    file.data = target;
    file.position += length;
    this.#storeFileData(file.name, file.data);
    return length;
  }

  #fileSeek(context: RealSlotContext): number {
    const handle = context.arg(0) | 0;
    const offset = context.arg(1) | 0;
    const method = context.arg(2) | 0;
    const file = this.#fileHandles.get(handle);
    if (file === undefined) return -1;
    let target: number;
    if (method === 0) target = offset;
    else if (method === 1) target = file.position + offset;
    else if (method === 2) target = file.data.length + offset;
    else return -1;
    if (target < 0) return -1;
    file.position = target;
    return 0;
  }

  #fileGetLen(context: RealSlotContext): number {
    const name = this.#resolveFilePath(this.readCString(context.arg(0)));
    return name === undefined ? 0 : this.#readFileData(name)?.length ?? 0;
  }

  #fileRemove(context: RealSlotContext): number {
    const name = this.#resolveFilePath(this.readCString(context.arg(0)));
    if (name === undefined) return -1;
    this.#fileCache.delete(name);
    this.#filesystem.remove?.(name);
    return 0;
  }

  #fileRename(context: RealSlotContext): number {
    const oldName = this.#resolveFilePath(this.readCString(context.arg(0)));
    const newName = this.#resolveFilePath(this.readCString(context.arg(1)));
    if (oldName === undefined || newName === undefined) return -1;
    const data = this.#readFileData(oldName);
    if (data === undefined) return -1;
    this.#storeFileData(newName, data);
    this.#fileCache.delete(oldName);
    this.#filesystem.remove?.(oldName);
    return 0;
  }

  #readFileData(name: string): Uint8Array | undefined {
    const cached = this.#fileCache.get(name);
    if (cached !== undefined) return cached;
    const read = this.#filesystem.read;
    if (read === undefined) return undefined;
    const data = read(name);
    if (data === undefined) return undefined;
    const copy = new Uint8Array(data);
    this.#fileCache.set(name, copy);
    return copy;
  }

  #storeFileData(name: string, data: Uint8Array): void {
    this.#fileCache.set(name, new Uint8Array(data));
    this.#filesystem.write?.(name, data);
  }

  #fileExists(name: string): boolean {
    if (this.#fileCache.has(name)) return true;
    if (this.#filesystem.exists !== undefined) return this.#filesystem.exists(name);
    return this.#filesystem.read?.(name) !== undefined;
  }

  #md5InitSlot(context: RealSlotContext): number {
    const address = context.arg(0);
    const state = this.readBytes(address, MD5_STATE_SIZE);
    md5Init(state);
    context.writeBytes(address, state);
    return 0;
  }

  #md5AppendSlot(context: RealSlotContext): number {
    const address = context.arg(0);
    const dataAddress = context.arg(1);
    const length = context.arg(2) | 0;
    if (length <= 0) return 0;
    const state = this.readBytes(address, MD5_STATE_SIZE);
    const data = this.readBytes(dataAddress, length);
    md5Append(state, data);
    context.writeBytes(address, state);
    return 0;
  }

  #md5FinishSlot(context: RealSlotContext): number {
    const address = context.arg(0);
    const digestAddress = context.arg(1);
    const state = this.readBytes(address, MD5_STATE_SIZE);
    const digest = md5Finish(state);
    context.writeBytes(address, state);
    context.writeBytes(digestAddress, digest);
    return 0;
  }

  #readPackFilename(): string {
    const address = this.#dataSlots.get(100);
    if (address === undefined) return this.#packFilename;
    try {
      return this.readCString(address);
    } catch {
      return this.#packFilename;
    }
  }

  #readDataSlotValue(slot: number): number {
    const address = this.#dataSlots.get(slot);
    if (address === undefined) return 0;
    try {
      return this.readU32(address);
    } catch {
      return 0;
    }
  }

  /**
   * 读取 `$` ram 文件（pack_filename 以 `$` 开头时的伪 pack）。
   *
   * ram 文件格式与真实固件 `_mr_readFile` 的 `$` 分支一致：
   *   +0  magic/未知头（4 字节）
   *   +4  headerLen（4 字节）
   *   +8  header 区（headerLen 字节）
   *   +8+headerLen 起为 entry 表：[nameLen][name<NUL>][dataLen][data]
   *
   * 返回的 entry 数据如果带 gzip 魔数，会同步解压；调用方负责限制长度。
   */
  #readRamFileEntry(name: string): Uint8Array | undefined {
    const ramPointer = this.#readDataSlotValue(104);
    const ramLength = this.#readDataSlotValue(105);
    if (ramPointer === 0 || ramLength < 12) return undefined;
    const maxRamBytes = this.#maxFileBytes + 0x10000;
    if (ramLength > maxRamBytes) {
      throw new RealExtError(
        `ram 文件长度 ${ramLength} 超过上限 ${maxRamBytes}`,
        "PROTOCOL",
      );
    }
    let ram: Uint8Array;
    try {
      ram = this.readBytes(ramPointer, ramLength);
    } catch {
      return undefined;
    }
    if (ram.length < 12) return undefined;
    const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
    const headerLength = view.getUint32(4, true);
    if (headerLength > ram.length - 12) return undefined;
    let position = 8 + headerLength;
    const wanted = luaStringToBytes(name);
    while (position + 4 <= ram.length) {
      const nameLength = view.getUint32(position, true);
      position += 4;
      if (
        nameLength < 1 ||
        nameLength > MAX_RAM_FILENAME_BYTES ||
        position + nameLength + 4 > ram.length
      ) {
        return undefined;
      }
      const nameBytes = ram.subarray(position, position + nameLength);
      position += nameLength;
      const dataLength = view.getUint32(position, true);
      position += 4;
      if (dataLength < 1 || dataLength > this.#maxFileBytes || position + dataLength > ram.length) {
        return undefined;
      }
      let nameEnd = 0;
      while (nameEnd < nameBytes.length && nameBytes[nameEnd] !== 0) nameEnd += 1;
      let matches = nameEnd === wanted.length;
      if (matches) {
        for (let index = 0; index < nameEnd; index += 1) {
          if (nameBytes[index] !== wanted[index]) {
            matches = false;
            break;
          }
        }
      }
      const dataStart = position;
      position += dataLength;
      if (!matches) continue;
      const entry = ram.subarray(dataStart, dataStart + dataLength);
      if (!isGzipData(entry)) return new Uint8Array(entry);
      try {
        return gunzipSync(entry, { maxOutputBytes: this.#maxFileBytes });
      } catch (error) {
        if (error instanceof SyncGzipError) {
          throw new RealExtError(
            `ram 文件 "${name}" gzip 解压失败：${error.message}`,
            "FILE",
            { cause: error },
          );
        }
        throw error;
      }
    }
    return undefined;
  }

  #readFile(context: RealSlotContext): number {
    const name = this.readCString(context.arg(0));
    const lengthPointer = context.arg(1);
    const packFilename = this.#readPackFilename();
    if (packFilename.startsWith("$")) {
      const data = this.#readRamFileEntry(name);
      if (data === undefined) {
        if (lengthPointer !== 0) this.writeU32(lengthPointer, 0);
        return 0;
      }
      this.#rememberExtensionImage(data);
      const pointer = this.#registerWithPadding(data, REAL_RAM_FILE_BUFFER_PADDING_BYTES);
      if (lengthPointer !== 0) {
        this.writeU32(lengthPointer, data.length);
        // 兼容性：该真实 cfunction.ext 的 MRC 装载器把文件缓冲区输出槽
        // 紧邻 filelen 变量存放；`_mr_readFile` 只写 filelen，装载器不回填
        // 返回指针，导致 code 指针停留在临时堆。这里在 ram 文件路径把返回
        // 指针写到 filelen+4（调用方保证该字可写；普通 pack 读取不写）。
        try {
          this.writeU32((lengthPointer + 4) >>> 0, pointer);
        } catch {
          // 非 MRC 装载器的 ram 文件读取可能只有单个长度输出字。
        }
      }
      return pointer;
    }
    const data = this.#readFileData(name);
    if (data === undefined) {
      if (lengthPointer !== 0) this.writeU32(lengthPointer, 0);
      return 0;
    }
    this.#rememberExtensionImage(data);
    const pointer = this.register(data);
    if (lengthPointer !== 0) this.writeU32(lengthPointer, data.length);
    return pointer;
  }

  #wideStringLength(context: RealSlotContext): number {
    const address = context.arg(0);
    let length = 0;
    while (length < 4096) {
      const bytes = this.readBytes((address + length * 2) >>> 0, 2);
      const value = new DataView(bytes.buffer, bytes.byteOffset, 2).getUint16(0, true);
      if (value === 0) break;
      length += 1;
    }
    return length;
  }

  #testCom(context: RealSlotContext): number {
    // asm_mr_TestCom 的签名是 (mrp_State* L, input0, input1)；扩展通常传 0 作为 L。
    const code = context.arg(1) | 0;
    const input = context.arg(2) | 0;
    switch (code) {
      case 1:
        return this.#clock() | 0;
      case 2:
        this.#eventFunction = input >>> 0;
        return 0;
      case 3:
        this.#timerFunction = input >>> 0;
        return 0;
      case 7:
        return input;
      case 100:
        return 0;
      case 101:
        return 0;
      case 102:
        return 0;
      case 400:
        return 0;
      case 403:
        return 0;
      case 3629:
        return 0;
      default:
        return 0;
    }
  }

  #testCom1(context: RealSlotContext): number {
    const code = context.arg(1) | 0;
    const input = context.arg(2);
    const length = context.arg(3) >>> 0;
    switch (code) {
      case 9: {
        // 真实固件的 cacheSync：刷新指令缓存；无 MMU 设备上代码也可能位于堆内。
        // 一些私有加载器先把扩展镜像读到临时缓冲区，只在 cacheSync 阶段才把
        // 记录头之外的代码搬进目标地址；补齐这一步后再提升执行权限。
        this.#markExecutableRange(input, length);
        this.#stageExtensionImage(input, length);
        this.cpu.flushTranslationCache();
        return 0;
      }
      default:
        return 0;
    }
  }

  #rememberExtensionImage(bytes: Uint8Array): void {
    if (bytes.length < EXT_IMAGE_MAGIC.length || bytes.length > MAX_IMAGE_BYTES) return;
    for (let index = 0; index < EXT_IMAGE_MAGIC.length; index += 1) {
      if (bytes[index] !== EXT_IMAGE_MAGIC[index]) return;
    }
    this.#lastExtensionImage = new Uint8Array(bytes);
  }

  /**
   * 兼容私有加载器的延迟装载：`cacheSync` 目标地址已写入
   * `{ mr_table, P }` 头部且正文（+8/+12）仍为空时，把最近一次读到的
   * `MRPGCMAP` 镜像从 +8 复制到目标地址。
   *
   * 普通扩展（cfunction 直接把读缓冲区当代码区）正文非空，不会触发复制。
   */
  #stageExtensionImage(address: number, length: number): void {
    const image = this.#lastExtensionImage;
    if (image === undefined || address === 0 || length <= 16) return;
    if (image.length !== length) return;
    let table: number;
    let record: number;
    let body0: number;
    let body1: number;
    try {
      table = readUint32(this.cpu, address);
      record = readUint32(this.cpu, (address + 4) >>> 0);
      body0 = readUint32(this.cpu, (address + 8) >>> 0);
      body1 = readUint32(this.cpu, (address + 12) >>> 0);
    } catch {
      return;
    }
    if (table === 0 || record === 0 || body0 !== 0 || body1 !== 0) return;
    this.cpu.writeMemory((address + 8) >>> 0, image.subarray(8));
  }

  #markExecutableRange(address: number, length: number): void {
    if (address === 0 || length === 0) return;
    const start = (address & ~(PAGE_SIZE - 1)) >>> 0;
    const end = (address + length + PAGE_SIZE - 1) & ~(PAGE_SIZE - 1);
    if (end <= start || end > 0x1_0000_0000) {
      throw new RealExtError("cacheSync 范围非法", "PROTOCOL");
    }
    const size = end - start;
    const regions = this.cpu.memoryRegions();
    let covered = 0;
    for (const region of regions) {
      if (region.end + 1 <= start || region.begin >= end) continue;
      covered += Math.min(region.end + 1, end) - Math.max(region.begin, start);
    }
    if (covered < size) {
      throw new RealExtError(
        `cacheSync 范围未完整映射：0x${start.toString(16)}+${size}`,
        "GUEST_FAULT",
      );
    }
    this.cpu.protectMemory(start, size, MEMORY_PERMISSION.ALL);
  }
}

function mapRealExtMemory(cpu: UnicornCpu): void {
  const regions: Array<{
    readonly start: number;
    readonly size: number;
    readonly permissions: MemoryPermission;
  }> = [
    {
      start: TRAMPOLINE_START,
      size: TRAMPOLINE_SIZE,
      permissions: MEMORY_PERMISSION.ALL,
    },
    {
      start: CODE_START,
      size: CODE_SIZE,
      permissions: MEMORY_PERMISSION.ALL,
    },
    {
      start: FRAMEBUFFER_START,
      size: FRAMEBUFFER_SIZE,
      permissions: MEMORY_PERMISSION.READ | MEMORY_PERMISSION.WRITE,
    },
    {
      start: HEAP_START,
      size: HEAP_SIZE,
      permissions: MEMORY_PERMISSION.READ | MEMORY_PERMISSION.WRITE,
    },
    {
      start: STACK_START,
      size: STACK_SIZE,
      permissions: MEMORY_PERMISSION.READ | MEMORY_PERMISSION.WRITE,
    },
    {
      // 真实扩展的平台内存：部分样本（如 490111_240x320_sanguo.mrp）
      // 会直接读写 0x4000_0000 起的固定地址，并在其中放置 / 执行代码；
      // 按参考平台映射 2 MiB（可执行），每个会话实例独立、初始为零。
      start: PLATFORM_MEMORY_START,
      size: PLATFORM_MEMORY_SIZE,
      permissions: MEMORY_PERMISSION.ALL,
    },
  ];
  for (const region of regions) {
    cpu.mapMemory(region.start, region.size, region.permissions);
    cpu.writeMemory(region.start, new Uint8Array(region.size));
  }
  const trampoline = new Uint8Array(TRAMPOLINE_SIZE);
  const view = new DataView(trampoline.buffer);
  for (let offset = 0; offset < TRAMPOLINE_SIZE; offset += 4) {
    view.setUint32(offset, FALLBACK_ARM_LOOP, true);
  }
  cpu.writeMemory(TRAMPOLINE_START, trampoline);
  const sentinel = new Uint8Array(SENTINEL_BYTES_SIZE);
  const sentinelView = new DataView(sentinel.buffer);
  sentinelView.setUint16(0, FALLBACK_THUMB_LOOP, true);
  sentinelView.setUint16(2, FALLBACK_THUMB_LOOP, true);
  cpu.writeMemory(SENTINEL_STOP_ADDRESS - 2, sentinel);
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`需要正整数，实际为 ${String(value)}`);
  }
  return value;
}

function toInt16(value: number): number {
  return (value << 16) >> 16;
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) {
      return (left[index]! - right[index]!) | 0;
    }
  }
  return (left.length - right.length) | 0;
}

function padFormat(text: string, spec: string, kind: string): string {
  const widthMatch = /(\d+)/.exec(spec.replace(/^[0#+-]*/, ""));
  if (widthMatch === null) return text;
  const width = Number.parseInt(widthMatch[1]!, 10);
  if (text.length >= width) return text;
  if (spec.includes("-")) return text.padEnd(width, " ");
  if (spec.includes("0")) {
    if (kind === "s" || kind === "c") return text.padStart(width, " ");
    if (text.startsWith("-")) return `-${text.slice(1).padStart(width - 1, "0")}`;
    return text.padStart(width, "0");
  }
  return text.padStart(width, " ");
}

function writeFixedString(
  target: Uint8Array,
  offset: number,
  length: number,
  text: string,
): void {
  const source = luaStringToBytes(text);
  const end = Math.min(length - 1, source.length);
  target.set(source.subarray(0, end), offset);
}

function parseIntPrefix(text: string, _unsigned: boolean): number {
  let index = 0;
  while (index < text.length && /\s/.test(text[index]!)) index += 1;
  let sign = 1;
  if (text[index] === "+" || text[index] === "-") {
    sign = text[index] === "-" ? -1 : 1;
    index += 1;
  }
  let value = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code < 48 || code > 57) break;
    value = value * 10 + (code - 48);
    index += 1;
  }
  return (sign * value) | 0;
}
