/**
 * MRP 模拟器 —— Mythroad `.mr`（Lua 5.0 chunk）解析与指令解码测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  MrChunkError,
  decodeLuaInstruction,
  parseLuaChunk,
} from "../../src/lua/chunk.ts";
import {
  encodeABC,
  encodeABx,
  encodeAsBx,
  encodeLuaChunk,
} from "./chunkBuilder.ts";

describe("Lua 5.0 / Mythroad .mr chunk 解析", () => {
  it("解析 0x80 精简头：函数原型 / 调试信息 / 常量 / 子函数 / 指令", () => {
    const bytes = encodeLuaChunk({
      source: "@start.mr",
      lineDefined: 0,
      nups: 0,
      numparams: 1,
      maxStackSize: 8,
      lines: [1, 2, 3],
      locals: [{ name: "a", startpc: 0, endpc: 2 }],
      upvalues: ["up"],
      constants: [
        { type: "nil" },
        { type: "number", value: 3629 },
        { type: "number", value: -1 },
        { type: "string", value: "caf\u00e9" },
        { type: "boolean", value: true },
      ],
      code: [encodeABC("MOVE", 1, 0, 0), encodeAsBx("JMP", 0, -2)],
      protos: [
        {
          source: null,
          lineDefined: 12,
          nups: 1,
          numparams: 0,
          isVararg: 1,
          maxStackSize: 4,
          constants: [{ type: "string", value: "child" }],
          code: [encodeABx("LOADK", 0, 0), encodeABC("RETURN", 0, 1, 0)],
        },
      ],
    });
    const proto = parseLuaChunk(bytes);
    expect(proto).toMatchObject({
      source: "@start.mr",
      lineDefined: 0,
      nups: 0,
      numparams: 1,
      isVararg: 0,
      maxStackSize: 8,
    });
    expect(proto.lines).toEqual([1, 2, 3]);
    expect(proto.locals).toEqual([{ name: "a", startpc: 0, endpc: 2 }]);
    expect(proto.upvalueNames).toEqual(["up"]);
    expect(proto.constants).toEqual([
        { type: "nil" },
        { type: "number", value: 3629 },
        { type: "number", value: -1 },
        { type: "string", value: "caf\u00e9" },
        { type: "boolean", value: true },
    ]);
    expect(proto.code).toEqual([
      encodeABC("MOVE", 1, 0, 0),
      encodeAsBx("JMP", 0, -2),
    ]);
    expect(proto.protos).toHaveLength(1);
    expect(proto.protos[0]).toMatchObject({
      // 子函数 source=null 继承父 source
      source: "@start.mr",
      lineDefined: 12,
      nups: 1,
      numparams: 0,
      isVararg: 1,
      maxStackSize: 4,
    });
    expect(proto.protos[0]!.constants).toEqual([
      { type: "string", value: "child" },
    ]);
    expect(proto.protos[0]!.code).toEqual([
      encodeABx("LOADK", 0, 0),
      encodeABC("RETURN", 0, 1, 0),
    ]);
  });

  it("解析 0x50 完整头变体并校验尺寸自检字段", () => {
    const bytes = encodeLuaChunk(
      {
        source: "@dump.lua",
        maxStackSize: 2,
        constants: [{ type: "number", value: 42 }],
        code: [encodeABC("RETURN", 0, 1, 0)],
      },
      { version: 0x50 },
    );
    expect(parseLuaChunk(bytes)).toMatchObject({
      source: "@dump.lua",
      constants: [{ type: "number", value: 42 }],
      code: [encodeABC("RETURN", 0, 1, 0)],
    });
    const broken = bytes.slice();
    broken[0x09] = 7; // 破坏 SIZE_OP 自检
    expect(() => parseLuaChunk(broken)).toThrow(MrChunkError);
  });

  it("解码 35 条指令的操作数与 RK 常量位", () => {
    expect(decodeLuaInstruction(encodeABC("GETGLOBAL", 2, 0, 0))).toMatchObject({
      name: "GETGLOBAL",
      A: 2,
      Bx: 0,
    });
    const load = decodeLuaInstruction(encodeABx("LOADK", 3, 3629));
    expect(load).toMatchObject({
      name: "LOADK",
      op: 1,
      A: 3,
      Bx: 3629,
      sBx: 3629 - 131071,
    });
    const add = decodeLuaInstruction(encodeABC("ADD", 4, 2, 0x105));
    expect(add).toMatchObject({
      name: "ADD",
      A: 4,
      B: 2,
      C: 0x105,
      BIsConstant: false,
      CIsConstant: true,
    });
    const lowK = decodeLuaInstruction(encodeABC("ADD", 1, 250, 255));
    expect(lowK).toMatchObject({
      B: 250,
      C: 255,
      BIsConstant: true,
      CIsConstant: true,
    });
    const jmp = decodeLuaInstruction(encodeAsBx("JMP", 0, -5));
    expect(jmp.name).toBe("JMP");
    expect(jmp.sBx).toBe(-5);
    expect(decodeLuaInstruction(0x0000_003f)).toMatchObject({
      op: 63,
      name: "OP_63",
    });
  });

  it("拒绝畸形 / 截断 / 残留 / 非法常量类型输入（MrChunkError）", () => {
    const valid = encodeLuaChunk({
      source: "@x",
      maxStackSize: 2,
      constants: [{ type: "nil" }],
      code: [encodeABC("RETURN", 0, 1, 0)],
    });
    expect(() => parseLuaChunk(new Uint8Array(0))).toThrow(MrChunkError);
    expect(() => parseLuaChunk(valid.slice(0, 3))).toThrow(MrChunkError);
    const badMagic = valid.slice();
    badMagic[1] = 0x4c;
    expect(() => parseLuaChunk(badMagic)).toThrow(MrChunkError);
    const badEndian = valid.slice();
    badEndian[5] = 0;
    expect(() => parseLuaChunk(badEndian)).toThrow(MrChunkError);
    for (let length = 0; length < valid.length; length += 1) {
      expect(() => parseLuaChunk(valid.slice(0, length))).toThrow(MrChunkError);
    }
    const trailing = new Uint8Array(valid.length + 1);
    trailing.set(valid);
    expect(() => parseLuaChunk(trailing)).toThrow(MrChunkError);
    expect(() => parseLuaChunk(null as never)).toThrow(TypeError);
  });
});
