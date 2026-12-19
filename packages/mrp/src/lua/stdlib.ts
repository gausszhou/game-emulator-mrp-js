/**
 * MRP 模拟器 —— Mythroad Lua 5.0 基础标准库（base / string / table / math）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 仅实现 Mythroad 脚本与自测所需的子集；真实固件专有全局（`_com` / `_strCom` /
 * `GetSysInfo` / `file` / `string.pack` 等）由后续 firmware 层安装并覆盖。
 * 字符串一律按 0..255 字节串处理；数字按 32 位有符号整数。
 */

import {
  LuaBudgetError,
  LuaError,
  LuaNativeFunction,
  LuaTable,
  isLuaFunction,
  luaNumber,
  luaRawTostring,
  luaTruthy,
  luaTypeName,
  type LuaValue,
} from "./value.ts";
import { LuaVm } from "./vm.ts";

function native(
  name: string,
  implementation: (vm: LuaVm, args: readonly LuaValue[]) => LuaValue[] | LuaValue | void,
): LuaNativeFunction {
  return new LuaNativeFunction(name, implementation);
}

function requireTable(args: readonly LuaValue[], index: number, name: string): LuaTable {
  const value = args[index];
  if (!(value instanceof LuaTable)) {
    throw new LuaError(`bad argument #${index + 1} to '${name}' (table expected)`);
  }
  return value;
}

function requireString(
  args: readonly LuaValue[],
  index: number,
  name: string,
): string {
  const value = args[index];
  if (typeof value !== "string") {
    throw new LuaError(
      `bad argument #${index + 1} to '${name}' (string expected, got ${luaTypeName(value)})`,
    );
  }
  return value;
}

function optionalInteger(
  args: readonly LuaValue[],
  index: number,
  fallback: number,
  name: string,
): number {
  const value = args[index];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new LuaError(
      `bad argument #${index + 1} to '${name}' (number expected)`,
    );
  }
  return luaNumber(value);
}

/** Lua 1 基字符串位置 → 0 基起始字节下标；负数从末尾数。 */
function relativeIndex(index: number, length: number): number {
  return index < 0 ? length + index : index - 1;
}

function rawEquals(left: LuaValue, right: LuaValue): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right) return false;
  if (left === undefined || right === undefined) return true;
  return false;
}

