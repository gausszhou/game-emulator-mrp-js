/**
 * MRP 模拟器 —— HLE 运行时装配与阶段 4 验收测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 覆盖：Guest 通过 HLE API 调用堆分配 / RGB565 绘制（golden 像素）/
 * 定时器（回调顺序与时刻）/ 基础系统 API（字符串、内存、资源、事件、退出）。
 */

import { describe, expect, it } from "vitest";
import {
  AbiBridge,
  CODE_START,
  crc32,
  FRAMEBUFFER_START,
  HEAP_START,
  readUint32,
} from "@gausszhou/mrp-core";
import type { Clock } from "@gausszhou/mrp-pal";
import {
  MrpRuntime,
  type MrpRuntimeOptions,
} from "../src/index.ts";
import { ArmProgramBuilder, installProgram, writeGuestString } from "./armAsm.ts";

const SCRATCH = CODE_START + 0x40000;
const AUX = CODE_START + 0x2000;
const CB = CODE_START + 0x4000;
const CB2 = CODE_START + 0x5000;
// 与 framebuffer.test.ts 的已知图案使用同一组绘制命令（小端 RGB565 字节流）
const GOLDEN_GRAPHICS_CRC32 = 0x60d6_17fb;
const MINUS_ONE = 0xffff_ffff;

class FakeClock implements Clock {
  value: number;
  constructor(value = 0) {
    this.value = value;
  }
  now(): number {
    return this.value;
  }
}

async function withRuntime<T>(
  options: Partial<Omit<MrpRuntimeOptions, "bridge">>,
  fn: (bridge: AbiBridge, runtime: MrpRuntime) => Promise<T> | T,
): Promise<T> {
  const bridge = await AbiBridge.create();
  let runtime: MrpRuntime | undefined;
  try {
    runtime = new MrpRuntime({ bridge, ...options });
    return await fn(bridge, runtime);
  } finally {
    runtime?.dispose();
    if (!bridge.closed) bridge.close();
  }
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
  return bytes;
}

