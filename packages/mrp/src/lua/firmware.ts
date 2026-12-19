/**
 * MRP 模拟器 —— Mythroad 固件 API 层（Lua 5.0 全局：`_com` / `_strCom` / `GetSysInfo` /
 * `file` / 绘制 / 定时器等）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本层运行在 TypeScript 的 Lua 5.0 虚拟机之上，把真实固件的 Lua 全局函数映射为
 * 宿主回调与有界状态：
 *   - `_com` / `TestCom`：1/100–102/300–307/400/401/403/406/407/3629+2913/3921/3251；
 *   - `_strCom` / `TestCom1`：500–502 暂返回 0，601/602 读 VFS，800/802 加载 `.ext`，
 *     801 调用 `.ext`（通过可注入的 `extensions` 桥，真实 ARM 执行在后续 real-ABI 层）；
 *   - `GetSysInfo` / `GetDatetime`、`_t` / `_gc` / `_error`、`Exit`；
 *   - `_rand` / `_mod` / `_and` / `_or` / `_xor` / `_not`；
 *   - `file` 表与 `sys` 查询（句柄当前用 table 近似真实 userdata，见 ADR-0012）；
 *   - 绘制全局（`_clearScr` / `_drawRect` / `_drawText` 等）记录为有界 DrawCommand；
 *   - `TimerStart` / `TimerStop` 与单定时器状态，宿主可调用 `pollTimer(now)` 触发；
 *   - Mythroad 字符串扩展：`string.subV`、`string.pack`、`string.unpack`。
 *
 * 安全：所有字符串指针登记、绘制记录、文件句柄、计时器状态均有上限；`_strCom` 的
 * 指针参数必须能解析到已登记缓冲区，否则抛出 Lua 错误。默认不执行任何真实 `.ext`
 * 代码；真实样本启动所需的 `.ext` 加载 / 调用行为由宿主注入 `extensions` 提供。
 */

import {
  LuaError,
  LuaNativeFunction,
  LuaTable,
  isLuaFunction,
  luaNumber,
  luaRawTostring,
  luaTypeName,
  type LuaValue,
} from "./value.ts";
import type { LuaVm } from "./vm.ts";
import {
  bytesToLuaString as bytesToString,
  luaStringToBytes as stringToBytes,
} from "./byteString.ts";

export const MYTHROAD_EXIT_MESSAGE = "Exiting...";

export const MYTHROAD_FLAGS = {
  BI: 1,
  AI: 2,
  RI: 4,
  EI: 8,
} as const;

export interface MythroadSysInfo {
  readonly vmver: number;
  readonly scrw: number;
  readonly scrh: number;
  readonly chw: number;
  readonly chh: number;
  readonly ascw: number;
  readonly asch: number;
  readonly packname: string;
  readonly hsman: string;
  readonly hstype: string;
  readonly IMEI: string;
  readonly IMSI: string;
  readonly hsver: number;
}

export interface MythroadFileSystem {
  /** 同步读取文件；不存在返回 undefined。 */
  readonly read?: (name: string) => Uint8Array | undefined;
  /** 同步写入文件；返回是否成功。 */
  readonly write?: (name: string, bytes: Uint8Array) => boolean;
  /** 文件是否存在；缺省时用 `read` 判断。 */
  readonly exists?: (name: string) => boolean;
}

export interface MythroadExtensionCall {
  readonly output?: Uint8Array;
  readonly returnValue: number;
}

export interface MythroadExtensionInput {
  /** 字符串参数的原始字节；表参数可解析到已登记缓冲区时也给出。 */
  readonly bytes?: Uint8Array;
  /** 表参数 `{ptr, len}` 中显式给出的指针；字符串参数时为 undefined。 */
  readonly pointer?: number;
  readonly length: number;
}

/**
 * 真实 `.ext` 的加载 / 调用桥。真实 ARM 执行（150 槽函数表）尚未实现；本层只定义
 * 宿主注入点，Lua 启动脚本可据此完成 `_strCom(800/801)` 流程。
 */
export interface MythroadExtensionBridge {
  readonly loadExtension?: (
    input: MythroadExtensionInput,
    code: number,
  ) => number;
  readonly callExtension?: (
    input: MythroadExtensionInput,
    code: number,
  ) => MythroadExtensionCall;
}

/** 字符串指针登记 / 解析端口；真实 `.ext` 模式用 guest 内存实现。 */
export interface MythroadPointerStore {
  register(bytes: Uint8Array): number;
  resolve(pointer: number, length?: number): Uint8Array | undefined;
}

export type MythroadDrawCommand =
  | {
      readonly type: "clear";
      readonly r: number;
      readonly g: number;
      readonly b: number;
    }
  | {
      readonly type: "rect";
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly r: number;
      readonly g: number;
      readonly b: number;
    }
  | {
      readonly type: "line";
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly r: number;
      readonly g: number;
      readonly b: number;
    }
  | {
      readonly type: "point";
      readonly x: number;
      readonly y: number;
      readonly r: number;
      readonly g: number;
      readonly b: number;
    }
  | {
      readonly type: "text";
      readonly text: string;
      readonly x: number;
      readonly y: number;
      readonly r: number;
      readonly g: number;
      readonly b: number;
      readonly unicode: boolean;
      readonly font: number;
    }
  | {
      readonly type: "dispUp";
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly bitmapIndex: number;
    }
  | {
      readonly type: "dispUpEx";
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly type: "effect";
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly perr: number;
      readonly perg: number;
      readonly perb: number;
    };