function installBase(vm: LuaVm): LuaTable {
  const globals = vm.globals;
  const base = new LuaTable();
  vm.setGlobal("_G", globals);
  vm.setGlobal("_VERSION", "Lua 5.0");

  const nextFunction = native("next", (_vm, args) => {
    const table = requireTable(args, 0, "next");
    const key = args[1];
    const entries = table.rawEntries();
    if (key === undefined) {
      if (entries.length === 0) return [undefined];
      return [entries[0]![0], entries[0]![1]];
    }
    const index = entries.findIndex(([entryKey]) => rawEquals(entryKey, key));
    if (index < 0) throw new LuaError("invalid key to `next'");
    const nextEntry = entries[index + 1];
    if (nextEntry === undefined) return [undefined];
    return [nextEntry[0], nextEntry[1]];
  });
  globals.rawSet("next", nextFunction);

  const baseFunctions: Record<string, LuaNativeFunction> = {
    assert: native("assert", (_vm, args) => {
      if (!luaTruthy(args[0])) {
        const message = args[1];
        const text =
          typeof message === "string"
            ? message
            : message === undefined
              ? "assertion failed!"
              : luaRawTostring(message);
        throw new LuaError(text, message === undefined ? text : message);
      }
      return [...args];
    }),
    error: native("error", (_vm, args) => {
      const value = args[0];
      if (value === undefined) return [];
      const text = typeof value === "string" ? value : luaRawTostring(value);
      throw new LuaError(text, value);
    }),
    pcall: native("pcall", (vm, args) => {
      const fn = args[0];
      try {
        const results = vm.call(fn, args.slice(1));
        return [true, ...results];
      } catch (error) {
        if (error instanceof LuaBudgetError) throw error;
        if (error instanceof LuaError) return [false, error.luaValue];
        return [false, error instanceof Error ? error.message : String(error)];
      }
    }),
    xpcall: native("xpcall", (vm, args) => {
      const fn = args[0];
      const handler = args[1];
      try {
        const results = vm.call(fn, []);
        return [true, ...results];
      } catch (error) {
        if (error instanceof LuaBudgetError) throw error;
        const value =
          error instanceof LuaError ? error.luaValue : (error as Error).message;
        try {
          const handled = vm.call(handler, [value]);
          return [false, handled[0]];
        } catch {
          return [false, value];
        }
      }
    }),
    type: native("type", (_vm, args) => [luaTypeName(args[0])]),
    tostring: native("tostring", (vm, args) => {
      const value = args[0];
      const metamethod = vm.getMetafield(value, "__tostring");
      if (isLuaFunction(metamethod)) {
        const result = vm.call(metamethod, [value])[0];
        return [typeof result === "string" ? result : luaRawTostring(result)];
      }
      return [luaRawTostring(value)];
    }),
    tonumber: native("tonumber", (vm, args) => {
      const base = args[1];
      if (base === undefined) {
        const parsed = vm.toNumber(args[0]);
        return [parsed];
      }
      if (typeof base !== "number" || !Number.isInteger(base) || base < 2 || base > 36) {
        throw new LuaError("bad argument #2 to 'tonumber' (base out of range)");
      }
      const text =
        typeof args[0] === "string"
          ? args[0].trim()
          : typeof args[0] === "number"
            ? String(luaNumber(args[0]))
            : undefined;
      if (text === undefined || text === "") return [undefined];
      const negative = text.startsWith("-");
      const digits = negative ? text.slice(1) : text.startsWith("+") ? text.slice(1) : text;
      if (digits === "") return [undefined];
      let value = 0;
      for (const character of digits.toLowerCase()) {
        const code = character.charCodeAt(0);
        const digit =
          code >= 48 && code <= 57
            ? code - 48
            : code >= 97 && code <= 122
              ? code - 87
              : -1;
        if (digit < 0 || digit >= base) return [undefined];
        value = value * base + digit;
      }
      return [luaNumber(negative ? -value : value)];
    }),
  };

  baseFunctions.print = native("print", (vm, args) => {
    vm.output.push(args.map((value) => luaRawTostring(value)).join("\t"));
    return [];
  });
  baseFunctions.rawget = native("rawget", (_vm, args) => {
    const table = requireTable(args, 0, "rawget");
    return [table.rawGet(args[1])];
  });
  baseFunctions.rawset = native("rawset", (_vm, args) => {
    const table = requireTable(args, 0, "rawset");
    table.rawSet(args[1], args[2]);
    return [table];
  });
  baseFunctions.rawequal = native("rawequal", (_vm, args) => [
    rawEquals(args[0], args[1]),
  ]);
  baseFunctions.setmetatable = native("setmetatable", (_vm, args) => {
    const table = requireTable(args, 0, "setmetatable");
    const metatable = args[1];
    if (metatable !== undefined && !(metatable instanceof LuaTable)) {
      throw new LuaError("bad argument #2 to 'setmetatable' (nil or table expected)");
    }
    if (table.metatable?.rawGet("__metatable") !== undefined) {
      throw new LuaError("cannot change a protected metatable");
    }
    table.metatable = metatable;
    return [table];
  });
  baseFunctions.getmetatable = native("getmetatable", (vm, args) => {
    const value = args[0];
    const metatable = vm.getMetatable(value);
    if (metatable === undefined) return [undefined];
    const protectedValue = metatable.rawGet("__metatable");
    return [protectedValue !== undefined ? protectedValue : metatable];
  });
  baseFunctions.unpack = native("unpack", (_vm, args) => {
    const table = requireTable(args, 0, "unpack");
    const start = optionalInteger(args, 1, 1, "unpack");
    const end =
      args[2] === undefined
        ? Math.max(table.length(), start - 1)
        : optionalInteger(args, 2, 0, "unpack");
    const results: LuaValue[] = [];
    for (let index = start; index <= end; index += 1) {
      results.push(table.rawGet(index));
    }
    return results;
  });
  baseFunctions.pairs = native("pairs", (_vm, args) => {
    const table = requireTable(args, 0, "pairs");
    return [nextFunction, table, undefined];
  });
  baseFunctions.ipairs = native("ipairs", (_vm, args) => {
    const table = requireTable(args, 0, "ipairs");
    let current = 0;
    const iterator = native("ipairs_iter", (_vm, iteratorArgs) => {
      const index =
        typeof iteratorArgs[1] === "number"
          ? luaNumber(iteratorArgs[1] + 1)
          : current + 1;
      current = index;
      const value = table.rawGet(index);
      if (value === undefined) return [undefined];
      return [luaNumber(index), value];
    });
    return [iterator, table, i32(0)];
  });
  baseFunctions.collectgarbage = native("collectgarbage", () => [i32(0)]);
  baseFunctions.gcinfo = native("gcinfo", () => [i32(0)]);

  for (const [name, fn] of Object.entries(baseFunctions)) {
    if (fn !== undefined) {
      globals.rawSet(name, fn);
      base.rawSet(name, fn);
    }
  }
  globals.rawSet("_G", globals);
  return base;
}