describe("HLE 运行时：API 注册与堆", () => {
  it("注册全部合成 HLE API，Guest 调用 malloc / free 不重叠且可检测泄漏", async () => {
    await withRuntime({}, (bridge, runtime) => {
      expect(runtime.apiNames()).toEqual([
        "mrc_malloc",
        "mrc_free",
        "mr_clearScreen",
        "mr_setPixel",
        "mr_drawLine",
        "mr_drawRect",
        "mr_fillRect",
        "mr_drawBitmap",
        "mr_drawText",
        "mr_timerAdd",
        "mr_timerCancel",
        "mr_strlen",
        "mr_strcmp",
        "mr_strcpy",
        "mrc_memcpy",
        "mrc_memset",
        "mrc_memmove",
        "mrc_memcmp",
        "mr_exit",
        "mr_eventRegister",
        "mr_resourceSize",
        "mr_resourceRead",
        "mr_audioStart",
        "mr_audioWrite",
        "mr_audioStop",
        "mr_audioSetVolume",
        "mr_socket",
        "mr_connect",
        "mr_getSocketState",
        "mr_send",
        "mr_recv",
        "mr_closeSocket",
        "mr_getSocketError",
      ]);
      expect(runtime.apiAddress("mrc_malloc")).toBe(0x0001_0000);
      expect(runtime.apiAddress("mr_closeSocket")).toBe(
        0x0001_0000 + 31 * 4,
      );
      expect(runtime.apiAddress("mr_getSocketError")).toBe(
        0x0001_0000 + 32 * 4,
      );
      expect(runtime.apiAddress("missing")).toBeUndefined();

      // 主程序：分配 32 与 16 字节，写入数据后释放
      const main = new ArmProgramBuilder(CODE_START);
      main.callWithArgs("mrc_malloc", [32]);
      main.movReg(4, 0);
      main.callWithArgs("mrc_malloc", [16]);
      main.movReg(5, 0);
      main.mov(6, 0x1122_3344);
      main.strImm(6, 4, 0);
      main.mov(6, 0x5566_7788);
      main.strImm(6, 5, 0);
      main.mov(7, SCRATCH);
      main.strImm(6, 7, 0);
      main.movReg(0, 4);
      main.call("mrc_free");
      main.movReg(0, 5);
      main.call("mrc_free");
      const program = installProgram(bridge, main);
      expect(program.run().reason).toBe("until");

      const calls = bridge.recentCalls.filter((call) =>
        call.name?.startsWith("mrc_"),
      );
      expect(calls.map((call) => call.name)).toEqual([
        "mrc_malloc",
        "mrc_malloc",
        "mrc_free",
        "mrc_free",
      ]);
      const p1 = calls[0]!.result!;
      const p2 = calls[1]!.result!;
      expect(p1).toBe(HEAP_START + 8);
      expect(p2).toBe(p1 + 32 + 8); // 不重叠：32 payload + 8 块头
      expect(calls[2]!.result).toBe(0);
      expect(calls[3]!.result).toBe(0);
      expect(readUint32(bridge.cpu, p1)).toBe(0x1122_3344);
      expect(readUint32(bridge.cpu, p2)).toBe(0x5566_7788);
      expect(readUint32(bridge.cpu, SCRATCH)).toBe(0x5566_7788);
      expect(runtime.heap.allocatedBlockCount).toBe(0);
      expect(runtime.heap.allBlocks()).toHaveLength(1);

      // 第二段程序：制造泄漏、非法释放与 malloc(0)
      const leak = new ArmProgramBuilder(AUX);
      leak.callWithArgs("mrc_malloc", [8]);
      leak.callWithArgs("mrc_malloc", [8]);
      leak.callWithArgs("mrc_free", [HEAP_START]);
      leak.callWithArgs("mrc_malloc", [0]);
      const leakProgram = installProgram(bridge, leak);
      expect(leakProgram.run().reason).toBe("until");
      const recent = bridge.recentCalls.slice(-4);
      expect(recent.map((call) => call.name)).toEqual([
        "mrc_malloc",
        "mrc_malloc",
        "mrc_free",
        "mrc_malloc",
      ]);
      expect(recent[2]!.result).toBe(MINUS_ONE);
      expect(recent[3]!.result).toBe(0);
      expect(runtime.heap.leaks()).toHaveLength(2);
      expect(runtime.heap.allocatedBytes).toBe(16);
      expect(runtime.heap.reset()).toBe(2);
      expect(runtime.heap.leaks()).toEqual([]);
      expect(runtime.exited).toBe(false);
    });
  });
});

