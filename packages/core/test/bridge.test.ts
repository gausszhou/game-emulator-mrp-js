/**
 * MRP 模拟器 —— Host → Guest 重入、事件排队与异常清理测试（阶段 2.3）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  AbiBridge,
  CODE_START,
  GuestFaultError,
  HEAP_START,
  STACK_TOP,
  UNICORN_ERR,
  UnknownApiError,
  captureRegisterSnapshot,
  formatRegisterSnapshot,
  toThumbAddress,
  type RegisterSnapshot,
} from "../src/index.ts";
import {
  ARM_B_SELF,
  ARM_BX_LR,
  THUMB_BX_LR,
  armAddImm,
  armAddReg,
  armBl,
  armBx,
  armBytes,
  armLdrImm,
  armMovImm,
  armMovReg,
  thumbAddReg,
  thumbBytes,
} from "./helpers.ts";

const C = CODE_START;

function snapshotOf(bridge: AbiBridge): RegisterSnapshot {
  return captureRegisterSnapshot(bridge.cpu);
}

describe("Host → Guest 回调", () => {
  it("ARM 回调注入 R0–R3，经哨兵返回结果并恢复外层寄存器现场", async () => {
    const bridge = await AbiBridge.create();
    try {
      expect(bridge.cpu.readRegister("sp")).toBe(STACK_TOP);
      const cb = C + 0x200;
      bridge.cpu.writeMemory(
        cb,
        armBytes([
          armAddReg(0, 0, 1),
          armAddReg(0, 0, 2),
          ARM_BX_LR,
        ]),
      );

      // 外层（主程序）现场
      bridge.cpu.writeRegister("r0", 0x1111);
      bridge.cpu.writeRegister("r1", 0x2222);
      bridge.cpu.writeRegister("r2", 0x3333);
      bridge.cpu.writeRegister("r3", 0x4444);
      bridge.cpu.writeRegister("r4", 0x5555);
      bridge.cpu.writeRegister("r12", 0x6666);
      bridge.cpu.writeRegister("lr", 0x7777);
      bridge.cpu.writeRegister("pc", C + 0x40);
      bridge.cpu.writeRegister("cpsr", 0x13);
      const before = snapshotOf(bridge);

      const result = bridge.invokeGuest(cb, [10, 20, 30]);
      expect(result).toEqual({ status: "completed", result: 60 });
      expect(bridge.busy).toBe(false);
      expect(snapshotOf(bridge)).toEqual(before);
    } finally {
      bridge.close();
    }
  });

  it("回调超过 4 个参数时对齐栈并向 [SP] 注入，返回后恢复 SP", async () => {
    const bridge = await AbiBridge.create();
    try {
      const cb = C + 0x300;
      bridge.cpu.writeMemory(
        cb,
        armBytes([
          armAddReg(0, 0, 1),
          armAddReg(0, 0, 2),
          armAddReg(0, 0, 3),
          armLdrImm(4, 13, 0),
          armAddReg(0, 0, 4),
          armLdrImm(5, 13, 4),
          armAddReg(0, 0, 5),
          ARM_BX_LR,
        ]),
      );
      const initialSp = STACK_TOP - 4; // 刻意非 8 字节对齐
      bridge.cpu.writeRegister("sp", initialSp);
      const result = bridge.invokeGuest(cb, [1, 2, 3, 4, 5, 6]);
      expect(result).toEqual({ status: "completed", result: 21 });
      expect(bridge.cpu.readRegister("sp")).toBe(initialSp);
    } finally {
      bridge.close();
    }
  });

  it("可调用 Thumb 回调（入口最低位为 1）", async () => {
    const bridge = await AbiBridge.create();
    try {
      const cb = C + 0x400;
      bridge.cpu.writeMemory(
        cb + 0x100,
        thumbBytes([thumbAddReg(0, 1), THUMB_BX_LR]),
      );
      const result = bridge.invokeGuest(toThumbAddress(cb + 0x100), [5, 7]);
      expect(result).toEqual({ status: "completed", result: 12 });
    } finally {
      bridge.close();
    }
  });

  it("回调预算耗尽时中止并恢复外层现场", async () => {
    const bridge = await AbiBridge.create();
    try {
      const good = C + 0x200;
      bridge.cpu.writeMemory(good, armBytes([armAddReg(0, 0, 1), ARM_BX_LR]));
      const stuck = C + 0x500;
      bridge.cpu.writeMemory(stuck, armBytes([ARM_B_SELF]));

      bridge.cpu.writeRegister("r0", 0xaaaa);
      bridge.cpu.writeRegister("pc", C + 0x40);
      const before = snapshotOf(bridge);

      const outcome = bridge.invokeGuest(stuck, [], { instructionBudget: 25 });
      expect(outcome).toEqual({
        status: "budget-exceeded",
        pc: stuck,
        mode: "arm",
      });
      expect(bridge.busy).toBe(false);
      expect(snapshotOf(bridge)).toEqual(before);

      // 死循环回调被中止后桥接器仍可正常调用其它回调
      expect(bridge.invokeGuest(good, [1, 2])).toEqual({
        status: "completed",
        result: 3,
      });
    } finally {
      bridge.close();
    }
  });

  it("回调中 stopGuest 可中止本轮并恢复外层现场", async () => {
    const bridge = await AbiBridge.create();
    try {
      const cb = C + 0x600;
      const halt = bridge.registerApi(
        { name: "halt", args: [], returns: "void" },
        (context) => {
          context.bridge.stopGuest();
        },
      );
      bridge.cpu.writeMemory(
        cb,
        armBytes([armBl(cb, halt.address), armMovImm(0, 0x99), ARM_BX_LR]),
      );
      bridge.cpu.writeRegister("r0", 0x1234);
      bridge.cpu.writeRegister("pc", C + 0x40);
      const before = snapshotOf(bridge);

      const outcome = bridge.invokeGuest(cb);
      expect(outcome).toEqual({
        status: "stopped",
        pc: cb + 4,
        mode: "arm",
      });
      expect(bridge.busy).toBe(false);
      expect(snapshotOf(bridge)).toEqual(before);
    } finally {
      bridge.close();
    }
  });

  it("回调异常（零页访问）恢复外层现场，并保留可继续使用的桥接器", async () => {
    const bridge = await AbiBridge.create();
    try {
      const bad = C + 0x600;
      bridge.cpu.writeMemory(
        bad,
        armBytes([armMovImm(0, 0), armLdrImm(1, 0)]),
      );
      const good = C + 0x700;
      bridge.cpu.writeMemory(good, armBytes([armAddReg(0, 0, 1), ARM_BX_LR]));

      bridge.cpu.writeRegister("r0", 0x5555);
      bridge.cpu.writeRegister("r1", 0x6666);
      bridge.cpu.writeRegister("lr", 0x7777);
      bridge.cpu.writeRegister("pc", C + 0x40);
      const before = snapshotOf(bridge);

      let caught: unknown;
      try {
        bridge.invokeGuest(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GuestFaultError);
      const fault = caught as GuestFaultError;
      expect(fault.code).toBe(UNICORN_ERR.READ_UNMAPPED);
      expect(fault.snapshot.pc).toBe(bad + 4);
      expect(fault.snapshot.r0).toBe(0);
      expect(fault.message).toMatch(/寄存器快照/);
      expect(bridge.busy).toBe(false);
      expect(snapshotOf(bridge)).toEqual(before);

      expect(bridge.invokeGuest(good, [1, 2])).toEqual({
        status: "completed",
        result: 3,
      });
    } finally {
      bridge.close();
    }
  });

  it("回调中调用未知 API 抛出 UnknownApiError，现场与桥接器恢复", async () => {
    const bridge = await AbiBridge.create();
    try {
      const cb = C + 0x200;
      const unknownAddress = 0x0001_0000 + 2 * 4;
      bridge.cpu.writeMemory(cb, armBytes([armBl(cb, unknownAddress), ARM_BX_LR]));
      bridge.cpu.writeRegister("r0", 0x1234);
      bridge.cpu.writeRegister("pc", C + 0x40);
      const before = snapshotOf(bridge);

      expect(() => bridge.invokeGuest(cb)).toThrow(UnknownApiError);
      expect(bridge.busy).toBe(false);
      expect(snapshotOf(bridge)).toEqual(before);
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: null,
        index: 2,
      });
    } finally {
      bridge.close();
    }
  });
});

describe("重入纪律与事件队列", () => {
  it("主程序执行期间请求的回调排队，本轮结束后按 FIFO 派发", async () => {
    const bridge = await AbiBridge.create();
    try {
      const events: string[] = [];
      const cb = C + 0x200;
      const log = bridge.registerApi(
        { name: "log", args: ["u32"], returns: "void" },
        (_context, value) => {
          events.push(`log:${value}`);
        },
      );
      let mainWrites = 0;
      const request = bridge.registerApi(
        { name: "request", args: ["u32"], returns: "void" },
        (context, value) => {
          const queued = context.bridge.invokeGuest(cb, [value]);
          events.push(`${queued.status}:${queued.status === "queued" ? queued.queueLength : -1}`);
          // 主程序调用后、队列派发前不应执行回调内的 log:2
          mainWrites += 1;
        },
      );
      // 主程序：log 1 → request 7 → log 3；在第二次 log 返回后停止
      bridge.cpu.writeMemory(
        C,
        armBytes([
          armMovImm(0, 1),
          armBl(C + 4, log.address),
          armMovImm(0, 7),
          armBl(C + 12, request.address),
          armMovImm(0, 3),
          armBl(C + 20, log.address),
        ]),
      );
      // 回调：r0 暂存到 r4、LR 暂存到 r5 → log 2 → r0 = r4 + 1 → bx r5
      bridge.cpu.writeMemory(
        cb,
        armBytes([
          armMovReg(4, 0),
          armMovReg(5, 14),
          armMovImm(0, 2),
          armBl(cb + 12, log.address),
          armAddImm(0, 4, 1),
          armBx(5),
        ]),
      );

      const run = bridge.runGuest(C, { until: C + 24 });
      expect(run.reason).toBe("until");
      expect(events).toEqual(["log:1", "queued:1", "log:3"]);
      expect(mainWrites).toBe(1);
      expect(bridge.queuedCallCount).toBe(1);

      const dispatched = bridge.dispatchQueuedGuestCalls();
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]!.call).toEqual({ callbackAddress: cb, args: [7] });
      expect(dispatched[0]!.outcome).toEqual({
        status: "completed",
        result: 8,
      });
      expect(events).toEqual(["log:1", "queued:1", "log:3", "log:2"]);
      expect(bridge.queuedCallCount).toBe(0);
    } finally {
      bridge.close();
    }
  });

  it("回调执行期间再次请求回调也会排队，不嵌套进入 Guest", async () => {
    const bridge = await AbiBridge.create();
    try {
      const cbA = C + 0x200;
      const cbB = C + 0x300;
      let requestStatus: string | undefined;
      const requestB = bridge.registerApi(
        { name: "requestB", args: [], returns: "u32" },
        (context) => {
          const result = context.bridge.invokeGuest(cbB, [5]);
          requestStatus = result.status;
          return result.status === "queued" ? 11 : 22;
        },
      );
      // A：保存 LR 到 r5 → bl requestB → r0 += 1 → bx r5
      bridge.cpu.writeMemory(
        cbA,
        armBytes([
          armMovReg(5, 14),
          armBl(cbA + 4, requestB.address),
          armAddImm(0, 0, 1),
          armBx(5),
        ]),
      );
      // B：r0 += 1 → bx lr
      bridge.cpu.writeMemory(cbB, armBytes([armAddImm(0, 0, 1), ARM_BX_LR]));

      const outer = bridge.invokeGuest(cbA);
      expect(requestStatus).toBe("queued");
      expect(outer).toEqual({ status: "completed", result: 12 });
      expect(bridge.queuedCallCount).toBe(1);

      const dispatched = bridge.dispatchQueuedGuestCalls();
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]!.call).toEqual({ callbackAddress: cbB, args: [5] });
      expect(dispatched[0]!.outcome).toEqual({
        status: "completed",
        result: 6,
      });
      expect(bridge.queuedCallCount).toBe(0);
    } finally {
      bridge.close();
    }
  });

  it("dispatchQueuedGuestCalls 遵守 maxEvents 并保持 FIFO 顺序", async () => {
    const bridge = await AbiBridge.create();
    try {
      const cb1 = C + 0x200;
      const cb2 = C + 0x300;
      bridge.cpu.writeMemory(cb1, armBytes([armAddImm(0, 0, 10), ARM_BX_LR]));
      bridge.cpu.writeMemory(cb2, armBytes([armAddImm(0, 0, 20), ARM_BX_LR]));
      const queue = bridge.registerApi(
        { name: "queue", args: [], returns: "void" },
        (context) => {
          context.bridge.invokeGuest(cb1, [1]);
          context.bridge.invokeGuest(cb2, [2]);
        },
      );
      bridge.cpu.writeMemory(C, armBytes([armBl(C, queue.address)]));
      expect(bridge.runGuest(C, { until: C + 4 }).reason).toBe("until");
      expect(bridge.queuedCallCount).toBe(2);

      const first = bridge.dispatchQueuedGuestCalls({ maxEvents: 1 });
      expect(first).toHaveLength(1);
      expect(first[0]!.call).toEqual({ callbackAddress: cb1, args: [1] });
      expect(first[0]!.outcome).toEqual({ status: "completed", result: 11 });
      expect(bridge.queuedCallCount).toBe(1);

      const second = bridge.dispatchQueuedGuestCalls();
      expect(second).toHaveLength(1);
      expect(second[0]!.call).toEqual({ callbackAddress: cb2, args: [2] });
      expect(second[0]!.outcome).toEqual({ status: "completed", result: 22 });
      expect(bridge.queuedCallCount).toBe(0);
    } finally {
      bridge.close();
    }
  });

  it("重入期间调用 runGuest / dispatch 会被拒绝，避免嵌套执行", async () => {
    const bridge = await AbiBridge.create();
    try {
      const cb = C + 0x200;
      const errors: string[] = [];
      const nest = bridge.registerApi(
        { name: "nest", args: [], returns: "void" },
        (context) => {
          try {
            context.bridge.runGuest(C + 0x40);
          } catch (error) {
            errors.push((error as Error).message);
          }
          try {
            context.bridge.dispatchQueuedGuestCalls();
          } catch (error) {
            errors.push((error as Error).message);
          }
        },
      );
      bridge.cpu.writeMemory(
        cb,
        armBytes([armMovReg(5, 14), armBl(cb + 4, nest.address), armBx(5)]),
      );
      expect(bridge.invokeGuest(cb)).toEqual({
        status: "completed",
        result: 0,
      });
      expect(errors).toHaveLength(2);
      expect(errors[0]).toContain("runGuest");
      expect(errors[1]).toContain("本轮结束");
    } finally {
      bridge.close();
    }
  });
});

describe("故障快照与生命周期", () => {
  it("零页解引用触发带寄存器快照的 GuestFaultError", async () => {
    const bridge = await AbiBridge.create();
    try {
      bridge.cpu.writeMemory(
        C,
        armBytes([armMovImm(0, 0), armLdrImm(1, 0), ARM_BX_LR]),
      );
      let caught: unknown;
      try {
        bridge.runGuest(C);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GuestFaultError);
      const fault = caught as GuestFaultError;
      expect(fault.code).toBe(UNICORN_ERR.READ_UNMAPPED);
      expect(fault.codeName).toBe("UC_ERR_READ_UNMAPPED");
      expect(fault.snapshot.pc).toBe(C + 4);
      expect(fault.snapshot.r0).toBe(0);
      expect(fault.snapshot.mode).toBe("arm");
      expect(fault.message).toContain("UC_ERR_READ_UNMAPPED");
      expect(fault.message).toMatch(/寄存器快照/);
      expect(fault.message).toContain("pc=0x00100004");
      expect(bridge.busy).toBe(false);
      expect(formatRegisterSnapshot(fault.snapshot)).toBe(
        fault.message.split("\n").slice(1).join("\n"),
      );
    } finally {
      bridge.close();
    }
  });

  it("越界（未映射）访问与非法 PC 跳转都被捕获并带快照", async () => {
    const bridge = await AbiBridge.create();
    try {
      // 读取 0x02000000（地址空间之外）→ READ_UNMAPPED
      bridge.cpu.writeMemory(C, armBytes([armLdrImm(0, 1)]));
      bridge.cpu.writeRegister("r1", 0x0200_0000);
      let caught: unknown;
      try {
        bridge.runGuest(C);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GuestFaultError);
      expect((caught as GuestFaultError).code).toBe(
        UNICORN_ERR.READ_UNMAPPED,
      );
      expect((caught as GuestFaultError).snapshot.pc).toBe(C);

      // 跳到堆区（RW，不可执行 / 非代码段）→ 被守卫或 Unicorn 权限捕获
      bridge.cpu.writeMemory(C + 0x100, armBytes([armBx(4)]));
      bridge.cpu.writeRegister("r4", HEAP_START);
      let jump: unknown;
      try {
        bridge.runGuest(C + 0x100);
      } catch (error) {
        jump = error;
      }
      expect(jump).toBeInstanceOf(GuestFaultError);
      const fault = jump as GuestFaultError;
      expect(fault.codeName).toMatch(/MRP_ERR_INVALID_PC|UC_ERR_FETCH_PROT/);
      expect(fault.message).toMatch(/寄存器快照/);
      expect(bridge.busy).toBe(false);
    } finally {
      bridge.close();
    }
  });

  it("API 中 stopGuest 使主程序本轮以 stopped 结束", async () => {
    const bridge = await AbiBridge.create();
    try {
      const halt = bridge.registerApi(
        { name: "halt", args: [], returns: "void" },
        (context) => {
          context.bridge.stopGuest();
        },
      );
      bridge.cpu.writeMemory(
        C,
        armBytes([
          armMovImm(0, 1),
          armBl(C + 4, halt.address),
          armMovImm(0, 2),
          ARM_BX_LR,
        ]),
      );
      const result = bridge.runGuest(C);
      expect(result).toEqual({
        reason: "stopped",
        pc: C + 8,
        mode: "arm",
        thumb: false,
      });
      expect(bridge.cpu.readRegister("r0")).toBe(1);
      expect(bridge.busy).toBe(false);
    } finally {
      bridge.close();
    }
  });

  it("入口 / 回调 / 参数校验与关闭后的行为", async () => {
    const bridge = await AbiBridge.create();
    try {
      expect(() => bridge.runGuest(HEAP_START)).toThrow(RangeError);
      expect(() => bridge.runGuest(-1)).toThrow(RangeError);
      expect(() => bridge.invokeGuest(0)).toThrow(RangeError);
      expect(() => bridge.invokeGuest(C, [1.5])).toThrow(TypeError);
      expect(() =>
        bridge.dispatchQueuedGuestCalls({ maxEvents: -1 }),
      ).toThrow(RangeError);
    } finally {
      bridge.close();
    }
    expect(bridge.closed).toBe(true);
    bridge.close();
    expect(() => bridge.runGuest(C)).toThrow(/已关闭/);
    expect(() => bridge.invokeGuest(C)).toThrow(/已关闭/);
    expect(() => bridge.registerApi({ name: "x" }, () => undefined)).toThrow(
      /已关闭/,
    );
    expect(() => bridge.dispatchQueuedGuestCalls()).toThrow(/已关闭/);
  });
});