function i32(value: number): number {
  return luaNumber(value);
}

function installString(vm: LuaVm): LuaTable {
  const lib = new LuaTable();
  const define = (
    name: string,
    implementation: (vm: LuaVm, args: readonly LuaValue[]) => LuaValue[] | LuaValue | void,
  ): void => {
    lib.rawSet(name, native(`string.${name}`, implementation));
  };

  define("len", (_vm, args) => [i32(requireString(args, 0, "string.len").length)]);
  define("sub", (_vm, args) => {
    const text = requireString(args, 0, "string.sub");
    const length = text.length;
    const start = relativeIndex(optionalInteger(args, 1, 1, "string.sub"), length);
    const endRaw = args[2] === undefined ? -1 : optionalInteger(args, 2, -1, "string.sub");
    const end = relativeIndex(endRaw, length);
    const from = Math.max(0, start);
    const to = Math.min(length - 1, end);
    if (from > to) return [""];
    return [text.slice(from, to + 1)];
  });
  define("rep", (_vm, args) => {
    const text = requireString(args, 0, "string.rep");
    const count = optionalInteger(args, 1, 0, "string.rep");
    if (count <= 0) return [""];
    if (text.length * count > 16 * 1024 * 1024) {
      throw new LuaError("string.rep result too large");
    }
    return [text.repeat(count)];
  });
  define("lower", (_vm, args) =>
    [requireString(args, 0, "string.lower").replace(/[A-Z]/g, (ch) => ch.toLowerCase())],
  );
  define("upper", (_vm, args) =>
    [requireString(args, 0, "string.upper").replace(/[a-z]/g, (ch) => ch.toUpperCase())],
  );
  define("reverse", (_vm, args) => {
    const text = requireString(args, 0, "string.reverse");
    let result = "";
    for (let index = text.length - 1; index >= 0; index -= 1) {
      result += text[index];
    }
    return [result];
  });
  define("byte", (_vm, args) => {
    const text = requireString(args, 0, "string.byte");
    const length = text.length;
    const startRaw = optionalInteger(args, 1, 1, "string.byte");
    const endRaw = args[2] === undefined ? startRaw : optionalInteger(args, 2, startRaw, "string.byte");
    const start = Math.max(0, relativeIndex(startRaw, length));
    const end = Math.min(length - 1, relativeIndex(endRaw, length));
    const results: LuaValue[] = [];
    for (let index = start; index <= end; index += 1) {
      results.push(text.charCodeAt(index));
    }
    return results;
  });
  define("char", (_vm, args) => {
    let result = "";
    for (const value of args) {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        throw new LuaError("bad argument to 'string.char' (number expected)");
      }
      result += String.fromCharCode(value & 0xff);
    }
    return [result];
  });
  define("find", (_vm, args) => {
    const text = requireString(args, 0, "string.find");
    const pattern = requireString(args, 1, "string.find");
    const initRaw = optionalInteger(args, 2, 1, "string.find");
    const plain = luaTruthy(args[3]);
    const length = text.length;
    let start = relativeIndex(initRaw, length);
    if (start < 0) start = 0;
    if (start > length) return [undefined];
    if (plain || !/[%^$*+?.\-\[\]()]/.test(pattern)) {
      const found = text.indexOf(pattern, start);
      if (found < 0) return [undefined];
      return [i32(found + 1), i32(found + pattern.length), ...[]];
    }
    // 简易模式：支持 `.`、`%d`、`%a`、`%s`、`%w` 与 `*`/`+`/`-` 的常见查找。
    const regex = luaPatternToRegExp(pattern);
    if (regex === undefined) return [undefined];
    const slice = text.slice(start);
    const match = regex.exec(slice);
    if (match === null) return [undefined];
    const matchStart = start + match.index;
    return [i32(matchStart + 1), i32(matchStart + match[0].length)];
  });
  define("format", (_vm, args) => {
    const format = requireString(args, 0, "string.format");
    return [luaFormat(format, args.slice(1))];
  });
  define("pack", (_vm, args) => {
    // Mythroad 固件同名函数（`string.pack("iii", ...)`）由 firmware 层覆盖；
    // 默认实现提供字节串打包（小端 32 位整数）以支持基础测试。
    const format = requireString(args, 0, "string.pack");
    const values = args.slice(1);
    let offset = 0;
    let result = "";
    for (const spec of format) {
      const value = values[offset++];
      if (spec === "i") {
        const n = typeof value === "number" ? value | 0 : 0;
        result += String.fromCharCode(
          n & 0xff,
          (n >>> 8) & 0xff,
          (n >>> 16) & 0xff,
          (n >>> 24) & 0xff,
        );
      } else if (spec === "s") {
        const text = typeof value === "string" ? value : luaRawTostring(value);
        result += String.fromCharCode(text.length & 0xff, (text.length >>> 8) & 0xff) + text;
      } else {
        throw new LuaError(`unsupported pack format '${spec}'`);
      }
    }
    return [result];
  });
  define("unpack", (_vm, args) => {
    const format = requireString(args, 0, "string.unpack");
    const data = requireString(args, 1, "string.unpack");
    const results: LuaValue[] = [];
    let offset = 0;
    for (const spec of format) {
      if (spec === "i") {
        if (offset + 4 > data.length) throw new LuaError("string.unpack: data too short");
        const value =
          (data.charCodeAt(offset) |
            (data.charCodeAt(offset + 1) << 8) |
            (data.charCodeAt(offset + 2) << 16) |
            (data.charCodeAt(offset + 3) << 24)) |
          0;
        offset += 4;
        results.push(luaNumber(value));
      } else {
        throw new LuaError(`unsupported unpack format '${spec}'`);
      }
    }
    results.push(luaNumber(offset));
    return results;
  });

  vm.globals.rawSet("string", lib);
  const metatable = new LuaTable();
  metatable.rawSet("__index", lib);
  vm.setTypeMetatable("string", metatable);
  return lib;
}

