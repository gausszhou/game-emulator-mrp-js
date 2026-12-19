/**
 * MRP 模拟器 —— 门面层双向桥接闭环测试（阶段 2 验收）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 通过 `@gausszhou/mrp` 门面导入 AbiBridge，验证：
 * 合成 ARM 主程序调用伪造系统函数 → 返回 Guest → 宿主重入调用 Guest 回调
 *（回调内再次调用系统函数）→ 返回宿主，参数 / 返回值闭环一致。
 */

import { describe, expect, it } from "vitest";
import { AbiBridge, CODE_START } from "../src/index.ts";

const C = CODE_START;

function armBytes(words: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  words.forEach((word, index) => view.setUint32(index * 4, word >>> 0, true));
  return bytes;
}

function movImm(rd: number, imm: number): number {
  return (0xe3a0_0000 | (rd << 12) | (imm & 0xff)) >>> 0;
}

function addReg(rd: number, rn: number, rm: number): number {
  return (0xe080_0000 | (rn << 16) | (rd << 12) | rm) >>> 0;
}

function movReg(rd: number, rm: number): number {
  return (0xe1a0_0000 | (rd << 12) | rm) >>> 0;
}

function bx(rm: number): number {
  return (0xe12f_ff10 | rm) >>> 0;
}

function bl(from: number, target: number): number {
  const offset = target - (from + 8);
  const imm24 = (offset >> 2) & 0xffffff;
  return (0xeb00_0000 | imm24) >>> 0;
}

describe("合成 ARM 程序双向桥接闭环（阶段 2 验收）", () => {
  it("Guest 调系统函数返回，宿主再重入调用调用 Guest 回调", async () => {
    const bridge = await AbiBridge.create();
    try {
      const recorded: number[] = [];
      const mul = bridge.registerApi(
        { name: "mul", args: ["u32", "u32"], returns: "u32" },
        (_context, a, b) => (a * b) >>> 0,
      );
      const record = bridge.registerApi(
        { name: "record", args: ["u32"], returns: "void" },
        (_context, value) => {
          recorded.push(value);
        },
      );

      // 主程序：r0 = 6; r1 = 7; BL mul（→ r0 = 42）; BL record; 返回地址处停止
      const main = [
        movImm(0, 6),
        movImm(1, 7),
        bl(C + 8, mul.address),
        bl(C + 12, record.address),
      ];
      bridge.cpu.writeMemory(C, armBytes(main));
      const run = bridge.runGuest(C, { until: C + 16 });
      expect(run).toEqual({
        reason: "until",
        pc: C + 16,
        mode: "arm",
        thumb: false,
      });
      expect(bridge.cpu.readRegister("r0")).toBe(42);
      expect(recorded).toEqual([42]);
      expect(bridge.recentCalls.map((call) => call.name)).toEqual([
        "mul",
        "record",
      ]);

      // 回调：保存 LR → r0 = r0 + r1（123）→ BL record → 返回哨兵
      const cb = C + 0x200;
      bridge.cpu.writeMemory(
        cb,
        armBytes([
          movReg(5, 14),
          addReg(0, 0, 1),
          bl(cb + 8, record.address),
          bx(5),
        ]),
      );
      const callback = bridge.invokeGuest(cb, [100, 23]);
      expect(callback).toEqual({ status: "completed", result: 123 });
      expect(recorded).toEqual([42, 123]);
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "record",
        args: [123],
      });
      expect(bridge.busy).toBe(false);
    } finally {
      bridge.close();
    }
  });
});