export interface MythroadFirmwareOptions {
  /**
   * 覆盖 `GetSysInfo` 字段；未给出的字段使用默认设备档案（默认 `hsman/hstype = "sdk"`，
   * 让通用引导脚本跳过 `sdk_key.dat` 鉴权分支，宿主可注入真实设备信息）。
   */
  readonly sysinfo?: Partial<MythroadSysInfo>;
  readonly filesystem?: MythroadFileSystem;
  readonly extensions?: MythroadExtensionBridge;
  /** 可选的 guest 指针存储；缺省使用有界的内存登记表。 */
  readonly pointerStore?: MythroadPointerStore;
  /** 单调时钟（毫秒），用于 `_com(1)`、`TimerStart` 与 uptime。默认 `Date.now()`。 */
  readonly clock?: () => number;
  /** `GetDatetime` 的日期来源；默认 `new Date()`。 */
  readonly dateTime?: () => Date;
  readonly onExit?: () => void;
  readonly onDraw?: (command: MythroadDrawCommand) => void;
  /** `_mr_param` 的初始值；真实固件默认是空字符串。 */
  readonly parameter?: string;
  /** `_mr_entry` 的初始值；真实固件默认 `_dsm`。 */
  readonly entry?: string;
  readonly maxDrawCommands?: number;
  readonly maxRegisteredPointers?: number;
  readonly maxRegisteredBytes?: number;
  readonly maxOpenFiles?: number;
  readonly maxFileBytes?: number;
}

interface MythroadFileHandle {
  readonly name: string;
  data: Uint8Array;
  position: number;
  closed: boolean;
  dirty: boolean;
  readonly writable: boolean;
}

interface StringPackOperation {
  readonly code: string;
  readonly size: number;
  readonly littleEndian: boolean;
  readonly align: number;
}

const DEFAULT_MAX_DRAW_COMMANDS = 256;
const DEFAULT_MAX_REGISTERED_POINTERS = 4096;
const DEFAULT_MAX_REGISTERED_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_OPEN_FILES = 64;
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const DEFAULT_POINTER_BASE = 0x2000_0000;

function native(
  name: string,
  implementation: (vm: LuaVm, args: readonly LuaValue[]) => LuaValue[] | LuaValue | void,
): LuaNativeFunction {
  return new LuaNativeFunction(name, implementation);
}

function numberArg(vm: LuaVm, args: readonly LuaValue[], index: number, fallback = 0): number {
  const parsed = vm.toNumber(args[index]);
  return parsed === undefined ? fallback : parsed;
}

function stringArg(
  value: LuaValue,
  context: string,
): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return luaRawTostring(value);
  throw new LuaError(
    `${context} 需要字符串参数（实际为 ${luaTypeName(value)}）`,
  );
}

function byteStringBytes(value: LuaValue, context: string): Uint8Array {
  return stringToBytes(stringArg(value, context));
}

/** `_t` 的短类型名（与 Mythroad `mr_T_short_typenames` 对齐）。 */
export function mythroadShortTypeName(value: LuaValue): string {
  if (value === undefined) return "nil";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return "num";
  if (typeof value === "string") return "str";
  if (value instanceof LuaTable) return "tab";
  if (isLuaFunction(value)) return "func";
  return "obj";
}

function parsePackFormat(format: string): { readonly operations: StringPackOperation[] } {
  let index = 0;
  let littleEndian = true;
  if (format[index] === "<") {
    littleEndian = true;
    index += 1;
  } else if (format[index] === ">") {
    littleEndian = false;
    index += 1;
  }
  let align = 1;
  if (format[index] === "@") {
    index += 1;
    let digits = "";
    while (index < format.length && /\d/.test(format[index]!)) {
      digits += format[index];
      index += 1;
    }
    align = digits === "" ? 4 : Number.parseInt(digits, 10);
    if (!Number.isInteger(align) || align <= 0 || (align & (align - 1)) !== 0) {
      throw new LuaError("alignment must be 2^n");
    }
  }
  const operations: StringPackOperation[] = [];
  while (index < format.length) {
    const code = format[index]!;
    index += 1;
    if (code === " ") continue;
    if (code === "<" || code === ">" || code === "@") {
      throw new LuaError(`invalid format '${code}' (endianness/alignment must be first)`);
    }
    let digits = "";
    while (index < format.length && /\d/.test(format[index]!)) {
      digits += format[index];
      index += 1;
    }
    const explicitSize = digits === "" ? undefined : Number.parseInt(digits, 10);
    let size: number;
    switch (code) {
      case "b":
      case "B":
        size = 1;
        break;
      case "h":
      case "H":
        size = 2;
        break;
      case "i":
      case "I":
        size = 4;
        break;
      case "l":
      case "L": {
        const requested = explicitSize ?? 4;
        if (requested <= 0 || requested > 4) {
          throw new LuaError("invalid format size for 'l'/'L'");
        }
        size = requested;
        break;
      }
      case "x":
        size = 1;
        break;
      case "c": {
        size = explicitSize ?? 1;
        if (size < 0) throw new LuaError("invalid format size for 'c'");
        break;
      }
      case "s":
        size = 0;
        break;
      default:
        throw new LuaError(`invalid format '${code}'`);
    }
    operations.push({ code, size, littleEndian, align });
  }
  return { operations };
}

function operationAlignment(operation: StringPackOperation): number {
  if (operation.code === "c" || operation.code === "s") return 1;
  const toAlign = operation.size;
  const align = Math.min(toAlign, operation.align);
  if (align === 0 || (align & (align - 1)) !== 0) {
    throw new LuaError("alignment must be 2^n");
  }
  return align;
}

