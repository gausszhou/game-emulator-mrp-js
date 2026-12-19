/**
 * MRP 模拟器 —— Mythroad `.mr` 字节码 chunk 解析（魔改 Lua 5.0.2 格式）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `.mr` 由 `.mrp` 条目解压得到，签名 `\x1bMRP`，本质为 Lua 5.0.2 预编译 chunk：
 *   - 头变体 A（版本字节 0x80）：6 字节（签名 + 版本 + 端序），保留 lines/locals；
 *   - 头变体 B（版本字节 0x50）：18 字节（签名 + 版本 + 端序 + 7 项尺寸自检 +
 *     4 字节 TEST_NUMBER + 标志）；
 *   - `sizeof(size_t)=4`、`sizeof(int)=4`、`Instruction=4`、`lua_Number=4`（有符号
 *     32 位整数语义，实测样本常量全部可解释为合理整数）；
 *   - 函数原型沿用 Lua 5.0.2 `lundump.c` 的 `LoadFunction` 结构。
 *
 * 本模块只做解析 / 指令解码，不执行任何 Guest 代码；解析器对所有长度做边界检查
 * 并限制递归深度，畸形输入统一抛出 `MrChunkError`。
 */

export const MR_CHUNK_MAGIC = "\x1bMRP";

export const LUA50_OPCODES = [
  "MOVE",
  "LOADK",
  "LOADBOOL",
  "LOADNIL",
  "GETUPVAL",
  "GETGLOBAL",
  "GETTABLE",
  "SETGLOBAL",
  "SETUPVAL",
  "SETTABLE",
  "NEWTABLE",
  "SELF",
  "ADD",
  "SUB",
  "MUL",
  "DIV",
  "POW",
  "UNM",
  "NOT",
  "CONCAT",
  "JMP",
  "EQ",
  "LT",
  "LE",
  "TEST",
  "CALL",
  "TAILCALL",
  "RETURN",
  "FORLOOP",
  "TFORLOOP",
  "TFORPREP",
  "SETLIST",
  "SETLISTO",
  "CLOSE",
  "CLOSURE",
] as const;

export type Lua50Opcode = (typeof LUA50_OPCODES)[number];

export const LUA50_NUM_OPCODES = LUA50_OPCODES.length;
export const LUA50_MAXARG_SBX = (1 << 17) - 1; // MAXARG_Bx >> 1
/** Lua 5.0.2 `MAXSTACK`： RK(x) 中 x >= 250 表示常量 K(x-250)。 */
export const LUA50_MAXSTACK = 250;

export type LuaConstant =
  | { readonly type: "nil" }
  | { readonly type: "boolean"; readonly value: boolean }
  | { readonly type: "number"; readonly value: number }
  | { readonly type: "string"; readonly value: string };

export interface LuaLocalDebug {
  readonly name: string;
  readonly startpc: number;
  readonly endpc: number;
}

export interface LuaProto {
  readonly source: string | null;
  readonly lineDefined: number;
  readonly nups: number;
  readonly numparams: number;
  readonly isVararg: number;
  readonly maxStackSize: number;
  readonly lines: readonly number[];
  readonly locals: readonly LuaLocalDebug[];
  readonly upvalueNames: readonly string[];
  readonly constants: readonly LuaConstant[];
  readonly protos: readonly LuaProto[];
  readonly code: readonly number[];
}

export interface DecodedLuaInstruction {
  readonly raw: number;
  readonly op: number;
  /** 0..34 为已知 opcode，越界时 `OP_<n>`。 */
  readonly name: Lua50Opcode | `OP_${number}`;
  readonly A: number;
  readonly B: number;
  readonly C: number;
  readonly Bx: number;
  readonly sBx: number;
  /** RK(B) 是否指向常量表（B >= MAXSTACK 250）。 */
  readonly BIsConstant: boolean;
  /** RK(C) 是否指向常量表（C >= MAXSTACK 250）。 */
  readonly CIsConstant: boolean;
}

export class MrChunkError extends Error {
  readonly offset: number;

  constructor(message: string, offset = 0) {
    super(`MR chunk 解析失败（偏移 0x${offset.toString(16)}）：${message}`);
    this.name = "MrChunkError";
    this.offset = offset;
  }
}