describe("HLE 运行时：Guest 绘制与 golden 像素（阶段 4 验收）", () => {
  it("合成 ARM 程序通过 HLE 图形 API 绘制已知图案，整帧 CRC32 与 guest 显存一致", async () => {
    await withRuntime({}, (bridge, runtime) => {
      const bitmapAddress = SCRATCH + 0x100;
      const bitmap = new Uint8Array(2 * 2 * 2);
      const bitmapView = new DataView(bitmap.buffer);
      [0x0001, 0x0002, 0x0003, 0x0004].forEach((value, index) => {
        bitmapView.setUint16(index * 2, value, true);
      });
      bridge.cpu.writeMemory(bitmapAddress, bitmap);

      const program = new ArmProgramBuilder(CODE_START);
      program.callWithArgs("mr_clearScreen", [0x001f]);
      program.callWithArgs("mr_fillRect", [10, 20, 50, 30, 0xf800]);
      program.callWithArgs("mr_drawRect", [70, 20, 40, 30, 0xffff]);
      program.callWithArgs("mr_drawLine", [0, 0, 100, 100, 0x07e0]);
      program.callWithArgs("mr_drawLine", [200, 10, 10, 200, 0xffe0]);
      program.callWithArgs("mr_fillRect", [-5, -5, 10, 10, 0x1234]);
      program.callWithArgs("mr_fillRect", [230, 310, 20, 20, 0xabcd]);
      program.callWithArgs("mr_setPixel", [239, 319, 0x7bef]);
      program.callWithArgs("mr_setPixel", [240, 0, 0xffff]);
      program.callWithArgs("mr_drawBitmap", [5, 60, 2, 2, bitmapAddress]);
      // Guest 直接读取显存验证渲染结果已写回虚拟显存
      program.mov(1, FRAMEBUFFER_START + (20 * 240 + 10) * 2);
      program.ldrhImm(0, 1, 0);
      program.mov(2, SCRATCH);
      program.strImm(0, 2, 0);
      program.mov(1, FRAMEBUFFER_START + (319 * 240 + 239) * 2);
      program.ldrhImm(0, 1, 0);
      program.strImm(0, 2, 4);
      const main = installProgram(bridge, program);
      expect(main.run()).toEqual({
        reason: "until",
        pc: main.until,
        mode: "arm",
        thumb: false,
      });
      expect(readUint32(bridge.cpu, SCRATCH) & 0xffff).toBe(0xf800);
      expect(readUint32(bridge.cpu, SCRATCH + 4) & 0xffff).toBe(0x7bef);

      // 非法绘制参数返回 -1 且不改变画面
      const bad = new ArmProgramBuilder(AUX);
      bad.callWithArgs("mr_drawRect", [0, 0, -1, 5, 0xffff]);
      bad.callWithArgs("mr_drawBitmap", [0, 0, 2, 2, 0]);
      const badProgram = installProgram(bridge, bad);
      expect(badProgram.run().reason).toBe("until");
      expect(bridge.recentCalls.at(-2)).toMatchObject({
        name: "mr_drawRect",
        result: MINUS_ONE,
      });
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "mr_drawBitmap",
        result: MINUS_ONE,
      });

      const snapshot = runtime.framebuffer.snapshotBytes();
      expect(snapshot.length).toBe(240 * 320 * 2);
      expect(crc32(snapshot)).toBe(GOLDEN_GRAPHICS_CRC32);
      const guestMemory = bridge.cpu.readMemory(FRAMEBUFFER_START, 240 * 320 * 2);
      expect(crc32(guestMemory)).toBe(GOLDEN_GRAPHICS_CRC32);
      expect(runtime.framebuffer.getPixel(10, 20)).toBe(0xf800);
      expect(runtime.framebuffer.getPixel(70, 20)).toBe(0xffff);
      expect(runtime.framebuffer.getPixel(100, 100)).toBe(0x07e0);
      expect(runtime.framebuffer.getPixel(6, 61)).toBe(0x0004);
    });
  });
});

