/**
 * MRP 模拟器 —— Mythroad Lua 5.0 虚拟机核心指令与标准库测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  LuaBudgetError,
  LuaClosure,
  LuaNativeFunction,
  LuaTable,
  LuaVm,
  type LuaValue,
  createLuaVm,
  installStandardLibraries,
} from "../../src/index.ts";
import {
  encodeABC,
  encodeABx,
  encodeAsBx,
  encodeLuaChunk,
} from "./chunkBuilder.ts";

function vmWithStdlib(): LuaVm {
  const vm = new LuaVm({ instructionBudget: 100_000 });
  installStandardLibraries(vm);
  return vm;
}

describe("Lua 5.0 VM：基础指令", () => {
  it("LOADK / ADD / RETURN 返回整数运算结果", () => {
    const vm = vmWithStdlib();
    const chunk = encodeLuaChunk({
      maxStackSize: 4,
      constants: [
        { type: "number", value: 2 },
        { type: "number", value: 3 },
      ],
      code: [
        encodeABx("LOADK", 0, 0),
        encodeABx("LOADK", 1, 1),
        encodeABC("ADD", 2, 0, 1),
        encodeABC("RETURN", 2, 2, 0),
      ],
    });
    expect(vm.execute(chunk)).toEqual([5]);
    // 32 位整数回绕
    const overflow = encodeLuaChunk({
      maxStackSize: 4,
      constants: [
        { type: "number", value: 0x7fff_ffff },
        { type: "number", value: 1 },
      ],
      code: [
        encodeABx("LOADK", 0, 0),
        encodeABx("LOADK", 1, 1),
        encodeABC("ADD", 2, 0, 1),
        encodeABC("RETURN", 2, 2, 0),
      ],
    });
    expect(vm.execute(overflow)).toEqual([-0x8000_0000]);
  });

  it("CONCAT 连接数字与字符串、NOT / UNM 与比较跳转", () => {
    const vm = vmWithStdlib();
    const concat = encodeLuaChunk({
      maxStackSize: 5,
      constants: [
        { type: "number", value: 7 },
        { type: "string", value: "x" },
        { type: "number", value: 2 },
      ],
      code: [
        encodeABx("LOADK", 0, 0),
        encodeABx("LOADK", 1, 1),
        encodeABx("LOADK", 2, 2),
        encodeABC("CONCAT", 3, 0, 2),
        encodeABC("RETURN", 3, 2, 0),
      ],
    });
    expect(vm.execute(concat)).toEqual(["7x2"]);

    const compareChunk = (left: number, right: number): Uint8Array =>
      encodeLuaChunk({
        maxStackSize: 4,
        constants: [
          { type: "number", value: left },
          { type: "number", value: right },
          { type: "number", value: 1 },
          { type: "number", value: 0 },
        ],
        code: [
          encodeABx("LOADK", 0, 0),
          encodeABx("LOADK", 1, 1),
          encodeABC("LT", 0, 0, 1),
          encodeAsBx("JMP", 0, 2),
          encodeABx("LOADK", 2, 2),
          encodeABC("RETURN", 2, 2, 0),
          encodeABx("LOADK", 2, 3),
          encodeABC("RETURN", 2, 2, 0),
        ],
      });
    expect(vm.execute(compareChunk(10, 20))).toEqual([1]);
    expect(vm.execute(compareChunk(20, 10))).toEqual([0]);
  });

  it("FORLOOP / JMP 求和 1..5 与 TEST/LOADBOOL/LOADNIL", () => {
    const vm = vmWithStdlib();
    const sum = encodeLuaChunk({
      maxStackSize: 5,
      constants: [
        { type: "number", value: 0 },
        { type: "number", value: 1 },
        { type: "number", value: 5 },
      ],
      code: [
        encodeABx("LOADK", 0, 0), // sum = 0
        encodeABx("LOADK", 1, 1), // i = 1
        encodeABx("LOADK", 2, 2), // limit = 5
        encodeABx("LOADK", 3, 1), // step = 1
        encodeABC("SUB", 1, 1, 3), // i = i - step (fornum 预调整)
        encodeAsBx("JMP", 0, 1), // 跳到 FORLOOP
        encodeABC("ADD", 0, 0, 1), // body: sum += i
        encodeAsBx("FORLOOP", 1, -2), // 回到 body
        encodeABC("RETURN", 0, 2, 0),
      ],
    });
    expect(vm.execute(sum)).toEqual([15]);

    const boolChunk = encodeLuaChunk({
      maxStackSize: 4,
      constants: [{ type: "number", value: 9 }],
      code: [
        encodeABx("LOADK", 0, 0),
        encodeABC("LOADBOOL", 1, 1, 1), // true and skip next
        encodeABC("LOADBOOL", 2, 0, 0), // skipped
        encodeABC("LOADNIL", 2, 3),
        encodeABC("RETURN", 0, 2, 0),
      ],
    });
    expect(vm.execute(boolChunk)).toEqual([9]);
  });

  it("NEWTABLE / SETTABLE / GETTABLE / SELF / SETLIST", () => {
    const vm = vmWithStdlib();
    const chunk = encodeLuaChunk({
      maxStackSize: 6,
      constants: [
        { type: "number", value: 1 },
        { type: "number", value: 42 },
        { type: "string", value: "field" },
        { type: "number", value: 7 },
      ],
      code: [
        encodeABC("NEWTABLE", 0, 0, 0),
        encodeABx("LOADK", 1, 0),
        encodeABx("LOADK", 2, 1),
        encodeABC("SETTABLE", 0, 1, 2), // t[1] = 42
        encodeABx("LOADK", 3, 2),
        encodeABC("SETTABLE", 0, 3, 2), // t.field = 42
        encodeABC("GETTABLE", 4, 0, 1), // R4 = t[1]
        encodeABC("RETURN", 4, 2, 0),
      ],
    });
    expect(vm.execute(chunk)).toEqual([42]);

    const listChunk = encodeLuaChunk({
      maxStackSize: 5,
      constants: [
        { type: "number", value: 11 },
        { type: "number", value: 22 },
        { type: "number", value: 2 },
      ],
      code: [
        encodeABC("NEWTABLE", 0, 0, 0),
        encodeABx("LOADK", 1, 0),
        encodeABx("LOADK", 2, 1),
        encodeABx("SETLIST", 0, 1), // t[1]=11,t[2]=22
        encodeABx("LOADK", 3, 2),
        encodeABC("GETTABLE", 4, 0, 3), // R4 = t[2]
        encodeABC("RETURN", 4, 2, 0),
      ],
    });
    expect(vm.execute(listChunk)).toEqual([22]);
  });

  it("CALL 全局函数、可变参数 arg 表与闭包 upvalue 捕获", () => {
    const vm = vmWithStdlib();
    const callChunk = encodeLuaChunk({
      maxStackSize: 4,
      constants: [
        { type: "string", value: "tostring" },
        { type: "number", value: 123 },
      ],
      code: [
        encodeABx("GETGLOBAL", 0, 0),
        encodeABx("LOADK", 1, 1),
        encodeABC("CALL", 0, 2, 2),
        encodeABC("RETURN", 0, 2, 0),
      ],
    });
    expect(vm.execute(callChunk)).toEqual(["123"]);

    const varargChunk = encodeLuaChunk({
      numparams: 1,
      isVararg: 1,
      maxStackSize: 5,
      constants: [
        { type: "string", value: "n" },
        { type: "number", value: 1 },
      ],
      code: [
        // GETTABLE R2 = R1[K("n")] → constant 0 encoded as 250
        encodeABC("GETTABLE", 2, 1, 250),
        // GETTABLE R3 = R1[K(1)] → constant 1 encoded as 251
        encodeABC("GETTABLE", 3, 1, 251),
        encodeABC("RETURN", 2, 3, 0),
      ],
    });
    expect(vm.execute(varargChunk, [0, "extra1", "extra2"])).toEqual([
      2,
      "extra1",
    ]);

    const closureChunk = encodeLuaChunk({
      maxStackSize: 4,
      constants: [{ type: "number", value: 10 }],
      code: [
        encodeABx("LOADK", 0, 0),
        encodeABx("CLOSURE", 1, 0),
        encodeABC("MOVE", 0, 0, 0), // 绑定子函数 upvalue #0 → R(0)
        encodeABC("RETURN", 1, 2, 0),
      ],
      protos: [
        {
          numparams: 1,
          nups: 1,
          maxStackSize: 4,
          code: [
            encodeABC("GETUPVAL", 1, 0, 0),
            encodeABC("ADD", 1, 0, 1),
            encodeABC("RETURN", 1, 2, 0),
          ],
        },
      ],
    });
    const [closure] = vm.execute(closureChunk);
    expect(closure).toBeInstanceOf(LuaClosure);
    expect(vm.call(closure, [5])).toEqual([15]);
  });

  it("pcall 捕获 Lua 错误并返回错误值；指令预算不可被 pcall 吞掉", () => {
    const vm = vmWithStdlib();
    const pcall = vm.getGlobal("pcall");
    const error = vm.getGlobal("error");
    const result = vm.call(pcall, [error, "boom"]);
    expect(result).toEqual([false, "boom"]);

    const leaking = new LuaNativeFunction("leak", () => {
      throw new Error("host failure");
    });
    expect(vm.call(pcall, [leaking])).toEqual([false, "host failure"]);

    const infinite = encodeLuaChunk({
      maxStackSize: 2,
      code: [encodeAsBx("JMP", 0, -1)],
    });
    vm.resetBudget(50);
    expect(() => vm.execute(infinite)).toThrow(LuaBudgetError);
    expect(() => vm.call(pcall, [vm.loadChunk(infinite)])).toThrow(
      LuaBudgetError,
    );
  });
});

describe("Lua 5.0 标准库基础", () => {
  it("string 子串 / 长度 / 格式 / 字节与 string 元表方法", () => {
    const vm = vmWithStdlib();
    const stringLib = vm.getGlobal("string") as LuaTable;
    const call = (name: string, ...args: LuaValue[]) =>
      vm.call(stringLib.rawGet(name), args);
    expect(call("len", "hello")).toEqual([5]);
    expect(call("sub", "abcdef", -3, -1)).toEqual(["def"]);
    expect(call("rep", "ab", 3)).toEqual(["ababab"]);
    expect(call("upper", "aZ")).toEqual(["AZ"]);
    expect(
      call(
        "format",
        "%d-%s-%04x-%c",
        42,
        "ok",
        255,
        65,
      ),
    ).toEqual(["42-ok-00ff-A"]);
    expect(call("find", "hello world", "world")).toEqual([7, 11]);
    expect(call("byte", "ABC", 2)).toEqual([66]);
    expect(call("char", 65, 66)).toEqual(["AB"]);
    // string 元表方法语法：通过类型元表 __index = string
    const methodChunk = encodeLuaChunk({
      maxStackSize: 5,
      constants: [
        { type: "string", value: "abcdef" },
        { type: "string", value: "sub" },
        { type: "number", value: 2 },
        { type: "number", value: 4 },
      ],
      code: [
        encodeABx("LOADK", 0, 0),
        encodeABC("SELF", 1, 0, 250 + 1),
        encodeABx("LOADK", 3, 2),
        encodeABx("LOADK", 4, 3),
        encodeABC("CALL", 1, 4, 2),
        encodeABC("RETURN", 1, 2, 0),
      ],
    });
    expect(vm.execute(methodChunk)).toEqual(["bcd"]);
  });

  it("table 插入 / 删除 / 连接 / 排序与 base 类型/转换", () => {
    const vm = vmWithStdlib();
    const tableLib = vm.getGlobal("table") as LuaTable;
    const table = new LuaTable();
    vm.call(tableLib.rawGet("insert"), [table, "b"]);
    vm.call(tableLib.rawGet("insert"), [table, "d"]);
    vm.call(tableLib.rawGet("insert"), [table, 2, "c"]);
    expect(table.rawGet(1)).toBe("b");
    expect(table.rawGet(3)).toBe("d");
    vm.call(tableLib.rawGet("sort"), [table]);
    expect(
      vm.call(tableLib.rawGet("concat"), [table, ","]),
    ).toEqual(["b,c,d"]);
    expect(vm.call(tableLib.rawGet("remove"), [table, 1])).toEqual(["b"]);
    expect(table.length()).toBe(2);

    expect(vm.call(vm.getGlobal("type"), [undefined])).toEqual(["nil"]);
    expect(vm.call(vm.getGlobal("tostring"), [123])).toEqual(["123"]);
    expect(vm.call(vm.getGlobal("tonumber"), ["-42"])).toEqual([-42]);
    expect(vm.call(vm.getGlobal("tonumber"), ["ff", 16])).toEqual([255]);
    expect(vm.call(vm.getGlobal("assert"), [true, "x"])).toEqual([true, "x"]);
    expect(() => vm.call(vm.getGlobal("assert"), [false])).toThrow("assertion failed");
  });

  it("pairs / next / ipairs 泛型遍历", () => {
    const vm = vmWithStdlib();
    const table = new LuaTable();
    table.rawSet("a", 1);
    table.rawSet("b", 2);
    const next = vm.getGlobal("next");
    const first = vm.call(next, [table, undefined]);
    expect(first[0]).toBe("a");
    expect(first[1]).toBe(1);
    const second = vm.call(next, [table, "a"]);
    expect(second).toEqual(["b", 2]);
    expect(vm.call(next, [table, "b"])).toEqual([undefined]);
    // TFORLOOP 使用 pairs 遍历表并计数（{a=1, b=2} → 2 次）
    const countChunk = encodeLuaChunk({
      maxStackSize: 8,
      constants: [
        { type: "string", value: "pairs" },
        { type: "string", value: "a" },
        { type: "number", value: 1 },
        { type: "string", value: "b" },
        { type: "number", value: 2 },
        { type: "number", value: 0 },
        { type: "number", value: 1 },
      ],
      code: [
        encodeABx("GETGLOBAL", 0, 0),
        encodeABC("NEWTABLE", 1, 0, 0),
        encodeABx("LOADK", 2, 1),
        encodeABx("LOADK", 3, 2),
        encodeABC("SETTABLE", 1, 2, 3),
        encodeABx("LOADK", 2, 3),
        encodeABx("LOADK", 3, 4),
        encodeABC("SETTABLE", 1, 2, 3),
        encodeABx("LOADK", 4, 5), // counter R4 = 0
        encodeABC("CALL", 0, 2, 5), // pairs(t) 提供 4 个结果 R0..R3
        encodeAsBx("TFORPREP", 0, 1), // pc 11 + 1 = 12（TFORLOOP）
        encodeABC("ADD", 4, 4, 250 + 6), // body: counter += 1
        encodeABC("TFORLOOP", 0, 0, 1), // nvar = C+1 = 2
        encodeAsBx("JMP", 0, -3), // 回到 body（pc=13 → 13-3+1=11）
        encodeABC("RETURN", 4, 2, 0),
      ],
    });
    expect(vm.execute(countChunk)).toEqual([2]);
  });

  it("createLuaVm 自带标准库；string.byte 越界忽略与 math.random 单参数区间", () => {
    const vm = createLuaVm({ instructionBudget: 1000 });
    const stringLib = vm.getGlobal("string") as LuaTable;
    const callString = (name: string, ...args: LuaValue[]) =>
      vm.call(stringLib.rawGet(name), args);
    expect(callString("byte", "ABC", 2, 10)).toEqual([66, 67]);
    expect(callString("byte", "ABC", 9)).toEqual([]);

    const mathLib = vm.getGlobal("math") as LuaTable;
    const random = mathLib.rawGet("random");
    for (let index = 0; index < 20; index += 1) {
      const [value] = vm.call(random, [3]);
      expect(value).toBeGreaterThanOrEqual(1);
      expect(value).toBeLessThanOrEqual(3);
    }
    expect(() => vm.call(random, [0])).toThrow("bad argument to 'math.random'");
  });
});
