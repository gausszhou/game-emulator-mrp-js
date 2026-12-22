/**
 * MRP 模拟器 —— Mythroad Lua 5.0 运行时值模型（表 / 闭包 / 原生函数 / upvalue）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 值表示：
 *   - Lua `nil` → `undefined`；boolean / number / string 直接使用 JS 原始值；
 *   - number 采用 Mythroad 32 位有符号整数语义（4 字节常量，无浮点 double）；
 *   - string 为 0..255 字节串（JS 字符串每个 charCode 对应一个字节，便于 GBK 原样
 *     传递与 `string.sub` 等字节操作）；
 *   - table / 闭包 / 原生函数使用类实例，引用语义相等。
 */

import type { LuaProto } from "./chunk.ts";
import type { LuaVm } from "./vm.ts";

export type LuaPrimitive = undefined | boolean | number | string;

export type LuaValue =
  | LuaPrimitive
  | LuaTable
  | LuaClosure
  | LuaNativeFunction;

export type LuaKey = Exclude<LuaValue, undefined>;

export type LuaFunction = LuaClosure | LuaNativeFunction;

/** Lua 运行时错误；`luaValue` 为 `error()` 抛出的原始值。 */
export class LuaError extends Error {
  readonly luaValue: LuaValue;

  constructor(message: string, luaValue?: LuaValue, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "LuaError";
    this.luaValue = luaValue === undefined ? message : luaValue;
  }
}

/** 指令预算耗尽（不可被 Lua `pcall` 捕获，防止无限循环绕开预算）。 */
export class LuaBudgetError extends Error {
  constructor(message = "Lua 指令预算耗尽") {
    super(message);
    this.name = "LuaBudgetError";
  }
}

export function isLuaFunction(value: LuaValue): value is LuaFunction {
  return value instanceof LuaClosure || value instanceof LuaNativeFunction;
}

export function luaTruthy(value: LuaValue): boolean {
  return value !== undefined && value !== false;
}

/** 32 位有符号整数归约（Mythroad lua_Number 语义，-0 归一为 0）。 */
export function luaNumber(value: number): number {
  const normalized = value | 0;
  return normalized === 0 ? 0 : normalized;
}

export function luaTypeName(value: LuaValue): string {
  if (value === undefined) return "nil";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (typeof value === "string") return "string";
  if (value instanceof LuaTable) return "table";
  if (value instanceof LuaClosure || value instanceof LuaNativeFunction) {
    return "function";
  }
  return "userdata";
}

const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

/** 稳定的对象显示地址（用于 tostring / 错误信息）。 */
export function luaObjectAddress(value: object): string {
  let id = objectIds.get(value);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(value, id);
  }
  return `0x${(0x1000_0000 + id * 16).toString(16)}`;
}

export function luaRawTostring(value: LuaValue): string {
  if (value === undefined) return "nil";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(luaNumber(value));
  if (typeof value === "string") return value;
  if (value instanceof LuaTable) return `table: ${luaObjectAddress(value)}`;
  if (value instanceof LuaClosure || value instanceof LuaNativeFunction) {
    return `function: ${luaObjectAddress(value)}`;
  }
  return "userdata: (?)";
}

function normalizeKey(key: LuaKey): LuaKey {
  if (typeof key === "number") {
    if (Number.isNaN(key)) {
      throw new LuaError("table index is NaN");
    }
    return luaNumber(key);
  }
  return key;
}

/**
 * Lua 表：Map 存储 + 可选 metatable；nil 值等价于键不存在。
 *
 * 迭代顺序：正整数键 1..n 升序（数组部分优先），其余键按插入顺序；供 `next` /
 * `pairs` 使用。metamethod（`__index` / `__newindex`）由 `LuaVm` 在读写时处理。
 */
export class LuaTable {
  readonly #entries = new Map<LuaKey, LuaValue>();
  metatable: LuaTable | undefined;

  rawGet(key: LuaValue): LuaValue {
    if (key === undefined) return undefined;
    return this.#entries.get(normalizeKey(key));
  }

