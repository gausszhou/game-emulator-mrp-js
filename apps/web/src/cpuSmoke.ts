/**
 * MRP 模拟器 —— 浏览器宿主 CPU 后端正向自检。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 同一份自检代码在 Node 单元测试与浏览器页面中都会执行，用于验证 ARM /
 * Thumb 指令执行、until 停止与指令预算恢复（阶段 1 验收）。
 */

import {
  MEMORY_PERMISSION,
  UnicornCpu,
  toThumbAddress,
  type ArmMode,
  type ExecutionStopReason,
} from "@gausszhou/mrp";

export interface CpuSmokeCase {
  readonly name: string;
  readonly mode: ArmMode;
  readonly expected: number;
  readonly actual: number;
  readonly stopReason: ExecutionStopReason;
  readonly pass: boolean;
}

export interface CpuSmokeReport {
  readonly version: string;
  readonly cases: readonly CpuSmokeCase[];
  readonly pass: boolean;
}

const CODE_BASE = 0x0001_0000;
const CODE_SIZE = 0x1000;
const UNTIL = CODE_BASE + 0x20;
const THUMB_BASE = CODE_BASE + 0x100;
const THUMB_UNTIL = CODE_BASE + 0x120;
const EXPECTED = 0x38;

/** 小端 32 位字数组 → 字节数组。 */
function armBytes(words: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  words.forEach((word, index) => view.setUint32(index * 4, word >>> 0, true));
  return bytes;
}

// ARM：mov r0, #0x37; add r0, r0, #1; bx lr
const ARM_PROGRAM = armBytes([0xe3a0_0037, 0xe280_0001, 0xe12f_ff1e]);
// 预算验收：两个基本块（由跳过分隔），首块 3 条指令、次块 2 条指令
//   [mov r0,#0; add r0,r0,#0x37; b +0] ; (跳过 1 条) ; [add r0,r0,#1; bx lr]
const BUDGET_PROGRAM = armBytes([
  0xe3a0_0000, // mov r0, #0
  0xe280_0037, // add r0, r0, #0x37
  0xea00_0000, // b 到 +0x10
  0xe1a0_0000, // 被跳过的 nop
  0xe280_0001, // add r0, r0, #1
  0xe12f_ff1e, // bx lr
]);
// Thumb：movs r0, #0x37; adds r0, #1; bx lr
const THUMB_PROGRAM = new Uint8Array([
  0x37, 0x20, 0x01, 0x30, 0x70, 0x47,
]);

function armCase(cpu: UnicornCpu): CpuSmokeCase {
  cpu.mapMemory(CODE_BASE, CODE_SIZE, MEMORY_PERMISSION.ALL);
  cpu.writeMemory(CODE_BASE, ARM_PROGRAM);
  cpu.writeRegister("lr", UNTIL);
  const result = cpu.emuStart(CODE_BASE, { until: UNTIL });
  const actual = cpu.readRegister("r0");
  return {
    name: "ARM：执行到 until",
    mode: "arm",
    expected: EXPECTED,
    actual,
    stopReason: result.reason,
    pass: result.reason === "until" && actual === EXPECTED,
  };
}

function thumbCase(cpu: UnicornCpu): CpuSmokeCase {
  cpu.mapMemory(CODE_BASE, CODE_SIZE, MEMORY_PERMISSION.ALL);
  cpu.writeMemory(THUMB_BASE, THUMB_PROGRAM);
  cpu.writeRegister("lr", THUMB_UNTIL);
  const result = cpu.emuStart(toThumbAddress(THUMB_BASE), {
    until: THUMB_UNTIL,
  });
  const actual = cpu.readRegister("r0");
  return {
    name: "Thumb：执行到 until",
    mode: "thumb",
    expected: EXPECTED,
    actual,
    stopReason: result.reason,
    pass: result.reason === "until" && actual === EXPECTED,
  };
}

function budgetCase(cpu: UnicornCpu): CpuSmokeCase {
  cpu.mapMemory(CODE_BASE, CODE_SIZE, MEMORY_PERMISSION.ALL);
  cpu.writeMemory(CODE_BASE, BUDGET_PROGRAM);
  cpu.writeRegister("lr", UNTIL);
  const first = cpu.emuStart(CODE_BASE, {
    until: UNTIL,
    instructionBudget: 3,
  });
  const midValue = cpu.readRegister("r0");
  const resumed = cpu.emuStart(cpu.resumeAddress(), { until: UNTIL });
  const actual = cpu.readRegister("r0");
  return {
    name: "ARM：指令预算中断并恢复",
    mode: "arm",
    expected: EXPECTED,
    actual,
    stopReason: resumed.reason,
    pass:
      first.reason === "budget" &&
      midValue === 0x37 &&
      first.pc === CODE_BASE + 0x10 &&
      resumed.reason === "until" &&
      actual === EXPECTED,
  };
}

async function runCase(
  kind: (cpu: UnicornCpu) => CpuSmokeCase,
): Promise<CpuSmokeCase> {
  const cpu = await UnicornCpu.create();
  try {
    return kind(cpu);
  } finally {
    cpu.close();
  }
}

/** 在浏览器（或 Node）中运行同一组 ARM / Thumb 自检用例。 */
export async function runCpuSmoke(): Promise<CpuSmokeReport> {
  const version = await UnicornCpu.version();
  const cases = [
    await runCase(armCase),
    await runCase(thumbCase),
    await runCase(budgetCase),
  ];
  return {
    version: version.text,
    cases,
    pass: cases.every((item) => item.pass),
  };
}