/** 解析 `.mr` 字节码 chunk（自动识别 0x80 / 0x50 头变体）。 */
export function parseLuaChunk(bytes: Uint8Array): LuaProto {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("MR chunk 数据必须是 Uint8Array");
  }
  if (bytes.length < 6) {
    throw new MrChunkError(`字节过短：${bytes.length} 字节`, 0);
  }
  let signature = "";
  for (let index = 0; index < 4; index += 1) {
    signature += String.fromCharCode(bytes[index]!);
  }
  if (signature !== MR_CHUNK_MAGIC) {
    throw new MrChunkError(`签名不是 "\\x1bMRP"：${JSON.stringify(signature)}`, 0);
  }
  const version = bytes[4]!;
  const endian = bytes[5]!;
  if (endian !== 1) {
    throw new MrChunkError(`不支持的端序标志：${endian}（只支持 1=小端）`, 5);
  }
  const headerCandidates =
    version === 0x80 ? [6] : version === 0x50 ? [18] : [6, 18];
  const failures: string[] = [];
  for (const headerSize of headerCandidates) {
    try {
      validateHeader(bytes, headerSize);
      const reader = new MrReader(bytes, headerSize);
      const proto = reader.readFunction(null, 0);
      if (reader.position !== bytes.length) {
        throw new MrChunkError(
          `chunk 尾部存在 ${bytes.length - reader.position} 字节残留`,
          reader.position,
        );
      }
      return proto;
    } catch (error) {
      failures.push(
        `头长度 ${headerSize}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new MrChunkError(`无法解析 chunk（${failures.join("；")}）`, 0);
}

function validateHeader(bytes: Uint8Array, headerSize: number): void {
  if (bytes.length < headerSize) {
    throw new MrChunkError(`头长度不足：需要 ${headerSize} 字节`, 0);
  }
  if (headerSize !== 18) return;
  const expected: ReadonlyArray<readonly [number, number, string]> = [
    [0x06, 4, "sizeof(int)"],
    [0x07, 4, "sizeof(size_t)"],
    [0x08, 4, "sizeof(Instruction)"],
    [0x09, 6, "SIZE_OP"],
    [0x0a, 8, "SIZE_A"],
    [0x0b, 9, "SIZE_B"],
    [0x0c, 9, "SIZE_C"],
  ];
  for (const [offset, value, label] of expected) {
    if (bytes[offset] !== value) {
      throw new MrChunkError(
        `头自检 ${label}=${bytes[offset]}，期望 ${value}`,
        offset,
      );
    }
  }
}

const MAX_PROTO_DEPTH = 128;

class MrReader {
  readonly #bytes: Uint8Array;
  #position: number;

  constructor(bytes: Uint8Array, start: number) {
    this.#bytes = bytes;
    this.#position = start;
  }

  get position(): number {
    return this.#position;
  }

  #take(length: number): Uint8Array {
    if (!Number.isInteger(length) || length < 0) {
      throw new MrChunkError(`非法长度 ${String(length)}`, this.#position);
    }
    if (length > this.#bytes.length - this.#position) {
      throw new MrChunkError(
        `读取越界：需要 ${length} 字节，剩余 ${this.#bytes.length - this.#position}`,
        this.#position,
      );
    }
    const start = this.#position;
    this.#position += length;
    return this.#bytes.subarray(start, start + length);
  }

  u8(): number {
    return this.#take(1)[0]!;
  }

  i32(): number {
    const bytes = this.#take(4);
    return (
      (bytes[0]! |
        (bytes[1]! << 8) |
        (bytes[2]! << 16) |
        (bytes[3]! << 24)) |
      0
    );
  }

  u32(): number {
    const bytes = this.#take(4);
    return (
      (bytes[0]! |
        (bytes[1]! << 8) |
        (bytes[2]! << 16) |
        (bytes[3]! << 24)) >>>
      0
    );
  }

  string(parent: string | null): string | null {
    const offset = this.#position;
    const size = this.u32();
    if (size === 0) return parent;
    if (size > this.#bytes.length - this.#position) {
      throw new MrChunkError(`字符串长度越界：${size}`, offset);
    }
    const bytes = this.#take(size);
    if (bytes[size - 1] !== 0) {
      throw new MrChunkError("字符串未以 NUL 结尾", offset);
    }
    let text = "";
    for (let index = 0; index < size - 1; index += 1) {
      text += String.fromCharCode(bytes[index]!);
    }
    return text;
  }

  readFunction(parentSource: string | null, depth: number): LuaProto {
    if (depth > MAX_PROTO_DEPTH) {
      throw new MrChunkError(
        `函数原型嵌套超过上限 ${MAX_PROTO_DEPTH}`,
        this.#position,
      );
    }
    const sourceOffset = this.#position;
    const source = this.string(parentSource);
    const lineDefined = this.i32();
    const nups = this.u8();
    const numparams = this.u8();
    const isVararg = this.u8();
    const maxStackSize = this.u8();
    if (maxStackSize <= 0) {
      throw new MrChunkError(
        `maxstacksize 非法：${maxStackSize}`,
        sourceOffset,
      );
    }

    const lineCount = this.i32();
    if (lineCount < 0) {
      throw new MrChunkError(`负数行号数量：${lineCount}`, this.#position - 4);
    }
    const lines: number[] = [];
    for (let index = 0; index < lineCount; index += 1) {
      lines.push(this.i32());
    }

    const localCount = this.i32();
    if (localCount < 0) {
      throw new MrChunkError(`负数局部变量数量：${localCount}`, this.#position - 4);
    }
    const locals: LuaLocalDebug[] = [];
    for (let index = 0; index < localCount; index += 1) {
      const name = this.string(source) ?? "";
      locals.push({ name, startpc: this.i32(), endpc: this.i32() });
    }

    const upvalueCount = this.i32();
    if (upvalueCount < 0) {
      throw new MrChunkError(`负数 upvalue 数量：${upvalueCount}`, this.#position - 4);
    }
    const upvalueNames: string[] = [];
    for (let index = 0; index < upvalueCount; index += 1) {
      upvalueNames.push(this.string(source) ?? "");
    }

    const constantCount = this.i32();
    if (constantCount < 0) {
      throw new MrChunkError(`负数常量数量：${constantCount}`, this.#position - 4);
    }
    const constants: LuaConstant[] = [];
    for (let index = 0; index < constantCount; index += 1) {
      const offset = this.#position;
      const type = this.u8();
      if (type === 0) {
        constants.push({ type: "nil" });
      } else if (type === 1) {
        constants.push({ type: "boolean", value: this.u8() !== 0 });
      } else if (type === 3) {
        constants.push({ type: "number", value: this.i32() });
      } else if (type === 4) {
        constants.push({ type: "string", value: this.string(source) ?? "" });
      } else {
        throw new MrChunkError(`非法常量类型 ${type}`, offset);
      }
    }

    const protoCount = this.i32();
    if (protoCount < 0) {
      throw new MrChunkError(`负数子函数数量：${protoCount}`, this.#position - 4);
    }
    const protos: LuaProto[] = [];
    for (let index = 0; index < protoCount; index += 1) {
      protos.push(this.readFunction(source, depth + 1));
    }

    const codeCount = this.i32();
    if (codeCount < 0) {
      throw new MrChunkError(`负数指令数量：${codeCount}`, this.#position - 4);
    }
    const code: number[] = [];
    for (let index = 0; index < codeCount; index += 1) {
      code.push(this.u32());
    }
    return {
      source,
      lineDefined,
      nups,
      numparams,
      isVararg,
      maxStackSize,
      lines,
      locals,
      upvalueNames,
      constants,
      protos,
      code,
    };
  }
}

/** 解码一条 32 位 Lua 5.0 指令（A[24:32] | B[15:24] | C[6:15] | op[0:6]）。 */
export function decodeLuaInstruction(raw: number): DecodedLuaInstruction {
  const op = raw & 0x3f;
  const C = (raw >>> 6) & 0x1ff;
  const B = (raw >>> 15) & 0x1ff;
  const A = (raw >>> 24) & 0xff;
  const Bx = (raw >>> 6) & 0x3ffff;
  return {
    raw: raw >>> 0,
    op,
    name: (op < LUA50_NUM_OPCODES
      ? LUA50_OPCODES[op]
      : `OP_${op}`) as DecodedLuaInstruction["name"],
    A,
    B,
    C,
    Bx,
    sBx: Bx - LUA50_MAXARG_SBX,
    BIsConstant: B >= LUA50_MAXSTACK,
    CIsConstant: C >= LUA50_MAXSTACK,
  };
}