  rawSet(key: LuaValue, value: LuaValue): void {
    if (key === undefined) {
      throw new LuaError("table index is nil");
    }
    const normalized = normalizeKey(key);
    if (value === undefined) {
      this.#entries.delete(normalized);
    } else {
      this.#entries.set(normalized, value);
    }
  }

  rawHas(key: LuaValue): boolean {
    if (key === undefined) return false;
    return this.#entries.has(normalizeKey(key));
  }

  /** 原始条目数（含非数组部分）。 */
  get size(): number {
    return this.#entries.size;
  }

  /** 按数组部分升序 + 其余插入顺序返回 [key, value] 副本。 */
  rawEntries(): Array<[LuaKey, LuaValue]> {
    const numeric: LuaKey[] = [];
    const others: LuaKey[] = [];
    for (const key of this.#entries.keys()) {
      if (typeof key === "number" && Number.isInteger(key) && key >= 1) {
        numeric.push(key);
      } else {
        others.push(key);
      }
    }
    numeric.sort((a, b) => (a as number) - (b as number));
    const result: Array<[LuaKey, LuaValue]> = [];
    for (const key of [...numeric, ...others]) {
      result.push([key, this.#entries.get(key)]);
    }
    return result;
  }

  /** 简化的 `table.getn`：从 1 起连续非 nil 的最大整数下标。 */
  length(): number {
    let count = 0;
    while (this.#entries.has(count + 1)) count += 1;
    return count;
  }

  clear(): void {
    this.#entries.clear();
  }
}

/** upvalue 槽：可指向某个活动栈帧的寄存器（open），关闭时拷贝为值（closed）。 */
export class LuaUpvalue {
  #frame: { readonly regs: LuaValue[] } | undefined;
  #index = 0;
  #value: LuaValue = undefined;

  private constructor(frame: { readonly regs: LuaValue[] } | undefined, index: number) {
    this.#frame = frame;
    this.#index = index;
  }

  static open(frame: { readonly regs: LuaValue[] }, index: number): LuaUpvalue {
    const existing = (frame as { openUpvalues?: Map<number, LuaUpvalue> })
      .openUpvalues?.get(index);
    if (existing !== undefined) return existing;
    const upvalue = new LuaUpvalue(frame, index);
    (frame as { openUpvalues?: Map<number, LuaUpvalue> }).openUpvalues?.set(
      index,
      upvalue,
    );
    return upvalue;
  }

  static closed(value: LuaValue): LuaUpvalue {
    const upvalue = new LuaUpvalue(undefined, 0);
    upvalue.#value = value;
    return upvalue;
  }

  get(): LuaValue {
    if (this.#frame !== undefined) {
      return this.#frame.regs[this.#index] ?? undefined;
    }
    return this.#value;
  }

  set(value: LuaValue): void {
    if (this.#frame !== undefined) {
      this.#frame.regs[this.#index] = value;
    } else {
      this.#value = value;
    }
  }

  isOpen(): boolean {
    return this.#frame !== undefined;
  }

  /** 关闭：把当前寄存器值快照到值槽（幂等）。 */
  close(): void {
    if (this.#frame === undefined) return;
    this.#value = this.#frame.regs[this.#index] ?? undefined;
    this.#frame = undefined;
  }
}

export class LuaClosure {
  readonly proto: LuaProto;
  readonly upvalues: readonly LuaUpvalue[];

  constructor(proto: LuaProto, upvalues: readonly LuaUpvalue[] = []) {
    this.proto = proto;
    this.upvalues = upvalues;
  }
}

export type LuaNativeImplementation = (
  vm: LuaVm,
  args: readonly LuaValue[],
) => LuaValue[] | LuaValue | void;

export class LuaNativeFunction {
  readonly name: string;
  readonly implementation: LuaNativeImplementation;

  constructor(name: string, implementation: LuaNativeImplementation) {
    this.name = name;
    this.implementation = implementation;
  }
}