function luaPatternToRegExp(pattern: string): RegExp | undefined {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === ".") source += "[\\s\\S]";
    else if (character === "%" && index + 1 < pattern.length) {
      const next = pattern[++index]!;
      if (next === "d") source += "[0-9]";
      else if (next === "a") source += "[A-Za-z]";
      else if (next === "w") source += "[A-Za-z0-9_]";
      else if (next === "s") source += "\\s";
      else if (next === "u") source += "[A-Z]";
      else if (next === "l") source += "[a-z]";
      else source += next.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if ("*+-".includes(character) && index > 0) {
      source += character === "-" ? "*?" : character;
    } else {
      source += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  try {
    return new RegExp(source);
  } catch {
    return undefined;
  }
}

function luaFormat(format: string, values: readonly LuaValue[]): string {
  let result = "";
  let argIndex = 0;
  for (let index = 0; index < format.length; index += 1) {
    const character = format[index]!;
    if (character !== "%") {
      result += character;
      continue;
    }
    const next = format[++index];
    if (next === "%") {
      result += "%";
      continue;
    }
    let spec = "";
    while (index < format.length && /[-+ #0\d.]/.test(format[index]!)) {
      spec += format[index];
      index += 1;
    }
    const kind = format[index];
    if (kind === undefined) throw new LuaError("invalid format string");
    const value = values[argIndex++];
    switch (kind) {
      case "d":
      case "i":
      case "u":
      case "x":
      case "X":
      case "o": {
        if (typeof value !== "number") {
          throw new LuaError(`bad argument to 'string.format' (number expected)`);
        }
        const n = kind === "u" || kind === "x" || kind === "X" || kind === "o"
          ? value >>> 0
          : value | 0;
        const body =
          kind === "x"
            ? n.toString(16)
            : kind === "X"
              ? n.toString(16).toUpperCase()
              : kind === "o"
                ? n.toString(8)
                : String(n);
        result += padFormat(body, spec);
        break;
      }
      case "c":
        result += String.fromCharCode(
          typeof value === "number" ? value & 0xff : 0,
        );
        break;
      case "s":
        result += padFormat(luaRawTostring(value), spec);
        break;
      case "f":
      case "g": {
        const n = typeof value === "number" ? value : 0;
        const digitsMatch = /\.(\d+)/.exec(spec);
        const precision = digitsMatch === null ? 6 : Number(digitsMatch[1]);
        result += padFormat(n.toFixed(precision), spec.replace(/\.\d+/, ""));
        break;
      }
      default:
        throw new LuaError(`invalid option '%${kind}' to 'string.format'`);
    }
  }
  return result;
}

function padFormat(text: string, spec: string): string {
  const widthMatch = /(\d+)/.exec(spec.replace(/^[0#+-]*/, ""));
  if (widthMatch === null) return text;
  const width = Number(widthMatch[1]);
  if (text.length >= width) return text;
  if (spec.includes("-")) return text.padEnd(width, " ");
  if (spec.includes("0")) {
    return text.startsWith("-")
      ? `-${text.slice(1).padStart(width - 1, "0")}`
      : text.padStart(width, "0");
  }
  return text.padStart(width, " ");
}

function installTable(vm: LuaVm): LuaTable {
  const lib = new LuaTable();
  const define = (
    name: string,
    implementation: (vm: LuaVm, args: readonly LuaValue[]) => LuaValue[] | LuaValue | void,
  ): void => {
    lib.rawSet(name, native(`table.${name}`, implementation));
  };
  define("getn", (_vm, args) => [
    i32(requireTable(args, 0, "table.getn").length()),
  ]);
  define("setn", (_vm, args) => [requireTable(args, 0, "table.setn")]);
  define("insert", (_vm, args) => {
    const table = requireTable(args, 0, "table.insert");
    const length = table.length();
    if (args.length === 2) {
      table.rawSet(length + 1, args[1]);
    } else if (args.length >= 3) {
      const position = optionalInteger(args, 1, length + 1, "table.insert");
      if (position < 1 || position > length + 1) {
        throw new LuaError("bad argument #2 to 'table.insert' (position out of bounds)");
      }
      for (let index = length; index >= position; index -= 1) {
        table.rawSet(index + 1, table.rawGet(index));
      }
      table.rawSet(position, args[2]);
    } else {
      throw new LuaError("bad argument count to 'table.insert'");
    }
    return [];
  });
  define("remove", (_vm, args) => {
    const table = requireTable(args, 0, "table.remove");
    const length = table.length();
    const position = optionalInteger(args, 1, length, "table.remove");
    if (position < 1 || position > length) return [undefined];
    const removed = table.rawGet(position);
    for (let index = position; index < length; index += 1) {
      table.rawSet(index, table.rawGet(index + 1));
    }
    table.rawSet(length, undefined);
    return [removed];
  });
  define("concat", (_vm, args) => {
    const table = requireTable(args, 0, "table.concat");
    const separator = args[1] === undefined ? "" : requireString(args, 1, "table.concat");
    const start = optionalInteger(args, 2, 1, "table.concat");
    const end = optionalInteger(args, 3, table.length(), "table.concat");
    const parts: string[] = [];
    for (let index = start; index <= end; index += 1) {
      const value = table.rawGet(index);
      if (typeof value !== "string" && typeof value !== "number") {
        throw new LuaError("invalid value in 'table.concat'");
      }
      parts.push(typeof value === "number" ? String(luaNumber(value)) : value);
    }
    return [parts.join(separator)];
  });
  define("sort", (vm, args) => {
    const table = requireTable(args, 0, "table.sort");
    const comparator = args[1];
    const length = table.length();
    const values: LuaValue[] = [];
    for (let index = 1; index <= length; index += 1) {
      values.push(table.rawGet(index));
    }
    values.sort((left, right) => {
      const less =
        comparator !== undefined
          ? luaTruthy(vm.call(comparator, [left, right])[0])
          : vm.lessThan(left, right);
      if (less) return -1;
      const reverse =
        comparator !== undefined
          ? luaTruthy(vm.call(comparator, [right, left])[0])
          : vm.lessThan(right, left);
      return reverse ? 1 : 0;
    });
    values.forEach((value, index) => table.rawSet(index + 1, value));
    return [];
  });
  define("foreach", (vm, args) => {
    const table = requireTable(args, 0, "table.foreach");
    const fn = args[1];
    for (const [key, value] of table.rawEntries()) {
      const result = vm.call(fn, [key, value])[0];
      if (result !== undefined) return [result];
    }
    return [];
  });
  define("foreachi", (vm, args) => {
    const table = requireTable(args, 0, "table.foreachi");
    const fn = args[1];
    for (let index = 1; index <= table.length(); index += 1) {
      const result = vm.call(fn, [i32(index), table.rawGet(index)])[0];
      if (result !== undefined) return [result];
    }
    return [];
  });
  vm.globals.rawSet("table", lib);
  return lib;
}

function installMath(vm: LuaVm): LuaTable {
  const lib = new LuaTable();
  const define = (
    name: string,
    implementation: (vm: LuaVm, args: readonly LuaValue[]) => LuaValue[] | LuaValue | void,
  ): void => {
    lib.rawSet(name, native(`math.${name}`, implementation));
  };
  const numberArg = (args: readonly LuaValue[], index: number, name: string): number => {
    const value = args[index];
    if (typeof value !== "number") {
      throw new LuaError(`bad argument #${index + 1} to 'math.${name}' (number expected)`);
    }
    return value;
  };
  define("abs", (_vm, args) => [i32(Math.abs(numberArg(args, 0, "abs")))]);
  define("ceil", (_vm, args) => [i32(Math.ceil(numberArg(args, 0, "ceil")))]);
  define("floor", (_vm, args) => [i32(Math.floor(numberArg(args, 0, "floor")))]);
  define("sqrt", (_vm, args) => [i32(Math.sqrt(numberArg(args, 0, "sqrt")))]);
  define("pow", (_vm, args) => [i32(Math.pow(numberArg(args, 0, "pow"), numberArg(args, 1, "pow")))]);
  define("mod", (_vm, args) => {
    const a = numberArg(args, 0, "mod");
    const b = numberArg(args, 1, "mod");
    if (b === 0) throw new LuaError("attempt to divide by zero");
    return [i32(a % b)];
  });
  define("max", (_vm, args) => {
    if (args.length === 0) throw new LuaError("bad argument count to 'math.max'");
    let best = args[0] as number;
    for (const value of args.slice(1)) {
      if (typeof value !== "number") {
        throw new LuaError("bad argument to 'math.max' (number expected)");
      }
      if (value > best) best = value;
    }
    return [best];
  });
  define("min", (_vm, args) => {
    if (args.length === 0) throw new LuaError("bad argument count to 'math.min'");
    let best = args[0] as number;
    for (const value of args.slice(1)) {
      if (typeof value !== "number") {
        throw new LuaError("bad argument to 'math.min' (number expected)");
      }
      if (value < best) best = value;
    }
    return [best];
  });
  define("random", (vm, args) => {
    const value = vm.nextRandom();
    if (args.length === 0) return [luaNumber(value)];
    const upper = args.length >= 2 ? numberArg(args, 1, "random") : numberArg(args, 0, "random");
    const lower = args.length >= 2 ? numberArg(args, 0, "random") : 1;
    if (upper < lower) throw new LuaError("bad argument to 'math.random'");
    return [luaNumber(lower + (value % (upper - lower + 1)))];
  });
  define("randomseed", (_vm, args) => {
    numberArg(args, 0, "randomseed");
    return [];
  });
  define("sin", (_vm, args) => [i32(Math.sin(numberArg(args, 0, "sin")))]);
  define("cos", (_vm, args) => [i32(Math.cos(numberArg(args, 0, "cos")))]);
  define("log", (_vm, args) => [i32(Math.log(numberArg(args, 0, "log")))]);
  define("exp", (_vm, args) => [i32(Math.exp(numberArg(args, 0, "exp")))]);
  vm.globals.rawSet("math", lib);
  return lib;
}

export interface LuaStandardLibraries {
  readonly base: LuaTable;
  readonly string: LuaTable;
  readonly table: LuaTable;
  readonly math: LuaTable;
}

/** 在 VM 全局表安装基础标准库（覆盖同名全局；固件层应在之后安装以覆盖冲突函数）。 */
export function installStandardLibraries(vm: LuaVm): LuaStandardLibraries {
  return {
    base: installBase(vm),
    string: installString(vm),
    table: installTable(vm),
    math: installMath(vm),
  };
}

/** 创建并安装基础标准库的新虚拟机。 */
export function createLuaVm(options: ConstructorParameters<typeof LuaVm>[0] = {}): LuaVm {
  const vm = new LuaVm(options);
  installStandardLibraries(vm);
  return vm;
}