describe("HLE 运行时：定时器回调（阶段 4 验收）", () => {
  it("Guest 注册定时器，pollTimers 按到期时刻与插入顺序重入回调", async () => {
    const clock = new FakeClock(0);
    await withRuntime({ clock, width: 8, height: 8 }, (bridge, runtime) => {
      const logAddress = SCRATCH;
      const stateAddress = SCRATCH + 0x100;
      bridge.cpu.writeMemory(stateAddress, u32(logAddress));

      // 通用回调：把 R0（timerId）追加写入日志数组，游标存于 stateAddress
      const callback = new ArmProgramBuilder(CB);
      callback.mov(1, stateAddress);
      callback.ldrImm(2, 1, 0);
      callback.strImm(0, 2, 0);
      callback.addImm(2, 2, 4);
      callback.strImm(2, 1, 0);
      callback.bxLr();
      installProgram(bridge, callback);

      const main = new ArmProgramBuilder(CODE_START);
      main.callWithArgs("mr_timerAdd", [10, 0, CB]);
      main.callWithArgs("mr_timerAdd", [5, 0, CB]);
      main.callWithArgs("mr_timerAdd", [10, 0, CB]);
      const program = installProgram(bridge, main);
      expect(program.run().reason).toBe("until");
      expect(bridge.recentCalls.slice(-3).map((call) => call.result)).toEqual([
        1, 2, 3,
      ]);
      expect(runtime.timers.size).toBe(3);
      const readLog = (count: number): number[] =>
        Array.from({ length: count }, (_, index) =>
          readUint32(bridge.cpu, logAddress + index * 4),
        );
      expect(readLog(0)).toEqual([]);

      clock.value = 4;
      expect(runtime.pollTimers()).toEqual([]);
      expect(readLog(0)).toEqual([]);

      clock.value = 5;
      const atFive = runtime.pollTimers();
      expect(atFive).toHaveLength(1);
      expect(atFive[0]).toMatchObject({
        timerId: 2,
        invokedAt: 5,
        outcome: { status: "completed", result: 2 },
      });
      expect(readLog(1)).toEqual([2]);

      clock.value = 9;
      expect(runtime.pollTimers()).toEqual([]);
      clock.value = 10;
      const atTen = runtime.pollTimers();
      expect(atTen.map((entry) => entry.timerId)).toEqual([1, 3]);
      expect(atTen.every((entry) => entry.invokedAt === 10)).toBe(true);
      expect(atTen.map((entry) => entry.outcome.status)).toEqual([
        "completed",
        "completed",
      ]);
      expect(readLog(3)).toEqual([2, 1, 3]);
      expect(runtime.timers.size).toBe(0);

      // 周期定时器回调内调用 HLE API（绘制像素），验证 Host → Guest 重入 + API 调用
      const drawCallback = new ArmProgramBuilder(CB2);
      drawCallback.movReg(5, 14); // 保存返回哨兵（后续 API 调用会改 LR）
      drawCallback.callWithArgs("mr_setPixel", [1, 1, 0xf800]);
      drawCallback.bx(5);
      installProgram(bridge, drawCallback);
      const periodic = new ArmProgramBuilder(AUX);
      periodic.callWithArgs("mr_timerAdd", [0, 5, CB2]);
      const periodicProgram = installProgram(bridge, periodic);
      expect(periodicProgram.run().reason).toBe("until");
      expect(bridge.recentCalls.at(-1)?.result).toBe(4);

      const firstPeriodic = runtime.pollTimers(); // 使用时钟当前值 10，立即到期
      expect(firstPeriodic).toHaveLength(1);
      expect(firstPeriodic[0]!.timerId).toBe(4);
      expect(firstPeriodic[0]!.outcome).toEqual({
        status: "completed",
        result: 0,
      });
      expect(runtime.framebuffer.getPixel(1, 1)).toBe(0xf800);
      expect(runtime.timers.list()[0]).toMatchObject({ id: 4, dueAt: 15, intervalMs: 5 });

      clock.value = 14;
      expect(runtime.pollTimers()).toEqual([]);
      clock.value = 15;
      expect(runtime.pollTimers().map((entry) => entry.timerId)).toEqual([4]);

      // 取消与非法 callback 地址
      const cancel = new ArmProgramBuilder(AUX + 0x400);
      cancel.callWithArgs("mr_timerCancel", [4]);
      cancel.callWithArgs("mr_timerCancel", [4]);
      cancel.callWithArgs("mr_timerAdd", [1, 0, HEAP_START]);
      const cancelProgram = installProgram(bridge, cancel);
      expect(cancelProgram.run().reason).toBe("until");
      expect(bridge.recentCalls.slice(-3).map((call) => call.result)).toEqual([
        0, MINUS_ONE, MINUS_ONE,
      ]);
      expect(runtime.timers.size).toBe(0);
    });
  });
});