function packBytes(args: readonly LuaValue[]): string {
  const format = stringArg(args[0], "string.pack");
  const { operations } = parsePackFormat(format);
  const values = args.slice(1);
  let valueIndex = 0;
  const output: number[] = [];
  let offset = 0;
  for (const operation of operations) {
    const alignment = operationAlignment(operation);
    while (offset % alignment !== 0) {
      output.push(0);
      offset += 1;
    }
    switch (operation.code) {
      case "b":
      case "B":
      case "h":
      case "H":
      case "i":
      case "I":
      case "l":
      case "L": {
        const value = values[valueIndex];
        valueIndex += 1;
        if (typeof value !== "number") {
          throw new LuaError(
            `bad argument #${valueIndex + 1} to 'string.pack' (number expected)`,
          );
        }
        const start = output.length;
        for (let index = 0; index < operation.size; index += 1) output.push(0);
        writeIntegerAt(output, start, value, operation.size, operation.littleEndian);
        offset += operation.size;
        break;
      }
      case "x": {
        output.push(0);
        offset += 1;
        break;
      }
      case "c": {
        const value = values[valueIndex];
        valueIndex += 1;
        const bytes = byteStringBytes(value, "string.pack");
        for (let index = 0; index < operation.size; index += 1) {
          output.push(index < bytes.length ? bytes[index]! : 0);
        }
        offset += operation.size;
        break;
      }
      case "s": {
        const value = values[valueIndex];
        valueIndex += 1;
        const bytes = byteStringBytes(value, "string.pack");
        for (const byte of bytes) output.push(byte);
        output.push(0);
        offset += bytes.length + 1;
        break;
      }
      default:
        throw new LuaError(`unsupported format '${operation.code}'`);
    }
  }
  return bytesToString(Uint8Array.from(output));
}

function writeIntegerAt(
  bytes: number[],
  start: number,
  value: number,
  size: number,
  littleEndian: boolean,
): void {
  let remaining = value | 0;
  for (let index = 0; index < size; index += 1) {
    const byte = remaining & 0xff;
    if (littleEndian) {
      bytes[start + index] = byte;
    } else {
      bytes[start + size - 1 - index] = byte;
    }
    remaining >>>= 8;
  }
}

function readInteger(
  bytes: Uint8Array,
  start: number,
  size: number,
  littleEndian: boolean,
  signed: boolean,
): number {
  let value = 0;
  if (littleEndian) {
    for (let index = size - 1; index >= 0; index -= 1) {
      value = (value << 8) | bytes[start + index]!;
    }
  } else {
    for (let index = 0; index < size; index += 1) {
      value = (value << 8) | bytes[start + index]!;
    }
  }
  const raw = value >>> 0;
  if (!signed) return luaNumber(raw);
  if (size < 4) {
    const bits = size * 8;
    const signBit = 1 << (bits - 1);
    if ((raw & signBit) !== 0) {
      return luaNumber(raw - 2 ** bits);
    }
    return luaNumber(raw);
  }
  return luaNumber(raw | 0);
}

function unpackBytes(vm: LuaVm, args: readonly LuaValue[]): LuaValue[] {
  const format = stringArg(args[0], "string.unpack");
  const data = byteStringBytes(args[1], "string.unpack");
  const { operations } = parsePackFormat(format);
  let position = args[2] === undefined ? 0 : numberArg(vm, args, 2, 1) - 1;
  if (position < 0) position = 0;
  const results: LuaValue[] = [];
  for (const operation of operations) {
    const alignment = operationAlignment(operation);
    position = Math.ceil(position / alignment) * alignment;
    if (operation.code === "x") {
      position += 1;
      continue;
    }
    if (operation.code === "s") {
      let end = position;
      while (end < data.length && data[end] !== 0) end += 1;
      if (end >= data.length) {
        throw new LuaError("unfinished string in input");
      }
      results.push(bytesToString(data.subarray(position, end)));
      position = end + 1;
      continue;
    }
    if (position + operation.size > data.length) {
      throw new LuaError("string.unpack: input too short");
    }
    if (operation.code === "c") {
      results.push(bytesToString(data.subarray(position, position + operation.size)));
    } else {
      const signed = operation.code === operation.code.toLowerCase() && operation.code !== "x";
      results.push(
        luaNumber(
          readInteger(
            data,
            position,
            operation.size,
            operation.littleEndian,
            signed,
          ),
        ),
      );
    }
    position += operation.size;
  }
  results.push(luaNumber(position + 1));
  return results;
}

export class MythroadFirmware {
  readonly vm: LuaVm;
  readonly #options: MythroadFirmwareOptions;
  #installed = false;
  #exited = false;
  #bi = 0;
  #soundOn = 0;
  #shakeOn = 0;
  #gcThreshold = 0;
  #timerRunWithoutPause = false;
  #sleepRequests = 0;
  #screenWidth: number;
  #screenHeight: number;
  readonly #vmver: number;
  readonly #chw: number;
  readonly #chh: number;
  readonly #ascw: number;
  readonly #asch: number;
  readonly #packName: string;
  readonly #hsman: string;
  readonly #hstype: string;
  readonly #imei: string;
  readonly #imsi: string;
  readonly #hsver: number;
  readonly #clock: () => number;
  readonly #dateTime: () => Date;
  readonly #maxDrawCommands: number;
  readonly #maxRegisteredPointers: number;
  readonly #maxRegisteredBytes: number;
  readonly #maxOpenFiles: number;
  readonly #maxFileBytes: number;
  #drawCommands: MythroadDrawCommand[] = [];
  #droppedDrawCommands = 0;
  #pointers = new Map<number, Uint8Array>();
  #nextPointer = DEFAULT_POINTER_BASE;
  #registeredBytes = 0;
  #fileCache = new Map<string, Uint8Array>();
  #openFiles = new Map<LuaTable, MythroadFileHandle>();
  #closedFiles = new WeakSet<LuaTable>();
  #timerCallbackName: string | undefined;
  #timerIntervalMs = 0;
  #timerDueAt: number | undefined;
  #timerRunning = false;

