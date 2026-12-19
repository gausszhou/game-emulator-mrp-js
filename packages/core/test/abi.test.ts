/**
 * MRP 模拟器 —— Guest → Host ABI 桥接测试（阶段 2.2）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  AbiBridge,
  CODE_START,
  DEFAULT_INSTRUCTION_BUDGET,
  GuestFaultError,
  STACK_TOP,
  UnknownApiError,
  toThumbAddress,
  type ApiCallRecord,
} from "../src/index.ts";
import {
  armBl,
  armBx,
  armBytes,
  armMovImm,
  armStrImm,
  armSubImm,
  ARM_B_SELF,
  THUMB_BX_LR,
  thumbAddImm8,
  thumbBlx,
  thumbBytes,
  thumbMovImm8,
} from "./helpers.ts";

const C = CODE_START;

describe("API 注册与描述校验", () => {
  it("顺序分配跳板槽位并拒绝非法 / 重复描述", async () => {
    const bridge = await AbiBridge.create();
    try {
      const first = bridge.registerApi(
        { name: "first", args: ["u32"], returns: "u32" },
        (_ctx, value) => value + 1,
      );
      const second = bridge.registerApi({ name: "second" }, () => undefined);
      expect(first).toMatchObject({
        index: 0,
        address: 0x0001_0000,
        name: "first",
      });
      expect(second).toMatchObject({
        index: 1,
        address: 0x0001_0004,
        name: "second",
      });
      expect(bridge.apiCount).toBe(2);
      expect(bridge.apiAddress("first")).toBe(0x0001_0000);
      expect(bridge.apiAddress("second")).toBe(0x0001_0004);
      expect(bridge.apiAddress("missing")).toBeUndefined();

      expect(() =>
        bridge.registerApi({ name: "first" }, () => undefined),
      ).toThrow(/名称重复/);
      expect(() => bridge.registerApi({ name: "  " }, () => undefined)).toThrow(
        TypeError,
      );
      expect(() =>
        bridge.registerApi(
          { name: "badArg", args: ["u64" as never] },
          () => undefined,
        ),
      ).toThrow(TypeError);
      expect(() =>
        bridge.registerApi(
          { name: "badReturn", returns: "u64" as never },
          () => undefined,
        ),
      ).toThrow(TypeError);
      expect(() =>
        bridge.registerApi({ name: "badImpl" }, undefined as never),
      ).toThrow(TypeError);
    } finally {
      bridge.close();
    }
  });
});

describe("Guest → Host：AAPCS 参数与返回值", () => {
  it("ARM 调用系统函数：R0–R3 传参、结果写回 R0 并返回 LR", async () => {
    const records: ApiCallRecord[] = [];
    const bridge = await AbiBridge.create({
      onApiCall: (record) => records.push(record),
    });
    try {
      const add = bridge.registerApi(
        { name: "add", args: ["u32", "u32"], returns: "u32" },
        (_ctx, a, b) => (a + b) >>> 0,
      );
      const program = [
        armMovImm(0, 2),
        armMovImm(1, 3),
        armBl(C + 8, add.address),
      ];
      bridge.cpu.writeMemory(C, armBytes(program));

      const result = bridge.runGuest(C, { until: C + 12 });
      expect(result).toEqual({
        reason: "until",
        pc: C + 12,
        mode: "arm",
        thumb: false,
      });
      expect(bridge.cpu.readRegister("r0")).toBe(5);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        address: add.address,
        index: 0,
        name: "add",
        args: [2, 3],
        result: 5,
      });
      expect(bridge.recentCalls).toEqual(records);
    } finally {
      bridge.close();
    }
  });

  it("i32 参数按有符号解释、返回值按 32 位写回", async () => {
    const bridge = await AbiBridge.create();
    try {
      const seen: number[] = [];
      const negate = bridge.registerApi(
        { name: "negate", args: ["i32"], returns: "i32" },
        (_ctx, value) => {
          seen.push(value);
          return -value;
        },
      );
      bridge.cpu.writeMemory(C, armBytes([armBl(C, negate.address)]));
      bridge.cpu.writeRegister("r0", 0xffff_ffff);

      const result = bridge.runGuest(C, { until: C + 4 });
      expect(result.reason).toBe("until");
      expect(seen).toEqual([-1]);
      expect(bridge.cpu.readRegister("r0")).toBe(1);
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "negate",
        args: [-1],
        result: 1,
      });
    } finally {
      bridge.close();
    }
  });

  it("void 返回不修改 R0", async () => {
    const bridge = await AbiBridge.create();
    try {
      const seen: number[] = [];
      const touch = bridge.registerApi(
        { name: "touch", args: ["pointer", "u32"], returns: "void" },
        (_ctx, pointer, extra) => {
          seen.push(pointer, extra);
          return 0xdead_beef; // void 返回值应被忽略
        },
      );
      bridge.cpu.writeMemory(
        C,
        armBytes([
          armMovImm(0, 0xaa),
          armMovImm(1, 7),
          armBl(C + 8, touch.address),
        ]),
      );

      const result = bridge.runGuest(C, { until: C + 12 });
      expect(result.reason).toBe("until");
      expect(seen).toEqual([0xaa, 7]);
      expect(bridge.cpu.readRegister("r0")).toBe(0xaa);
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "touch",
        args: [0xaa, 7],
      });
      expect(bridge.recentCalls.at(-1)?.result).toBeUndefined();
    } finally {
      bridge.close();
    }
  });

  it("超过 4 个参数按小端 32 位字从 [SP] 读取", async () => {
    const bridge = await AbiBridge.create();
    try {
      const sum6 = bridge.registerApi(
        {
          name: "sum6",
          args: ["u32", "u32", "u32", "u32", "u32", "u32"],
          returns: "u32",
        },
        (_ctx, a, b, c, d, e, f) => a + b + c + d + e + f,
      );
      const program = [
        armMovImm(0, 1),
        armMovImm(1, 2),
        armMovImm(2, 3),
        armMovImm(3, 4),
        armSubImm(13, 13, 8), // sub sp, sp, #8
        armMovImm(4, 5),
        armMovImm(5, 6),
        armStrImm(4, 13, 0), // str r4, [sp]
        armStrImm(5, 13, 4), // str r5, [sp, #4]
        armBl(C + 9 * 4, sum6.address),
      ];
      bridge.cpu.writeMemory(C, armBytes(program));
      const returnAddress = C + program.length * 4;

      const result = bridge.runGuest(C, { until: returnAddress });
      expect(result.reason).toBe("until");
      expect(result.pc).toBe(returnAddress);
      expect(bridge.cpu.readRegister("r0")).toBe(21);
      expect(bridge.cpu.readRegister("sp")).toBe(STACK_TOP - 8);
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "sum6",
        args: [1, 2, 3, 4, 5, 6],
        result: 21,
      });
    } finally {
      bridge.close();
    }
  });

  it("Thumb 调用 ARM 系统函数后按 LR 最低位恢复 Thumb 模式", async () => {
    const bridge = await AbiBridge.create();
    try {
      const add = bridge.registerApi(
        { name: "add", args: ["u32", "u32"], returns: "u32" },
        (_ctx, a, b) => a + b,
      );
      const thumbCode = C + 0x100;
      bridge.cpu.writeMemory(
        thumbCode,
        thumbBytes([
          thumbMovImm8(0, 2), // movs r0, #2
          thumbMovImm8(1, 3), // movs r1, #3
          thumbBlx(4), // blx r4（ARM 桩地址）
          thumbAddImm8(0, 1), // adds r0, #1
          THUMB_BX_LR,
        ]),
      );
      bridge.cpu.writeRegister("r4", add.address);

      const until = thumbCode + 8;
      const result = bridge.runGuest(toThumbAddress(thumbCode), { until });
      expect(result).toEqual({
        reason: "until",
        pc: until,
        mode: "thumb",
        thumb: true,
      });
      // API 返回 r0=5，随后 Thumb adds 指令把 r0 变为 6，证明模式恢复正确
      expect(bridge.cpu.readRegister("r0")).toBe(6);
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "add",
        args: [2, 3],
        result: 5,
      });
    } finally {
      bridge.close();
    }
  });

  it("API 返回地址不在合法代码段时抛出带快照的错误", async () => {
    const bridge = await AbiBridge.create();
    try {
      let called = 0;
      const echo = bridge.registerApi(
        { name: "echo", args: [], returns: "u32" },
        () => {
          called += 1;
          return 99;
        },
      );
      bridge.cpu.writeRegister("r4", echo.address);
      // mov lr, #0 ; bx r4 → 进入桩时 LR=0，返回地址非法
      bridge.cpu.writeMemory(C, armBytes([armMovImm(14, 0), armBx(4)]));
      expect(() => bridge.runGuest(C)).toThrow(GuestFaultError);
      try {
        bridge.runGuest(C);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(GuestFaultError);
        const fault = error as GuestFaultError;
        expect(fault.codeName).toBe("MRP_ERR_INVALID_RETURN_ADDRESS");
        expect(fault.message).toMatch(/LR=0x00000000/);
        expect(fault.message).toMatch(/寄存器快照/);
      }
      // 返回地址校验先于宿主实现执行
      expect(called).toBe(0);
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "echo",
        error: expect.stringContaining("返回地址"),
      } satisfies Partial<ApiCallRecord>);
      expect(bridge.busy).toBe(false);
    } finally {
      bridge.close();
    }
  });
});

describe("未知 API、调用日志与恢复", () => {
  it("调用未注册槽位抛出可读 UnknownApiError，并记录调用日志", async () => {
    const bridge = await AbiBridge.create();
    try {
      bridge.registerApi({ name: "one", args: [], returns: "u32" }, () => 1);
      const unknownSlot = 3;
      const unknownAddress = 0x0001_0000 + unknownSlot * 4;
      bridge.cpu.writeMemory(
        C,
        armBytes([armBl(C, unknownAddress)]),
      );

      let caught: unknown;
      try {
        bridge.runGuest(C);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(UnknownApiError);
      const error = caught as UnknownApiError;
      expect(error.address).toBe(unknownAddress);
      expect(error.index).toBe(unknownSlot);
      expect(error.message).toContain("未知系统 API");
      expect(error.message).toContain("槽位 3");
      expect(error.message).toMatch(/寄存器快照/);
      expect(error.recentCalls.at(-1)).toMatchObject({
        name: null,
        index: unknownSlot,
        address: unknownAddress,
        error: "unknown-api",
      });
      expect(bridge.busy).toBe(false);

      // 故障后桥接器仍可继续使用
      bridge.cpu.writeMemory(
        C + 0x40,
        armBytes([armBl(C + 0x40, 0x0001_0000)]),
      );
      const ok = bridge.runGuest(C + 0x40, { until: C + 0x44 });
      expect(ok.reason).toBe("until");
      expect(bridge.cpu.readRegister("r0")).toBe(1);
    } finally {
      bridge.close();
    }
  });

  it("宿主实现异常转换为带快照的 GuestFaultError，并保留原因", async () => {
    const bridge = await AbiBridge.create();
    try {
      const boom = bridge.registerApi(
        { name: "boom", args: [], returns: "u32" },
        () => {
          throw new Error("宿主实现失败");
        },
      );
      bridge.cpu.writeMemory(C, armBytes([armBl(C, boom.address)]));
      let caught: unknown;
      try {
        bridge.runGuest(C);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GuestFaultError);
      const fault = caught as GuestFaultError;
      expect(fault.codeName).toBe("MRP_ERR_ABORTED");
      expect(fault.message).toContain("宿主实现失败");
      expect(fault.message).toMatch(/寄存器快照/);
      expect(fault.cause).toBeInstanceOf(Error);
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "boom",
        error: "宿主实现失败",
      });
      expect(bridge.busy).toBe(false);
    } finally {
      bridge.close();
    }
  });

  it("返回值不是有限数字时报错", async () => {
    const bridge = await AbiBridge.create();
    try {
      const bad = bridge.registerApi(
        { name: "bad", args: [], returns: "u32" },
        () => Number.NaN,
      );
      bridge.cpu.writeMemory(C, armBytes([armBl(C, bad.address)]));
      expect(() => bridge.runGuest(C)).toThrow(GuestFaultError);
      expect(bridge.recentCalls.at(-1)?.error).toContain("返回值不是有限数字");
    } finally {
      bridge.close();
    }
  });

  it("recentCalls 受 callLogLimit 限制，onApiCall 记录完整流水", async () => {
    const records: ApiCallRecord[] = [];
    const bridge = await AbiBridge.create({
      callLogLimit: 2,
      onApiCall: (record) => records.push(record),
    });
    try {
      const inc = bridge.registerApi(
        { name: "inc", args: ["u32"], returns: "u32" },
        (_ctx, value) => value + 1,
      );
      const program = [
        armMovImm(0, 1),
        armBl(C + 4, inc.address),
        armBl(C + 8, inc.address),
        armBl(C + 12, inc.address),
      ];
      bridge.cpu.writeMemory(C, armBytes(program));
      const result = bridge.runGuest(C, { until: C + 16 });
      expect(result.reason).toBe("until");
      expect(bridge.cpu.readRegister("r0")).toBe(4);

      expect(records).toHaveLength(3);
      expect(records.map((record) => record.sequence)).toEqual([1, 2, 3]);
      expect(records.map((record) => record.result)).toEqual([2, 3, 4]);
      expect(records.map((record) => record.args)).toEqual([[1], [2], [3]]);

      expect(bridge.recentCalls).toHaveLength(2);
      expect(bridge.recentCalls.map((record) => record.sequence)).toEqual([2, 3]);
      expect(bridge.recentCalls.map((record) => record.result)).toEqual([3, 4]);
      // 返回的日志快照不共享内部数组
      (bridge.recentCalls as ApiCallRecord[]).pop();
      expect(bridge.recentCalls).toHaveLength(2);
    } finally {
      bridge.close();
    }
  });

  it("默认预算为防死循环上限，非法预算参数被拒绝", async () => {
    expect(DEFAULT_INSTRUCTION_BUDGET).toBe(1_000_000);
    await expect(AbiBridge.create({ instructionBudget: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(AbiBridge.create({ instructionBudget: 1.5 })).rejects.toThrow(
      RangeError,
    );
    const bridge = await AbiBridge.create();
    try {
      bridge.cpu.writeMemory(C + 0x200, armBytes([ARM_B_SELF]));
      const stuck = bridge.runGuest(C + 0x200, { instructionBudget: 50 });
      expect(stuck.reason).toBe("budget");
      expect(stuck.pc).toBe(C + 0x200);
      expect(bridge.busy).toBe(false);
      expect(() =>
        bridge.runGuest(C, { instructionBudget: 0 }),
      ).toThrow(RangeError);
      expect(() =>
        bridge.invokeGuest(C, [], { instructionBudget: -5 }),
      ).toThrow(RangeError);
    } finally {
      bridge.close();
    }
  });
});