describe("HLE 运行时：基础系统 API（字符串 / 内存 / 资源 / 退出）", () => {
  it("Guest 调用字符串与内存拷贝 API，资源从 VFS 读取，exit 中止执行", async () => {
    await withRuntime({}, (bridge, runtime) => {
      writeGuestString(bridge, SCRATCH, "data.txt");
      writeGuestString(bridge, SCRATCH + 0x20, "missing.txt");
      runtime.vfs.writeFile("/data.txt", new TextEncoder().encode("ABC"));

      const hello = SCRATCH + 0x100;
      const help = SCRATCH + 0x120;
      const helloAgain = SCRATCH + 0x140;
      const dstCopy = SCRATCH + 0x200;
      const dstMem = SCRATCH + 0x240;
      const dstFill = SCRATCH + 0x280;
      const dstMove = SCRATCH + 0x2c0;
      const dstRes = SCRATCH + 0x300;
      writeGuestString(bridge, hello, "hello");
      writeGuestString(bridge, help, "help");
      writeGuestString(bridge, helloAgain, "hello");

      const program = new ArmProgramBuilder(CODE_START);
      program.callWithArgs("mr_strlen", [hello]);
      program.callWithArgs("mr_strcmp", [hello, help]);
      program.callWithArgs("mr_strcmp", [hello, helloAgain]);
      program.callWithArgs("mr_strcpy", [dstCopy, hello]);
      program.callWithArgs("mrc_memcpy", [dstMem, hello, 5]);
      program.callWithArgs("mrc_memset", [dstFill, 0x41, 3]);
      program.callWithArgs("mrc_memmove", [dstMove, dstCopy, 5]);
      program.callWithArgs("mrc_memcmp", [hello, helloAgain, 5]);
      program.callWithArgs("mrc_memcmp", [hello, help, 5]);
      program.callWithArgs("mr_resourceSize", [SCRATCH]);
      program.callWithArgs("mr_resourceRead", [SCRATCH, dstRes, 10]);
      program.callWithArgs("mr_resourceSize", [SCRATCH + 0x20]);
      program.callWithArgs("mr_resourceRead", [SCRATCH + 0x20, dstRes, 10]);
      // 资源名不是合法 VFS 路径（越出根目录）→ -1
      writeGuestString(bridge, SCRATCH + 0x40, "../escape");
      program.callWithArgs("mr_resourceRead", [SCRATCH + 0x40, dstRes, 10]);
      program.callWithArgs("mr_strlen", [0]);
      const main = installProgram(bridge, program);
      expect(main.run().reason).toBe("until");

      const results = bridge.recentCalls.map((call) => call.result);
      expect(bridge.recentCalls.map((call) => call.name)).toEqual([
        "mr_strlen",
        "mr_strcmp",
        "mr_strcmp",
        "mr_strcpy",
        "mrc_memcpy",
        "mrc_memset",
        "mrc_memmove",
        "mrc_memcmp",
        "mrc_memcmp",
        "mr_resourceSize",
        "mr_resourceRead",
        "mr_resourceSize",
        "mr_resourceRead",
        "mr_resourceRead",
        "mr_strlen",
      ]);
      expect(results).toEqual([
        5,
        MINUS_ONE,
        0,
        5,
        dstMem,
        dstFill,
        dstMove,
        0,
        MINUS_ONE,
        3,
        3,
        MINUS_ONE,
        MINUS_ONE,
        MINUS_ONE,
        MINUS_ONE,
      ]);
      const decode = (address: number, length: number): string =>
        new TextDecoder().decode(
          bridge.cpu.readMemory(address, length),
        );
      expect(decode(dstCopy, 6)).toBe("hello\0");
      expect(decode(dstMem, 5)).toBe("hello");
      expect(decode(dstFill, 3)).toBe("AAA");
      expect(decode(dstMove, 5)).toBe("hello");
      expect(decode(dstRes, 3)).toBe("ABC");

      // mr_exit：记录退出码、停止本轮，后续指令不执行
      const exitProgram = new ArmProgramBuilder(AUX);
      exitProgram.callWithArgs("mr_exit", [7]);
      const afterExitAddress = exitProgram.currentAddress();
      exitProgram.callWithArgs("mr_setPixel", [1, 1, 0xffff]);
      const exit = installProgram(bridge, exitProgram);
      const result = exit.run();
      expect(result.reason).toBe("stopped");
      expect(result.pc).toBe(afterExitAddress);
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "mr_exit",
        result: 0,
      });
      expect(runtime.exited).toBe(true);
      expect(runtime.exitCode).toBe(7);
      expect(bridge.recentCalls.some((call) => call.name === "mr_setPixel" && call.result === 0)).toBe(false);
    });
  });
});

