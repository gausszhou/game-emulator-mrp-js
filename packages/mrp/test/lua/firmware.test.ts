/**
 * MRP 模拟器 —— Mythroad 固件 API 层与 `.mr` 启动流程测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  LuaNativeFunction,
  LuaTable,
  MythroadFirmware,
  MYTHROAD_FLAGS,
  createLuaVm,
  type LuaValue,
  type MythroadDrawCommand,
  type MythroadExtensionBridge,
  type MythroadFileSystem,
  type MythroadFirmwareOptions,
} from "../../src/index.ts";
import {
  encodeABC,
  encodeABx,
  encodeLuaChunk,
} from "./chunkBuilder.ts";

function bytesOf(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index);
  }
  return bytes;
}

function textOf(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes);
}

function makeFirmware(options: MythroadFirmwareOptions = {}): {
  vm: ReturnType<typeof createLuaVm>;
  firmware: MythroadFirmware;
} {
  const vm = createLuaVm({ instructionBudget: 100_000 });
  const firmware = new MythroadFirmware(vm, options).install();
  return { vm, firmware };
}

describe("Mythroad 固件：系统函数与全局", () => {
  it("GetSysInfo / _com / _t / _gc / _error / Exit 与 _mr_param", () => {
    let exited = 0;
    const { vm, firmware } = makeFirmware({
      clock: () => 1234,
      parameter: "param-value",
      onExit: () => {
        exited += 1;
      },
      sysinfo: { hsman: "sdk", vmver: 1968, scrw: 240, scrh: 320 },
    });
    const getSysInfo = vm.getGlobal("GetSysInfo");
    const info = vm.call(getSysInfo, [])[0] as LuaTable;
    expect(info.rawGet("vmver")).toBe(1968);
    expect(info.rawGet("hsman")).toBe("sdk");
    expect(info.rawGet("scrw")).toBe(240);
    expect(info.rawGet("scrh")).toBe(320);
    expect(info.rawGet("ScreenW")).toBe(240);
    expect(info.rawGet("hsver")).toBe(0);
    expect(vm.getGlobal("_mr_param")).toBe("param-value");
    expect(vm.getGlobal("_mr_entry")).toBe("_dsm");

    const com = vm.getGlobal("_com");
    expect(vm.call(com, [3629, 2913])).toEqual([0]);
    expect(firmware.bi & MYTHROAD_FLAGS.BI).toBe(MYTHROAD_FLAGS.BI);
    expect(vm.call(com, [401, 120])).toEqual([240]);
    expect(firmware.screenWidth).toBe(120);
    expect((vm.call(getSysInfo, [])[0] as LuaTable).rawGet("scrw")).toBe(120);
    expect(vm.call(com, [406, 160])).toEqual([320]);
    expect(firmware.screenHeight).toBe(160);
    expect(vm.call(com, [1])).toEqual([1234]);
    expect(vm.call(com, [100])).toEqual([0]);
    expect(vm.call(com, [400, 25])).toEqual([0]);
    expect(firmware.sleepRequests).toBe(1);

    const typeFunction = vm.getGlobal("_t");
    expect(vm.call(typeFunction, [undefined])).toEqual(["nil"]);
    expect(vm.call(typeFunction, [true])).toEqual(["bool"]);
    expect(vm.call(typeFunction, [7])).toEqual(["num"]);
    expect(vm.call(typeFunction, ["x"])).toEqual(["str"]);
    expect(vm.call(typeFunction, [new LuaTable()])).toEqual(["tab"]);
    expect(vm.call(typeFunction, [new LuaNativeFunction("f", () => [])])).toEqual(["func"]);

    expect(vm.call(vm.getGlobal("_gc"), [512])).toEqual([0]);
    expect(firmware.gcThreshold).toBe(512);
    expect(() => vm.call(vm.getGlobal("_error"), ["boom"])).toThrow("boom");
    expect(() => vm.call(vm.getGlobal("Exit"), [])).toThrow("Exiting...");
    expect(firmware.exited).toBe(true);
    expect(exited).toBe(1);
  });

  it("位运算辅助与 sys 查询", () => {
    const { vm } = makeFirmware({
      clock: () => 42,
      dateTime: () => new Date(2020, 0, 2, 3, 4, 5),
    });
    const call = (name: string, ...args: LuaValue[]) => vm.call(vm.getGlobal(name), args);
    expect(call("_and", 0b1100, 0b1010)).toEqual([0b1000]);
    expect(call("_or", 0b1100, 0b1010)).toEqual([0b1110]);
    expect(call("_xor", 0b1100, 0b1010)).toEqual([0b0110]);
    expect(call("_not", 0)).toEqual([1]);
    expect(call("_not", 5)).toEqual([0]);
    expect(call("_mod", 17, 5)).toEqual([2]);

    const sys = vm.getGlobal("sys") as LuaTable;
    expect(vm.call(sys.rawGet("getuptime"), [])).toEqual([42]);
    const datetime = vm.call(sys.rawGet("datetime"), [])[0] as LuaTable;
    expect(datetime.rawGet("year")).toBe(2020);
    expect(datetime.rawGet("mon")).toBe(1);
    expect(datetime.rawGet("day")).toBe(2);
    expect(datetime.rawGet("hour")).toBe(3);
    expect(datetime.rawGet("min")).toBe(4);
    expect(datetime.rawGet("sec")).toBe(5);
  });
});

describe("Mythroad 固件：字符串扩展与指针登记", () => {
  it("string.pack / string.unpack / string.subV", () => {
    const { vm, firmware } = makeFirmware();
    const stringLib = vm.getGlobal("string") as LuaTable;
    const call = (name: string, ...args: LuaValue[]) =>
      vm.call(stringLib.rawGet(name), args);

    const packed = call("pack", "II", 1, 0x0102_0304)[0] as string;
    expect([...packed].map((character) => character.charCodeAt(0))).toEqual([
      1, 0, 0, 0, 4, 3, 2, 1,
    ]);
    expect(call("unpack", "II", packed)).toEqual([1, 0x0102_0304, 9]);

    expect(call("pack", ">h", -2)).toHaveLength(1);
    const bigEndian = call("pack", ">h", -2)[0] as string;
    expect([...bigEndian].map((character) => character.charCodeAt(0))).toEqual([
      0xff, 0xfe,
    ]);
    expect(call("unpack", ">h", bigEndian)).toEqual([-2, 3]);

    const packedInts = call("pack", "iii", 5001, 1234, 0)[0] as string;
    expect(packedInts.length).toBe(12);
    expect(call("unpack", "iii", packedInts)).toEqual([5001, 1234, 0, 13]);

    const [pointer, length] = call("subV", "abc");
    expect(length).toBe(3);
    expect(pointer).not.toBe(0);
    expect(firmware.resolveBytes(pointer as number, 3)).toEqual(bytesOf("abc"));
    expect(() => firmware.resolveBytes(pointer as number, 4)).toThrow("越界");

    const terminated = call("pack", "s", "ab")[0] as string;
    expect(terminated).toBe("ab\u0000");
    expect(call("unpack", "s", terminated)).toEqual(["ab", 4]);
  });

  it("超长指针登记会抛出 Lua 错误", () => {
    const { vm, firmware } = makeFirmware({ maxRegisteredPointers: 1 });
    const stringLib = vm.getGlobal("string") as LuaTable;
    const subV = stringLib.rawGet("subV");
    vm.call(subV, ["a"]);
    expect(() => vm.call(subV, ["b"])).toThrow("指针区已满");
    expect(firmware.resolveBytes(1)).toBeUndefined();
  });
});

describe("Mythroad 固件：file 与绘制", () => {
  it("file.open / read / write / seek / close 与 sys 文件查询", () => {
    const files = new Map<string, Uint8Array>();
    files.set("hello.txt", bytesOf("hello"));
    const filesystem: MythroadFileSystem = {
      read: (name) => files.get(name),
      write: (name, bytes) => {
        files.set(name, new Uint8Array(bytes));
        return true;
      },
    };
    const { vm } = makeFirmware({ filesystem });
    const file = vm.getGlobal("file") as LuaTable;
    const open = file.rawGet("open");

    const missing = vm.call(open, ["missing.txt", 1]);
    expect(missing[0]).toBeUndefined();
    expect(missing[1]).toContain("file err");
    expect(missing[2]).toBe(1);

    const handle = vm.call(open, ["hello.txt", 1])[0] as LuaTable;
    expect(vm.call(file.rawGet("state"), [handle])).toEqual([0]);
    expect(vm.call(handle.rawGet("read"), [handle, 2])).toEqual(["he"]);
    expect(vm.call(handle.rawGet("read"), [handle, 2])).toEqual(["ll"]);
    expect(vm.call(handle.rawGet("close"), [handle])).toEqual([true]);
    expect(vm.call(file.rawGet("state"), [handle])).toEqual([1]);
    expect(() => vm.call(handle.rawGet("read"), [handle, 2])).toThrow(
      "attempt to use a closed file",
    );
    expect(vm.call(file.rawGet("readAll"), ["hello.txt"])).toEqual(["hello"]);

    const created = vm.call(open, ["new.txt", 2 | 8])[0] as LuaTable;
    expect(vm.call(created.rawGet("write"), [created, "abc"])).toEqual([true]);
    expect(vm.call(created.rawGet("seek"), [created, 0, 1])).toEqual([1]);
    expect(vm.call(created.rawGet("write"), [created, "Z"])).toEqual([true]);
    vm.call(created.rawGet("close"), [created]);
    expect(textOf(files.get("new.txt")!)).toBe("aZc");

    const sys = vm.getGlobal("sys") as LuaTable;
    expect(vm.call(sys.rawGet("getFileLen"), ["hello.txt"])).toEqual([5]);
    expect(vm.call(sys.rawGet("getFileInfo"), ["hello.txt"])).toEqual([1]);
    expect(vm.call(sys.rawGet("getFileInfo"), ["missing.txt"])).toEqual([8]);
  });

  it("绘制函数记录有界 DrawCommand 并调用 onDraw", () => {
    const commands: MythroadDrawCommand[] = [];
    const { vm, firmware } = makeFirmware({
      maxDrawCommands: 2,
      onDraw: (command) => commands.push(command),
    });
    vm.call(vm.getGlobal("_clearScr"), [1, 2, 3]);
    vm.call(vm.getGlobal("_drawRect"), [4, 5, 6, 7, 8, 9, 10]);
    vm.call(vm.getGlobal("_drawPoint"), [1, 2, 3, 4, 5]);
    vm.call(vm.getGlobal("_drawLine"), [1, 2, 3, 4, 5, 6, 7]);
    expect(commands).toHaveLength(4);
    expect(firmware.drawCommands).toHaveLength(2);
    expect(firmware.droppedDrawCommands).toBe(2);
    expect(firmware.drawCommands[0]).toEqual({
      type: "point",
      x: 1,
      y: 2,
      r: 3,
      g: 4,
      b: 5,
    });
    expect(firmware.drawCommands[1]).toEqual({
      type: "line",
      x1: 1,
      y1: 2,
      x2: 3,
      y2: 4,
      r: 5,
      g: 6,
      b: 7,
    });
  });
});

describe("Mythroad 固件：定时器与 _strCom", () => {
  it("TimerStart / TimerStop / pollTimer 触发回调", () => {
    let now = 0;
    let fired = 0;
    const { vm, firmware } = makeFirmware({ clock: () => now });
    vm.setGlobal(
      "dealtimer",
      new LuaNativeFunction("dealtimer", () => {
        fired += 1;
      }),
    );
    const start = vm.getGlobal("TimerStart");
    const stop = vm.getGlobal("TimerStop");
    vm.call(start, [0, 50, "dealtimer"]);
    expect(firmware.timerState.running).toBe(true);
    expect(firmware.timerState.callbackName).toBe("dealtimer");
    now = 49;
    expect(firmware.pollTimer()).toBe(false);
    now = 50;
    expect(firmware.pollTimer()).toBe(true);
    expect(fired).toBe(1);
    expect(firmware.timerState.running).toBe(false);

    vm.call(start, [0, 10, "missing_callback"]);
    now = 100;
    expect(firmware.pollTimer()).toBe(false);
    vm.call(stop, []);
    expect(firmware.timerState.running).toBe(false);
  });

  it("_strCom 601/602 读 VFS，800/801 走扩展桥，表指针可解析", () => {
    const mrcLoader = bytesOf("mrc-loader-bytes");
    const cfunction = bytesOf("cfunction-bytes-0123456789");
    const files = new Map<string, Uint8Array>([
      ["mrc_loader.ext", mrcLoader],
      ["cfunction.ext", cfunction],
    ]);
    const loaded: Uint8Array[] = [];
    const calls: Array<{
      code: number;
      length: number;
      pointer: number | undefined;
      hasBytes: boolean;
    }> = [];
    let firmware!: MythroadFirmware;
    const extensions: MythroadExtensionBridge = {
      loadExtension: (input) => {
        if (input.bytes === undefined) throw new Error("无法解析指针");
        loaded.push(new Uint8Array(input.bytes));
        return loaded.length === 1 ? 3 : 0;
      },
      callExtension: (input, code) => {
        calls.push({
          code,
          length: input.length,
          pointer: input.pointer,
          hasBytes: input.bytes !== undefined,
        });
        if (code === 1) {
          const pointer = firmware.registerBytes(cfunction);
          const output = new Uint8Array(8);
          const view = new DataView(output.buffer);
          view.setUint32(0, pointer, true);
          view.setUint32(4, cfunction.length, true);
          return { output, returnValue: 0 };
        }
        return { output: new Uint8Array(0), returnValue: 0 };
      },
    };
    const vm = createLuaVm({ instructionBudget: 100_000 });
    firmware = new MythroadFirmware(vm, {
      filesystem: { read: (name) => files.get(name) },
      extensions,
    }).install();
    const strCom = vm.getGlobal("_strCom");
    expect(vm.call(strCom, [601, "mrc_loader.ext"])).toEqual([textOf(mrcLoader)]);
    expect(vm.call(strCom, [601, "missing.ext"])).toEqual([undefined]);
    expect(vm.call(strCom, [602, "mrc_loader.ext"])).toEqual([0]);
    expect(vm.call(strCom, [602, "missing.ext"])).toEqual([undefined]);

    expect(vm.call(strCom, [800, textOf(mrcLoader), 0])).toEqual([3]);
    const [output] = vm.call(strCom, [801, "", 1]);
    const stringLib = vm.getGlobal("string") as LuaTable;
    const unpacked = vm.call(stringLib.rawGet("unpack"), ["II", output]);
    const pointer = unpacked[0] as number;
    const length = unpacked[1] as number;
    expect(pointer).not.toBe(0);
    const image = new LuaTable();
    image.rawSet(1, pointer);
    image.rawSet(2, length);
    expect(vm.call(strCom, [800, image, 0])).toEqual([0]);
    expect(loaded).toHaveLength(2);
    expect(loaded[0]).toEqual(mrcLoader);
    expect(loaded[1]).toEqual(cfunction);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      code: 1,
      length: 0,
      pointer: undefined,
      hasBytes: true,
    });

    const initTable = new LuaTable();
    initTable.rawSet(1, 1);
    initTable.rawSet(2, 1968);
    expect(vm.call(strCom, [801, initTable, 6])).toEqual(["", 0]);
    expect(calls[1]).toEqual({
      code: 6,
      length: 1968,
      pointer: 1,
      hasBytes: false,
    });

    const bogus = new LuaTable();
    bogus.rawSet(1, 12345);
    bogus.rawSet(2, 4);
    expect(() => vm.call(strCom, [800, bogus, 0])).toThrow("无法解析指针");

  });

  it("缺少扩展调用桥时 _strCom(801) 给出可读错误", () => {
    const { vm } = makeFirmware();
    expect(() => vm.call(vm.getGlobal("_strCom"), [801, "", 1])).toThrow(
      "扩展调用桥尚未实现",
    );
  });
});

describe("Mythroad 固件：合成 PvZ 启动路径", () => {
  it("按 _strCom 601 → 800 → 801 → string.unpack → 800 的顺序完成扩展加载", () => {
    const mrcLoader = bytesOf("mrc-loader");
    const cfunction = bytesOf("cfunction-image");
    let firmware!: MythroadFirmware;
    const loaded: Uint8Array[] = [];
    const extensions: MythroadExtensionBridge = {
      loadExtension: (input) => {
        loaded.push(new Uint8Array(input.bytes!));
        return loaded.length === 1 ? 3 : 0;
      },
      callExtension: (_input, code) => {
        if (code !== 1) return { output: new Uint8Array(0), returnValue: 0 };
        const pointer = firmware.registerBytes(cfunction);
        const output = new Uint8Array(8);
        const view = new DataView(output.buffer);
        view.setUint32(0, pointer, true);
        view.setUint32(4, cfunction.length, true);
        return { output, returnValue: 0 };
      },
    };
    const vm = createLuaVm({ instructionBudget: 100_000 });
    firmware = new MythroadFirmware(vm, {
      filesystem: {
        read: (name) => (name === "mrc_loader.ext" ? mrcLoader : undefined),
      },
      extensions,
    }).install();
    const constants = [
      { type: "string", value: "_strCom" },
      { type: "number", value: 601 },
      { type: "string", value: "mrc_loader.ext" },
      { type: "number", value: 800 },
      { type: "number", value: 0 },
      { type: "number", value: 801 },
      { type: "string", value: "" },
      { type: "number", value: 1 },
      { type: "string", value: "string" },
      { type: "string", value: "unpack" },
      { type: "string", value: "II" },
    ] as const;
    const chunk = encodeLuaChunk({
      maxStackSize: 16,
      constants,
      code: [
        encodeABx("GETGLOBAL", 0, 0),
        encodeABx("LOADK", 1, 1),
        encodeABx("LOADK", 2, 2),
        encodeABC("CALL", 0, 3, 2),
        encodeABx("GETGLOBAL", 1, 0),
        encodeABx("LOADK", 2, 3),
        encodeABC("MOVE", 3, 0, 0),
        encodeABx("LOADK", 4, 4),
        encodeABC("CALL", 1, 4, 2),
        encodeABx("GETGLOBAL", 2, 0),
        encodeABx("LOADK", 3, 5),
        encodeABx("LOADK", 4, 6),
        encodeABx("LOADK", 5, 7),
        encodeABC("CALL", 2, 4, 3),
        encodeABx("GETGLOBAL", 4, 8),
        encodeABC("GETTABLE", 4, 4, 250 + 9),
        encodeABx("LOADK", 5, 10),
        encodeABC("MOVE", 6, 2, 0),
        encodeABC("CALL", 4, 3, 3),
        encodeABC("NEWTABLE", 6, 0, 0),
        encodeABC("MOVE", 7, 4, 0),
        encodeABC("MOVE", 8, 5, 0),
        encodeABx("SETLIST", 6, 1),
        encodeABx("GETGLOBAL", 9, 0),
        encodeABx("LOADK", 10, 3),
        encodeABC("MOVE", 11, 6, 0),
        encodeABx("LOADK", 12, 4),
        encodeABC("CALL", 9, 4, 2),
        encodeABC("MOVE", 2, 9, 0),
        encodeABC("RETURN", 1, 3, 0),
      ],
    });
    expect(vm.execute(chunk)).toEqual([3, 0]);
    expect(loaded).toHaveLength(2);
    expect(loaded[0]).toEqual(mrcLoader);
    expect(loaded[1]).toEqual(cfunction);
    expect(firmware.exited).toBe(false);
  });
});
