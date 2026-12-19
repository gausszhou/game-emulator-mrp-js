/**
 * MRP 模拟器 —— 测试用 Lua 5.0 / Mythroad `.mr` chunk 编码辅助。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import type { LuaConstant, LuaProto } from "../../src/lua/chunk.ts";
import { LUA50_OPCODES } from "../../src/lua/chunk.ts";

export interface BuildProtoInput {
  readonly source?: string | null;
  readonly lineDefined?: number;
  readonly nups?: number;
  readonly numparams?: number;
  readonly isVararg?: number;
  readonly maxStackSize?: number;
  readonly lines?: readonly number[];
  readonly locals?: readonly { name: string; startpc: number; endpc: number }[];
  readonly upvalues?: readonly string[];
  readonly constants?: readonly LuaConstant[];
  readonly protos?: readonly BuildProtoInput[];
  readonly code?: readonly number[];
}

class ByteWriter {
  readonly bytes: number[] = [];
  u8(value: number): void {
    this.bytes.push(value & 0xff);
  }
  u32(value: number): void {
    const normalized = value >>> 0;
    this.u8(normalized);
    this.u8(normalized >>> 8);
    this.u8(normalized >>> 16);
    this.u8(normalized >>> 24);
  }
  i32(value: number): void {
    this.u32(value | 0);
  }
  string(value: string | null): void {
    if (value === null) {
      this.u32(0);
      return;
    }
    this.u32(value.length + 1);
    for (let index = 0; index < value.length; index += 1) {
      this.u8(value.charCodeAt(index));
    }
    this.u8(0);
  }
  proto(proto: BuildProtoInput): void {
    let source = proto.source ?? null;
    if (source === null) {
      this.string(null);
    } else {
      this.string(source);
    }
    this.i32(proto.lineDefined ?? 0);
    this.u8(proto.nups ?? 0);
    this.u8(proto.numparams ?? 0);
    this.u8(proto.isVararg ?? 0);
    this.u8(proto.maxStackSize ?? 2);
    const lines = proto.lines ?? [];
    this.i32(lines.length);
    for (const line of lines) this.i32(line);
    const locals = proto.locals ?? [];
    this.i32(locals.length);
    for (const local of locals) {
      this.string(local.name);
      this.i32(local.startpc);
      this.i32(local.endpc);
    }
    const upvalues = proto.upvalues ?? [];
    this.i32(upvalues.length);
    for (const name of upvalues) this.string(name);
    const constants = proto.constants ?? [];
    this.i32(constants.length);
    for (const constant of constants) {
      if (constant.type === "nil") {
        this.u8(0);
      } else if (constant.type === "boolean") {
        this.u8(1);
        this.u8(constant.value ? 1 : 0);
      } else if (constant.type === "number") {
        this.u8(3);
        this.i32(constant.value);
      } else {
        this.u8(4);
        this.string(constant.value);
      }
    }
    const protos = proto.protos ?? [];
    this.i32(protos.length);
    for (const child of protos) this.proto(child);
    const code = proto.code ?? [];
    this.i32(code.length);
    for (const word of code) this.u32(word);
    void source;
  }
}

export function encodeLuaChunk(
  proto: BuildProtoInput,
  options: { readonly version?: 0x80 | 0x50; readonly headerOverride?: number[] } = {},
): Uint8Array {
  const writer = new ByteWriter();
  const version = options.version ?? 0x80;
  writer.u8(0x1b);
  writer.u8(0x4d);
  writer.u8(0x52);
  writer.u8(0x50);
  writer.u8(version);
  writer.u8(1);
  if (version === 0x50) {
    writer.u8(4); // sizeof(int)
    writer.u8(4); // sizeof(size_t)
    writer.u8(4); // sizeof(Instruction)
    writer.u8(6); // SIZE_OP
    writer.u8(8); // SIZE_A
    writer.u8(9); // SIZE_B
    writer.u8(9); // SIZE_C
    writer.u32(0x3f80_0000); // TEST_NUMBER 占位
    writer.u8(0); // flags
  }
  if (options.headerOverride !== undefined) {
    throw new Error("headerOverride 暂不支持");
  }
  writer.proto(proto);
  return new Uint8Array(writer.bytes);
}

export function encodeABC(op: string, A: number, B = 0, C = 0): number {
  const opcode = LUA50_OPCODES.indexOf(op as (typeof LUA50_OPCODES)[number]);
  if (opcode < 0) throw new Error(`未知 opcode：${op}`);
  return (
    ((opcode & 0x3f) |
      ((C & 0x1ff) << 6) |
      ((B & 0x1ff) << 15) |
      ((A & 0xff) << 24)) >>>
    0
  );
}

export function encodeABx(op: string, A: number, Bx: number): number {
  const opcode = LUA50_OPCODES.indexOf(op as (typeof LUA50_OPCODES)[number]);
  if (opcode < 0) throw new Error(`未知 opcode：${op}`);
  return (
    ((opcode & 0x3f) | ((Bx & 0x3ffff) << 6) | ((A & 0xff) << 24)) >>> 0
  );
}

export function encodeAsBx(op: string, A: number, sBx: number): number {
  return encodeABx(op, A, sBx + 131071);
}

export function protoFromInput(input: BuildProtoInput): LuaProto {
  const encode = (value: BuildProtoInput): LuaProto => ({
    source: value.source ?? null,
    lineDefined: value.lineDefined ?? 0,
    nups: value.nups ?? 0,
    numparams: value.numparams ?? 0,
    isVararg: value.isVararg ?? 0,
    maxStackSize: value.maxStackSize ?? 2,
    lines: value.lines ?? [],
    locals: value.locals ?? [],
    upvalueNames: value.upvalues ?? [],
    constants: value.constants ?? [],
    protos: (value.protos ?? []).map(encode),
    code: value.code ?? [],
  });
  return encode(input);
}