  constructor(vm: LuaVm, options: MythroadFirmwareOptions = {}) {
    this.vm = vm;
    this.#options = options;
    const sysinfo = options.sysinfo ?? {};
    this.#vmver = luaNumber(sysinfo.vmver ?? 1968);
    this.#screenWidth = luaNumber(sysinfo.scrw ?? 240);
    this.#screenHeight = luaNumber(sysinfo.scrh ?? 320);
    this.#chw = luaNumber(sysinfo.chw ?? 16);
    this.#chh = luaNumber(sysinfo.chh ?? 16);
    this.#ascw = luaNumber(sysinfo.ascw ?? 8);
    this.#asch = luaNumber(sysinfo.asch ?? 16);
    this.#packName = sysinfo.packname ?? "";
    this.#hsman = sysinfo.hsman ?? "sdk";
    this.#hstype = sysinfo.hstype ?? "sdk";
    this.#imei = sysinfo.IMEI ?? "000000000000000";
    this.#imsi = sysinfo.IMSI ?? "000000000000000";
    this.#hsver = luaNumber(sysinfo.hsver ?? 0);
    const startedAt = Date.now();
    this.#clock = options.clock ?? (() => Math.max(0, Date.now() - startedAt));
    this.#dateTime = options.dateTime ?? (() => new Date());
    this.#maxDrawCommands = positiveInteger(options.maxDrawCommands, DEFAULT_MAX_DRAW_COMMANDS);
    this.#maxRegisteredPointers = positiveInteger(
      options.maxRegisteredPointers,
      DEFAULT_MAX_REGISTERED_POINTERS,
    );
    this.#maxRegisteredBytes = positiveInteger(
      options.maxRegisteredBytes,
      DEFAULT_MAX_REGISTERED_BYTES,
    );
    this.#maxOpenFiles = positiveInteger(options.maxOpenFiles, DEFAULT_MAX_OPEN_FILES);
    this.#maxFileBytes = positiveInteger(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
  }

  get exited(): boolean {
    return this.#exited;
  }

  get bi(): number {
    return this.#bi;
  }

  get screenWidth(): number {
    return this.#screenWidth;
  }

  get screenHeight(): number {
    return this.#screenHeight;
  }

  get drawCommands(): readonly MythroadDrawCommand[] {
    return this.#drawCommands;
  }

  get droppedDrawCommands(): number {
    return this.#droppedDrawCommands;
  }

  get sleepRequests(): number {
    return this.#sleepRequests;
  }

  get gcThreshold(): number {
    return this.#gcThreshold;
  }

  get soundOn(): number {
    return this.#soundOn;
  }

  get shakeOn(): number {
    return this.#shakeOn;
  }

  get timerRunWithoutPause(): boolean {
    return this.#timerRunWithoutPause;
  }

  get timerState(): {
    readonly running: boolean;
    readonly intervalMs: number;
    readonly callbackName: string | undefined;
    readonly dueAtMs: number | undefined;
  } {
    return {
      running: this.#timerRunning,
      intervalMs: this.#timerIntervalMs,
      callbackName: this.#timerCallbackName,
      dueAtMs: this.#timerDueAt,
    };
  }

  /** 在 VM 全局表安装固件 API；重复调用无副作用。调用前应先安装基础标准库。 */
  install(): this {
    if (this.#installed) return this;
    if (!(this.vm.getGlobal("string") instanceof LuaTable)) {
      throw new Error("MythroadFirmware 需要先安装基础标准库（string 表不存在）");
    }
    this.#installed = true;
    this.vm.setGlobal("_mr_param", this.#options.parameter ?? "");
    this.vm.setGlobal("_mr_entry", this.#options.entry ?? "_dsm");
    this.#installStringExtensions();
    this.#installFileLibrary();
    this.#installSystem();
    this.#installDrawing();
    this.#installTimers();
    return this;
  }

  /** 登记一段字节并返回可用于 `string.pack` / `_strCom` 的指针令牌。 */
  registerBytes(bytes: Uint8Array): number {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError("registerBytes 需要 Uint8Array");
    }
    if (this.#options.pointerStore !== undefined) {
      return this.#options.pointerStore.register(bytes);
    }
    if (this.#pointers.size >= this.#maxRegisteredPointers) {
      throw new LuaError("字符串指针区已满");
    }
    if (this.#registeredBytes + bytes.length > this.#maxRegisteredBytes) {
      throw new LuaError("字符串指针区超出字节上限");
    }
    const pointer = this.#nextPointer;
    this.#nextPointer += 16;
    if (this.#nextPointer > 0x7fff_fff0) {
      throw new LuaError("字符串指针区地址耗尽");
    }
    const copy = new Uint8Array(bytes);
    this.#pointers.set(pointer, copy);
    this.#registeredBytes += copy.length;
    return pointer;
  }

  /** 解析 `string.subV` / `string.unpack` 产出的指针令牌。 */
  resolveBytes(pointer: number, length?: number): Uint8Array | undefined {
    if (this.#options.pointerStore !== undefined) {
      return this.#options.pointerStore.resolve(pointer, length);
    }
    const registered = this.#pointers.get(pointer >>> 0);
    if (registered === undefined) return undefined;
    if (length === undefined) return registered;
    if (!Number.isInteger(length) || length < 0 || length > registered.length) {
      throw new LuaError("字符串指针范围越界");
    }
    return registered.subarray(0, length);
  }

  /** 触发到期的单一定时器；返回是否真的调用了回调。 */
  pollTimer(now: number = this.#clock()): boolean {
    if (!this.#timerRunning || this.#timerDueAt === undefined) return false;
    if (now < this.#timerDueAt) return false;
    const callbackName = this.#timerCallbackName;
    this.#timerRunning = false;
    this.#timerDueAt = undefined;
    if (callbackName === undefined) return false;
    const callback = this.vm.getGlobal(callbackName);
    if (!isLuaFunction(callback)) return false;
    this.vm.call(callback, []);
    return true;
  }

  /** 暂停/恢复时平移单个 Lua 定时器到期时刻。 */
  shiftTimer(deltaMs: number): void {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0) return;
    if (this.#timerRunning && this.#timerDueAt !== undefined) {
      this.#timerDueAt += deltaMs;
    }
  }

  /** 停止 Lua 定时器（会话 stop）。 */
  stopTimer(): void {
    this.#timerRunning = false;
    this.#timerDueAt = undefined;
  }

  #installStringExtensions(): void {
    const stringTable = this.vm.getGlobal("string");
    if (!(stringTable instanceof LuaTable)) {
      throw new Error("MythroadFirmware 需要先安装基础标准库（string 表不存在）");
    }
    stringTable.rawSet(
      "subV",
      native("string.subV", (_vm, args) => {
        const bytes = byteStringBytes(args[0], "string.subV");
        const pointer = this.registerBytes(bytes);
        return [luaNumber(pointer), luaNumber(bytes.length)];
      }),
    );
    stringTable.rawSet(
      "pack",
      native("string.pack", (_vm, args) => [packBytes(args)]),
    );
    stringTable.rawSet(
      "unpack",
      native("string.unpack", (vm, args) => unpackBytes(vm, args)),
    );
  }

  #installFileLibrary(): void {
    const file = new LuaTable();
    file.rawSet(
      "open",
      native("file.open", (_vm, args) => {
        const name = stringArg(args[0], "file.open");
        const mode = numberArg(_vm, args, 1, 1);
        if (this.#openFiles.size >= this.#maxOpenFiles) {
          return [undefined, "too many open files", 1];
        }
        const writable = (mode & 2) !== 0 || (mode & 4) !== 0;
        const create = (mode & 8) !== 0 || (mode & 16) !== 0;
        const recreate = (mode & 16) !== 0;
        let data = recreate ? new Uint8Array(0) : this.#readFileBytes(name);
        let dirty = recreate;
        if (data === undefined) {
          if (!create) {
            return [undefined, `file err: ${name}: 1`, 1];
          }
          data = new Uint8Array(0);
          dirty = true;
        }
        const handle: MythroadFileHandle = {
          name,
          data: new Uint8Array(data),
          position: 0,
          closed: false,
          dirty,
          writable,
        };
        const table = new LuaTable();
        const requireOpen = (): MythroadFileHandle => {
          if (handle.closed) throw new LuaError("attempt to use a closed file");
          return handle;
        };
        table.rawSet(
          "read",
          native("file:read", (_vm, readArgs) => {
            const current = requireOpen();
            const results: LuaValue[] = [];
            let hasNumericArg = false;
            for (let index = 1; index < readArgs.length; index += 1) {
              const value = readArgs[index];
              if (typeof value !== "number") continue;
              hasNumericArg = true;
              const requested = Math.max(0, luaNumber(value));
              if (requested === 0) {
                results.push("");
                continue;
              }
              if (current.position >= current.data.length) {
                results.push(undefined);
                break;
              }
              const end = Math.min(current.position + requested, current.data.length);
              results.push(bytesToString(current.data.subarray(current.position, end)));
              current.position = end;
            }
            if (!hasNumericArg) {
              if (current.position >= current.data.length) return [undefined];
              const rest = current.data.subarray(current.position);
              current.position = current.data.length;
              return [bytesToString(rest)];
            }
            return results;
          }),
        );
        table.rawSet(
          "write",
          native("file:write", (_vm, writeArgs) => {
            const current = requireOpen();
            if (!current.writable) {
              return [undefined, "file err: read-only", 1];
            }
            const parts: Uint8Array[] = [];
            let total = 0;
            for (let index = 1; index < writeArgs.length; index += 1) {
              const bytes = byteStringBytes(writeArgs[index], "file:write");
              parts.push(bytes);
              total += bytes.length;
            }
            const required = current.position + total;
            if (Math.max(current.data.length, required) > this.#maxFileBytes) {
              throw new LuaError("文件大小超过上限");
            }
            const target = new Uint8Array(Math.max(current.data.length, required));
            target.set(current.data);
            let offset = current.position;
            for (const part of parts) {
              target.set(part, offset);
              offset += part.length;
            }
            current.data = target;
            current.position = offset;
            current.dirty = true;
            if (!this.#writeFileBytes(current.name, current.data)) {
              return [undefined, "file err: write failed", 1];
            }
            current.dirty = false;
            return [true];
          }),
        );
        table.rawSet(
          "seek",
          native("file:seek", (_vm, seekArgs) => {
            const current = requireOpen();
            const whence = numberArg(_vm, seekArgs, 1, 0);
            const passedOffset = numberArg(_vm, seekArgs, 2, 0);
            let target: number;
            if (whence === 0) target = passedOffset;
            else if (whence === 1) target = current.position + passedOffset;
            else if (whence === 2) target = current.data.length + passedOffset;
            else return [undefined, "file err: invalid whence", 1];
            if (target < 0 || target > current.data.length) {
              return [undefined, "file err: seek out of range", 1];
            }
            current.position = target;
            return [luaNumber(passedOffset)];
          }),
        );
        table.rawSet(
          "close",
          native("file.close", () => {
            this.#closeHandle(table, handle);
            return [true];
          }),
        );
        this.#openFiles.set(table, handle);
        return [table];
      }),
    );
    file.rawSet(
      "readAll",
      native("file.readAll", (_vm, args) => {
        const name = stringArg(args[0], "file.readAll");
        const data = this.#readFileBytes(name);
        return data === undefined ? [] : [bytesToString(data)];
      }),
    );
    file.rawSet(
      "state",
      native("file.state", (_vm, args) => {
        const handle = args[0];
        if (!(handle instanceof LuaTable)) return [luaNumber(2)];
        if (this.#closedFiles.has(handle)) return [luaNumber(1)];
        if (this.#openFiles.has(handle)) return [luaNumber(0)];
        return [luaNumber(2)];
      }),
    );
    file.rawSet(
      "close",
      native("file.close", (_vm, args) => {
        const handle = args[0];
        if (!(handle instanceof LuaTable)) {
          throw new LuaError("file.close 需要文件句柄");
        }
        if (this.#closedFiles.has(handle)) {
          throw new LuaError("attempt to use a closed file");
        }
        const current = this.#openFiles.get(handle);
        if (current === undefined) {
          throw new LuaError("bad file");
        }
        this.#closeHandle(handle, current);
        return [true];
      }),
    );
    this.vm.setGlobal("file", file);

    const sys = new LuaTable();
    const getUptime = native("sys.getuptime", () => [luaNumber(this.#clock())]);
    sys.rawSet("getuptime", getUptime);
    sys.rawSet("getUptime", getUptime);
    const getFileLen = native("sys.getFileLen", (_vm, args) => {
      const name = stringArg(args[0], "sys.getFileLen");
      return [luaNumber(this.#readFileBytes(name)?.length ?? 0)];
    });
    sys.rawSet("getFileLen", getFileLen);
    sys.rawSet("getfilelen", getFileLen);
    const getFileInfo = native("sys.getFileInfo", (_vm, args) => {
      const name = stringArg(args[0], "sys.getFileInfo");
      return [luaNumber(this.#fileExists(name) ? 1 : 8)];
    });
    sys.rawSet("getFileInfo", getFileInfo);
    sys.rawSet("getfileinfo", getFileInfo);
    const getInfo = native("sys.getInfo", () => [this.#buildSysInfo()]);
    sys.rawSet("getInfo", getInfo);
    sys.rawSet("getinfo", getInfo);
    const datetime = native("sys.datetime", () => [this.#buildDateTime()]);
    sys.rawSet("datetime", datetime);
    this.vm.setGlobal("sys", sys);
  }

  #installSystem(): void {
    const com = native("_com", (_vm, args) => [luaNumber(this.#handleCom(args))]);
    const strCom = native("_strCom", (_vm, args) => this.#handleStrCom(args));
    this.vm.setGlobal("_com", com);
    this.vm.setGlobal("TestCom", com);
    this.vm.setGlobal("_strCom", strCom);
    this.vm.setGlobal("TestCom1", strCom);

    const getSysInfo = native("GetSysInfo", () => [this.#buildSysInfo()]);
    this.vm.setGlobal("GetSysInfo", getSysInfo);
    const getDatetime = native("GetDatetime", () => [this.#buildDateTime()]);
    this.vm.setGlobal("GetDatetime", getDatetime);

    this.vm.setGlobal(
      "_t",
      native("_t", (_vm, args) => [mythroadShortTypeName(args[0])]),
    );
    this.vm.setGlobal(
      "_gc",
      native("_gc", (_vm, args) => {
        this.#gcThreshold = numberArg(_vm, args, 0, 0);
        return [luaNumber(0)];
      }),
    );
    this.vm.setGlobal(
      "_error",
      native("_error", (_vm, args) => {
        const value = args[0];
        if (value === undefined) return [];
        const text = typeof value === "string" ? value : luaRawTostring(value);
        throw new LuaError(text, value);
      }),
    );
    const exit = native("Exit", () => {
      this.#exited = true;
      this.#options.onExit?.();
      throw new LuaError(MYTHROAD_EXIT_MESSAGE, MYTHROAD_EXIT_MESSAGE);
    });
    this.vm.setGlobal("Exit", exit);
    this.vm.setGlobal("_exit", exit);

    const getRand = native("GetRand", (_vm, args) => {
      const limit = luaNumber(numberArg(_vm, args, 0, 0));
      if (limit === 0) return [luaNumber(0)];
      return [luaNumber(this.vm.nextRandom() % Math.abs(limit))];
    });
    this.vm.setGlobal("_rand", getRand);
    this.vm.setGlobal("GetRand", getRand);
    this.vm.setGlobal(
      "_mod",
      native("_mod", (vm, args) => {
        const left = numberArg(vm, args, 0, 0);
        const right = numberArg(vm, args, 1, 0);
        if (right === 0) throw new LuaError("attempt to divide by zero");
        return [luaNumber(left % right)];
      }),
    );
    this.vm.setGlobal(
      "_and",
      native("_and", (vm, args) => [
        luaNumber(numberArg(vm, args, 0, 0) & numberArg(vm, args, 1, 0)),
      ]),
    );
    this.vm.setGlobal(
      "_or",
      native("_or", (vm, args) => [
        luaNumber(numberArg(vm, args, 0, 0) | numberArg(vm, args, 1, 0)),
      ]),
    );
    this.vm.setGlobal(
      "_xor",
      native("_xor", (vm, args) => [
        luaNumber(numberArg(vm, args, 0, 0) ^ numberArg(vm, args, 1, 0)),
      ]),
    );
    this.vm.setGlobal(
      "_not",
      native("_not", (vm, args) => [luaNumber(numberArg(vm, args, 0, 0) === 0 ? 1 : 0)]),
    );
  }

  #installDrawing(): void {
    const clear = native("_clearScr", (vm, args) => {
      this.#recordDraw({
        type: "clear",
        r: numberArg(vm, args, 0, 0) & 0xff,
        g: numberArg(vm, args, 1, 0) & 0xff,
        b: numberArg(vm, args, 2, 0) & 0xff,
      });
      return [];
    });
    const rect = native("_drawRect", (vm, args) => {
      this.#recordDraw({
        type: "rect",
        x: numberArg(vm, args, 0, 0),
        y: numberArg(vm, args, 1, 0),
        width: numberArg(vm, args, 2, 0),
        height: numberArg(vm, args, 3, 0),
        r: numberArg(vm, args, 4, 0) & 0xff,
        g: numberArg(vm, args, 5, 0) & 0xff,
        b: numberArg(vm, args, 6, 0) & 0xff,
      });
      return [];
    });
    const point = native("_drawPoint", (vm, args) => {
      this.#recordDraw({
        type: "point",
        x: numberArg(vm, args, 0, 0),
        y: numberArg(vm, args, 1, 0),
        r: numberArg(vm, args, 2, 0) & 0xff,
        g: numberArg(vm, args, 3, 0) & 0xff,
        b: numberArg(vm, args, 4, 0) & 0xff,
      });
      return [];
    });
    const line = native("_drawLine", (vm, args) => {
      this.#recordDraw({
        type: "line",
        x1: numberArg(vm, args, 0, 0),
        y1: numberArg(vm, args, 1, 0),
        x2: numberArg(vm, args, 2, 0),
        y2: numberArg(vm, args, 3, 0),
        r: numberArg(vm, args, 4, 0) & 0xff,
        g: numberArg(vm, args, 5, 0) & 0xff,
        b: numberArg(vm, args, 6, 0) & 0xff,
      });
      return [];
    });
    const text = native("_drawText", (vm, args) => {
      const raw = args[0];
      this.#recordDraw({
        type: "text",
        text: typeof raw === "string" ? raw : luaRawTostring(raw),
        x: numberArg(vm, args, 1, 0),
        y: numberArg(vm, args, 2, 0),
        r: numberArg(vm, args, 3, 0) & 0xff,
        g: numberArg(vm, args, 4, 0) & 0xff,
        b: numberArg(vm, args, 5, 0) & 0xff,
        unicode: args[6] !== undefined && args[6] !== false && args[6] !== 0,
        font: numberArg(vm, args, 7, 1),
      });
      return [];
    });
    const dispUp = native("_dispUp", (vm, args) => {
      this.#recordDraw({
        type: "dispUp",
        x: numberArg(vm, args, 0, 0),
        y: numberArg(vm, args, 1, 0),
        width: numberArg(vm, args, 2, 0),
        height: numberArg(vm, args, 3, 0),
        bitmapIndex: numberArg(vm, args, 4, 0),
      });
      return [];
    });
    const dispUpEx = native("_dispUpEx", (vm, args) => {
      this.#recordDraw({
        type: "dispUpEx",
        x: numberArg(vm, args, 0, 0),
        y: numberArg(vm, args, 1, 0),
        width: numberArg(vm, args, 2, 0),
        height: numberArg(vm, args, 3, 0),
      });
      return [];
    });
    const effect = native("_effSetCon", (vm, args) => {
      this.#recordDraw({
        type: "effect",
        x: numberArg(vm, args, 0, 0),
        y: numberArg(vm, args, 1, 0),
        width: numberArg(vm, args, 2, 0),
        height: numberArg(vm, args, 3, 0),
        perr: numberArg(vm, args, 4, 0),
        perg: numberArg(vm, args, 5, 0),
        perb: numberArg(vm, args, 6, 0),
      });
      return [];
    });
    for (const [name, fn] of [
      ["_clearScr", clear],
      ["ClearScreen", clear],
      ["_drawRect", rect],
      ["DrawRect", rect],
      ["_drawPoint", point],
      ["DrawPoint", point],
      ["_drawLine", line],
      ["DrawLine", line],
      ["_drawText", text],
      ["DrawText", text],
      ["_dispUp", dispUp],
      ["_dispUpEx", dispUpEx],
      ["DispUpEx", dispUpEx],
      ["_effSetCon", effect],
      ["EffSetCon", effect],
    ] as const) {
      this.vm.setGlobal(name, fn);
    }
  }

  #installTimers(): void {
    const timerStart = native("TimerStart", (vm, args) => {
      const interval = numberArg(vm, args, 1, 0) & 0xffff;
      const callback = args[2];
      this.#timerCallbackName =
        typeof callback === "string" ? callback : luaRawTostring(callback);
      if (callback === undefined) this.#timerCallbackName = undefined;
      this.#timerIntervalMs = interval;
      this.#timerDueAt = this.#clock() + interval;
      this.#timerRunning = true;
      return [luaNumber(0)];
    });
    const timerStop = native("TimerStop", () => {
      this.#timerRunning = false;
      this.#timerDueAt = undefined;
      return [luaNumber(0)];
    });
    this.vm.setGlobal("TimerStart", timerStart);
    this.vm.setGlobal("_timerStart", timerStart);
    this.vm.setGlobal("TimerStop", timerStop);
    this.vm.setGlobal("_timerStop", timerStop);
  }

  #handleCom(args: readonly LuaValue[]): number {
    const code = numberArg(this.vm, args, 0, 0);
    const input = numberArg(this.vm, args, 1, 0);
    switch (code) {
      case 1:
        return luaNumber(this.#clock());
      case 100:
      case 101:
      case 102:
        return 0;
      case 200:
      case 201:
        return 0;
      case 300:
        this.#soundOn = input;
        return 0;
      case 301:
        this.#shakeOn = input;
        return 0;
      case 302:
        this.#bi |= MYTHROAD_FLAGS.RI;
        return 0;
      case 303:
        this.#bi &= ~MYTHROAD_FLAGS.RI;
        return 0;
      case 304:
        this.#bi |= MYTHROAD_FLAGS.EI;
        return 0;
      case 305:
        this.#bi &= ~MYTHROAD_FLAGS.EI;
        return 0;
      case 400:
        this.#sleepRequests += 1;
        return 0;
      case 401: {
        const old = this.#screenWidth;
        this.#screenWidth = luaNumber(input);
        return luaNumber(old);
      }
      case 403:
        this.#gcThreshold = luaNumber(input);
        return 0;
      case 406: {
        const old = this.#screenHeight;
        this.#screenHeight = luaNumber(input);
        return luaNumber(old);
      }
      case 407:
        this.#timerRunWithoutPause = input !== 0;
        return 0;
      case 3629:
        if (input === 2913) this.#bi |= MYTHROAD_FLAGS.BI;
        return 0;
      case 3921:
        if (input === 98352) this.#bi |= MYTHROAD_FLAGS.AI;
        return 0;
      case 3251:
        if (input === 648826) this.#bi &= ~MYTHROAD_FLAGS.AI;
        return 0;
      default:
        return 0;
    }
  }

  #handleStrCom(args: readonly LuaValue[]): LuaValue[] {
    const code = numberArg(this.vm, args, 0, 0);
    switch (code) {
      case 601: {
        const name = stringArg(args[1], "_strCom(601)");
        const data = this.#readFileBytes(name);
        return [data === undefined ? undefined : bytesToString(data)];
      }
      case 602: {
        const name = stringArg(args[1], "_strCom(602)");
        return [this.#fileExists(name) ? luaNumber(0) : undefined];
      }
      case 800:
      case 802: {
        const loadCode = numberArg(this.vm, args, 2, 0);
        const input = this.#strComInput(args[1], code);
        const result =
          this.#options.extensions?.loadExtension?.(input, loadCode) ?? -1;
        return [luaNumber(result)];
      }
      case 801: {
        const callCode = numberArg(this.vm, args, 2, 0);
        const input = this.#strComInput(args[1], code);
        const extensions = this.#options.extensions;
        if (extensions?.callExtension === undefined) {
          throw new LuaError(
            `Mythroad 扩展调用桥尚未实现（_strCom 801 code=${callCode}）`,
          );
        }
        const result = extensions.callExtension(input, callCode);
        return [bytesToString(result.output ?? new Uint8Array(0)), luaNumber(result.returnValue)];
      }
      default:
        return [luaNumber(0)];
    }
  }

  #strComInput(value: LuaValue, code: number): MythroadExtensionInput {
    if (typeof value === "string" || typeof value === "number") {
      const bytes = stringToBytes(stringArg(value, `_strCom(${code})`));
      return { bytes, length: bytes.length };
    }
    if (value instanceof LuaTable) {
      const pointer = numberArg(this.vm, [value.rawGet(1)], 0, 0);
      const lengthValue = value.rawGet(2);
      const length =
        lengthValue === undefined ? 0 : numberArg(this.vm, [lengthValue], 0, 0);
      const bytes =
        pointer === 0 ? undefined : this.resolveBytes(pointer, length);
      return { bytes, pointer, length };
    }
    throw new LuaError(
      `_strCom(${code}) 需要字符串或 {ptr,len} 表（实际为 ${luaTypeName(value)}）`,
    );
  }

  #buildSysInfo(): LuaTable {
    const info = new LuaTable();
    info.rawSet("vmver", luaNumber(this.#vmver));
    info.rawSet("scrw", luaNumber(this.#screenWidth));
    info.rawSet("scrh", luaNumber(this.#screenHeight));
    info.rawSet("ScreenW", luaNumber(this.#screenWidth));
    info.rawSet("ScreenH", luaNumber(this.#screenHeight));
    info.rawSet("chw", luaNumber(this.#chw));
    info.rawSet("chh", luaNumber(this.#chh));
    info.rawSet("ChineseWidth", luaNumber(this.#chw));
    info.rawSet("ChineseHigh", luaNumber(this.#chh));
    info.rawSet("ascw", luaNumber(this.#ascw));
    info.rawSet("asch", luaNumber(this.#asch));
    info.rawSet("EnglishWidth", luaNumber(this.#ascw));
    info.rawSet("EnglishHigh", luaNumber(this.#asch));
    info.rawSet("packname", this.#packName);
    info.rawSet("PackName", this.#packName);
    info.rawSet("hsman", this.#hsman);
    info.rawSet("hstype", this.#hstype);
    info.rawSet("IMEI", this.#imei);
    info.rawSet("IMSI", this.#imsi);
    info.rawSet("hsver", luaNumber(this.#hsver));
    return info;
  }

  #buildDateTime(): LuaTable {
    const date = this.#dateTime();
    const table = new LuaTable();
    table.rawSet("year", luaNumber(date.getFullYear()));
    table.rawSet("mon", luaNumber(date.getMonth() + 1));
    table.rawSet("day", luaNumber(date.getDate()));
    table.rawSet("hour", luaNumber(date.getHours()));
    table.rawSet("min", luaNumber(date.getMinutes()));
    table.rawSet("sec", luaNumber(date.getSeconds()));
    return table;
  }

  #readFileBytes(name: string): Uint8Array | undefined {
    const cached = this.#fileCache.get(name);
    if (cached !== undefined) return cached;
    const reader = this.#options.filesystem?.read;
    if (reader === undefined) return undefined;
    const data = reader(name);
    if (data === undefined) return undefined;
    if (!(data instanceof Uint8Array)) {
      throw new TypeError(`filesystem.read(${name}) 需要返回 Uint8Array 或 undefined`);
    }
    this.#fileCache.set(name, data);
    return data;
  }

  #fileExists(name: string): boolean {
    if (this.#fileCache.has(name)) return true;
    const filesystem = this.#options.filesystem;
    if (filesystem?.exists !== undefined) return filesystem.exists(name);
    return this.#readFileBytes(name) !== undefined;
  }

  #writeFileBytes(name: string, data: Uint8Array): boolean {
    const writer = this.#options.filesystem?.write;
    if (writer === undefined) {
      this.#fileCache.set(name, new Uint8Array(data));
      return true;
    }
    const written = writer(name, data);
    if (written) this.#fileCache.set(name, new Uint8Array(data));
    return written;
  }

  #closeHandle(table: LuaTable, handle: MythroadFileHandle): void {
    if (handle.closed) throw new LuaError("attempt to use a closed file");
    if (handle.dirty && handle.writable) {
      if (!this.#writeFileBytes(handle.name, handle.data)) {
        throw new LuaError("file err: write failed");
      }
    }
    handle.dirty = false;
    handle.closed = true;
    this.#openFiles.delete(table);
    this.#closedFiles.add(table);
  }

  #recordDraw(command: MythroadDrawCommand): void {
    this.#drawCommands.push(command);
    this.#options.onDraw?.(command);
    if (this.#drawCommands.length > this.#maxDrawCommands) {
      this.#drawCommands.shift();
      this.#droppedDrawCommands += 1;
    }
  }
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`需要正整数，实际为 ${String(value)}`);
  }
  return value;
}

/** 创建并安装 Mythroad 固件层的便捷入口；调用前需已安装基础标准库。 */
export function installMythroadFirmware(
  vm: LuaVm,
  options: MythroadFirmwareOptions = {},
): MythroadFirmware {
  return new MythroadFirmware(vm, options).install();
}