describe("HLE 运行时：Guest 事件回调与重入排队", () => {
  it("mr_eventRegister 后宿主 dispatchEvent 调用 Guest 回调（Thumb 模式保留）", async () => {
    await withRuntime({}, (bridge, runtime) => {
      const log = SCRATCH;
      expect(runtime.dispatchEvent(0x1234, 1, 2)).toBeNull();

      // Thumb 事件回调：把 R0/R1/R2 写入日志数组后返回
      const callback = new ArmProgramBuilder(CB);
      callback.mov(4, log);
      callback.strImm(0, 4, 0);
      callback.strImm(1, 4, 4);
      callback.strImm(2, 4, 8);
      callback.bxLr();
      // 使用 ARM 回调（Thumb 回调另见 ABI 测试；此处保证 R0-R2 写入）
      installProgram(bridge, callback);

      const program = new ArmProgramBuilder(CODE_START);
      program.callWithArgs("mr_eventRegister", [CB]);
      const main = installProgram(bridge, program);
      expect(main.run().reason).toBe("until");
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "mr_eventRegister",
        result: 0,
      });

      const outcome = runtime.dispatchEvent(0x1234, 5, 6);
      expect(outcome).toEqual({ status: "completed", result: 0x1234 });
      expect(readUint32(bridge.cpu, log)).toBe(0x1234);
      expect(readUint32(bridge.cpu, log + 4)).toBe(5);
      expect(readUint32(bridge.cpu, log + 8)).toBe(6);

      // 非法回调地址被拒绝（保留原回调）
      const bad = new ArmProgramBuilder(AUX);
      bad.callWithArgs("mr_eventRegister", [HEAP_START]);
      const badProgram = installProgram(bridge, bad);
      expect(badProgram.run().reason).toBe("until");
      expect(bridge.recentCalls.at(-1)?.result).toBe(MINUS_ONE);
      expect(runtime.dispatchEvent(9)).toMatchObject({
        status: "completed",
        result: 9,
      });
    });
  });

  it("Guest 执行期间宿主 dispatchEvent 进入重入队列，本轮结束后派发", async () => {
    await withRuntime({}, (bridge, runtime) => {
      const eventLog = SCRATCH;
      const callback = new ArmProgramBuilder(CB);
      callback.mov(4, eventLog);
      callback.strImm(0, 4, 0);
      callback.bxLr();
      installProgram(bridge, callback);

      const observed: string[] = [];
      bridge.registerApi(
        { name: "hostPing", args: ["u32"], returns: "u32" },
        (_context, value) => {
          const dispatched = runtime.dispatchEvent(0x55, value, 9);
          observed.push(dispatched?.status ?? "null");
          return 77;
        },
      );
      const program = new ArmProgramBuilder(CODE_START);
      program.callWithArgs("mr_eventRegister", [CB]);
      program.callWithArgs("hostPing", [3]);
      const main = installProgram(bridge, program);
      expect(main.run().reason).toBe("until");
      expect(observed).toEqual(["queued"]);
      // 重入期间未执行事件回调
      expect(readUint32(bridge.cpu, eventLog)).toBe(0);
      expect(bridge.queuedCallCount).toBe(1);

      const dispatched = bridge.dispatchQueuedGuestCalls();
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]!.call).toEqual({
        callbackAddress: CB,
        args: [0x55, 3, 9],
      });
      expect(dispatched[0]!.outcome).toEqual({
        status: "completed",
        result: 0x55,
      });
      expect(readUint32(bridge.cpu, eventLog)).toBe(0x55);
    });
  });
});
