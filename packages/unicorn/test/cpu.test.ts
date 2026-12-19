/**
 * MRP 模拟器 —— Unicorn CPU 后端单元测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  CPSR_THUMB_BIT,
  MEMORY_PERMISSION,
  UNICORN_ERR,
  UnicornCpu,
  UnicornError,
  getUnicornVersion,
  isThumbAddress,
  loadUnicornModule,
  normalizeCodeAddress,
  parseUnicornVersion,
  toThumbAddress,
} from "../src/index.ts";

const openCpus: UnicornCpu[] = [];

async function newCpu(
  options?: Parameters<typeof UnicornCpu.create>[0],
): Promise<UnicornCpu> {
  const cpu = await UnicornCpu.create(options);
  openCpus.push(cpu);
  return cpu;
}

afterEach(() => {
  while (openCpus.length > 0) {
    const cpu = openCpus.pop()!;
    if (!cpu.closed) cpu.close();
  }
});

const CODE_BASE = 0x0001_0000;

/** `mov r0, #imm`（ARM）。 */
function armMovImm(imm: number): number[] {
  return [0xe3a0_0000 | imm];
}

/** 将 32 位小端字数组转为字节数组。 */
function armBytes(words: number[]): Uint8Array {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  words.forEach((word, index) => view.setUint32(index * 4, word >>> 0, true));
  return bytes;
}

const ARM_ADD_1 = 0xe280_0001; // add r0, r0, #1
const ARM_BX_LR = 0xe12f_ff1e; // bx lr
const ARM_BX_R1 = 0xe12f_ff11; // bx r1
const ARM_B_SELF = 0xeaff_fffe; // b .

describe("Unicorn Wasm 模块", () => {
  it("加载固定版本 2.1.4 并暴露所需常量", async () => {
    const version = await getUnicornVersion();
    expect(version.text).toBe("2.1.4");
    expect(version).toMatchObject({ major: 2, minor: 1, patch: 4 });
    expect(parseUnicornVersion(version.raw)?.text).toBe("2.1.4");
    expect(await UnicornCpu.version()).toMatchObject({ text: "2.1.4" });

    const module = await loadUnicornModule();
    expect(module.PROT_ALL).toBe(MEMORY_PERMISSION.ALL);
    expect(module.PROT_NONE).toBe(MEMORY_PERMISSION.NONE);
    expect(module.PROT_READ).toBe(MEMORY_PERMISSION.READ);
    expect(module.PROT_WRITE).toBe(MEMORY_PERMISSION.WRITE);
    expect(module.PROT_EXEC).toBe(MEMORY_PERMISSION.EXEC);
    expect(typeof module.HOOK_CODE).toBe("number");
  });
});

describe("内存映射与读写", () => {
  it("映射、写入、读取与区间查询", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x2000, MEMORY_PERMISSION.READ | MEMORY_PERMISSION.WRITE);
    expect(cpu.memoryRegions()).toEqual([
      { begin: CODE_BASE, end: CODE_BASE + 0x1fff, perms: 3 },
    ]);

    cpu.writeMemory(CODE_BASE + 0x10, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    expect(Array.from(cpu.readMemory(CODE_BASE + 0x10, 4))).toEqual([
      0xde, 0xad, 0xbe, 0xef,
    ]);
    expect(cpu.readMemory(CODE_BASE, 0)).toHaveLength(0);

    cpu.protectMemory(CODE_BASE, 0x1000, MEMORY_PERMISSION.READ | MEMORY_PERMISSION.EXEC);
    expect(cpu.memoryRegions()).toEqual([
      { begin: CODE_BASE, end: CODE_BASE + 0x0fff, perms: 5 },
      { begin: CODE_BASE + 0x1000, end: CODE_BASE + 0x1fff, perms: 3 },
    ]);

    cpu.unmapMemory(CODE_BASE + 0x1000, 0x1000);
    expect(cpu.memoryRegions()).toEqual([
      { begin: CODE_BASE, end: CODE_BASE + 0x0fff, perms: 5 },
    ]);
  });

  it("拒绝未页对齐或越界的映射参数", async () => {
    const cpu = await newCpu();
    expect(() => cpu.mapMemory(CODE_BASE + 1, 0x1000)).toThrow(RangeError);
    expect(() => cpu.mapMemory(CODE_BASE, 0x100)).toThrow(RangeError);
    expect(() => cpu.mapMemory(CODE_BASE, 0)).toThrow(RangeError);
    expect(() => cpu.mapMemory(0xffff_f000, 0x2000)).toThrow(RangeError);
    expect(() => cpu.mapMemory(CODE_BASE, 0x1000, 8)).toThrow(RangeError);
    expect(() => cpu.unmapMemory(CODE_BASE, 0x1001)).toThrow(RangeError);
    expect(() => cpu.protectMemory(CODE_BASE, 0x1000, -1)).toThrow(RangeError);
    expect(() => cpu.writeMemory(-1, new Uint8Array(1))).toThrow(RangeError);
  });

  it("零页不映射：读写零页抛出 UnicornError", async () => {
    const cpu = await newCpu();
    expect(() => cpu.readMemory(0, 4)).toThrow(UnicornError);
    try {
      cpu.readMemory(0, 4);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(UnicornError);
      expect((error as UnicornError).code).toBe(UNICORN_ERR.READ_UNMAPPED);
      expect((error as UnicornError).codeName).toBe("UC_ERR_READ_UNMAPPED");
    }
    try {
      cpu.writeMemory(0, new Uint8Array([1]));
      expect.unreachable();
    } catch (error) {
      expect((error as UnicornError).code).toBe(UNICORN_ERR.WRITE_UNMAPPED);
    }
  });
});

describe("寄存器与 ARM / Thumb 模式", () => {
  it("读写通用寄存器与 CPSR.T", async () => {
    const cpu = await newCpu();
    for (const register of ["r0", "r1", "r7", "r12", "sp", "lr"] as const) {
      cpu.writeRegister(register, 0x1234_5678);
      expect(cpu.readRegister(register)).toBe(0x1234_5678);
    }
    cpu.writeRegister("r0", -1);
    expect(cpu.readRegister("r0")).toBe(0xffff_ffff);
    expect(() => cpu.writeRegister("r0", 1.5)).toThrow(TypeError);
    expect(() =>
      cpu.readRegister("not-a-register" as never),
    ).toThrow(RangeError);

    cpu.writeRegister("cpsr", 0x13);
    expect(cpu.mode).toBe("arm");
    cpu.setMode("thumb");
    expect(cpu.mode).toBe("thumb");
    expect(cpu.readRegister("cpsr") & CPSR_THUMB_BIT).toBe(CPSR_THUMB_BIT);
    cpu.writeRegister("cpsr", (cpu.readRegister("cpsr") | 0x80) >>> 0);
    cpu.setMode("arm");
    expect(cpu.mode).toBe("arm");
    expect(cpu.readRegister("cpsr") & 0x80).toBe(0x80);

    cpu.writeRegister("pc", 0x10100);
    expect(cpu.resumeAddress()).toBe(0x10100);
    cpu.setMode("thumb");
    expect(cpu.resumeAddress()).toBe(0x10101);
  });

  it("interworking 地址辅助函数", () => {
    expect(isThumbAddress(0x10101)).toBe(true);
    expect(isThumbAddress(0x10100)).toBe(false);
    expect(normalizeCodeAddress(0x10101)).toBe(0x10100);
    expect(toThumbAddress(0x10100)).toBe(0x10101);
    expect(toThumbAddress(0x10101)).toBe(0x10101);
    expect(normalizeCodeAddress(0xffff_ffff)).toBe(0xffff_fffe);
  });
});

describe("ARM 执行", () => {
  it("执行 ARM 代码并在 until 处停止", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x1000);
    cpu.writeMemory(
      CODE_BASE,
      armBytes([...armMovImm(0x37), ARM_ADD_1, ARM_BX_LR]),
    );
    cpu.writeRegister("lr", CODE_BASE + 0x20);

    const result = cpu.emuStart(CODE_BASE, { until: CODE_BASE + 0x20 });
    expect(result).toEqual({
      reason: "until",
      pc: CODE_BASE + 0x20,
      mode: "arm",
      thumb: false,
    });
    expect(cpu.readRegister("r0")).toBe(0x38);
  });

  it("指令预算可中断并用 resumeAddress 恢复（ARM）", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x1000);
    // 三个基本块（每块 2 条指令，由分支分隔）：
    //   [mov r0,#0; b +0] ; [add r0,r0,#1; b +0] ; [add r0,r0,#1; bx lr]
    cpu.writeMemory(
      CODE_BASE,
      armBytes([
        ...armMovImm(0),
        0xea00_0000, // b CODE_BASE+0x08? -> 下一块入口 0x0c（见下方布局）
        ARM_ADD_1,
        ARM_ADD_1,
        0xea00_0000,
        ARM_ADD_1,
        ARM_ADD_1,
        ARM_BX_LR,
      ]),
    );
    cpu.writeRegister("lr", CODE_BASE + 0x40);
    const until = CODE_BASE + 0x40;

    // 预算按基本块粒度保守扣减：1 条指令 < 首块 2 条指令 → 块开始处即中断
    const tooSmall = cpu.emuStart(CODE_BASE, {
      until,
      instructionBudget: 1,
    });
    expect(tooSmall).toMatchObject({
      reason: "budget",
      pc: CODE_BASE,
      mode: "arm",
    });
    expect(cpu.readRegister("r0")).toBe(0);

    // 预算 4 = 前两个基本块各 2 条指令；剩余 0，下一块开始处中断
    const first = cpu.emuStart(CODE_BASE, { until, instructionBudget: 4 });
    expect(first.reason).toBe("budget");
    expect(first.pc).toBe(CODE_BASE + 0x18);
    expect(first.mode).toBe("arm");
    expect(cpu.readRegister("r0")).toBe(1);

    const second = cpu.emuStart(cpu.resumeAddress(), {
      until,
      instructionBudget: 4,
    });
    expect(second.reason).toBe("until");
    expect(second.pc).toBe(until);
    expect(cpu.readRegister("r0")).toBe(2);
  });

  it("非法的 instructionBudget 与 until 参数被拒绝", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x1000);
    cpu.writeMemory(CODE_BASE, armBytes([ARM_BX_LR]));
    expect(() =>
      cpu.emuStart(CODE_BASE, { instructionBudget: -1 }),
    ).toThrow(RangeError);
    expect(() =>
      cpu.emuStart(CODE_BASE, { instructionBudget: 1.5 }),
    ).toThrow(RangeError);
    expect(() =>
      cpu.emuStart(CODE_BASE, { instructionBudget: 0x8000_0000 }),
    ).toThrow(RangeError);
    expect(() => cpu.emuStart(-1)).toThrow(RangeError);
  });
});

describe("Thumb 执行与 ARM / Thumb 互调", () => {
  it("按入口地址最低位进入 Thumb 模式并预算恢复", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x1000);
    // 三个基本块（每块 2 条 Thumb 指令，由短分支分隔）：
    //   [movs r0,#0; b +2] ; [adds r0,#1; b +2] ; [adds r0,#1; bx lr]
    const thumb = new Uint8Array(
      [
        0x2000, // movs r0, #0
        0xe001, // b 到 +8（PC=2+4，offset=2 → imm11=1）
        0x3001, // 被跳过
        0x3001, // 被跳过
        0x3001, // adds r0, #1   （偏移 8）
        0xe001, // b 到 +16（PC=10+4，offset=2 → imm11=1）
        0x3001, // 被跳过
        0x3001, // 被跳过
        0x3001, // adds r0, #1   （偏移 16）
        0x4770, // bx lr
      ].flatMap((halfword) => [halfword & 0xff, (halfword >>> 8) & 0xff]),
    );
    const thumbBase = CODE_BASE + 0x100;
    cpu.writeMemory(thumbBase, thumb);
    cpu.writeRegister("lr", CODE_BASE + 0x120);
    const until = CODE_BASE + 0x120;

    const first = cpu.emuStart(toThumbAddress(thumbBase), {
      until,
      instructionBudget: 2,
    });
    expect(first).toMatchObject({
      reason: "budget",
      pc: thumbBase + 8,
      mode: "thumb",
      thumb: true,
    });
    expect(cpu.readRegister("r0")).toBe(0);
    expect(cpu.resumeAddress()).toBe(thumbBase + 9);

    const second = cpu.emuStart(cpu.resumeAddress(), {
      until,
      instructionBudget: 2,
    });
    expect(second).toMatchObject({ reason: "budget", pc: thumbBase + 16 });
    expect(cpu.readRegister("r0")).toBe(1);
    expect(cpu.resumeAddress()).toBe(thumbBase + 17);

    const third = cpu.emuStart(cpu.resumeAddress(), {
      until,
      instructionBudget: 2,
    });
    expect(third.reason).toBe("until");
    expect(third.pc).toBe(until);
    // bx lr 跳转到偶数地址，切回 ARM 模式
    expect(third.mode).toBe("arm");
    expect(cpu.readRegister("r0")).toBe(2);
  });

  it("ARM 经 BX 进入 Thumb，再经 BX 返回 ARM", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x1000);
    const armBase = CODE_BASE;
    const thumbBase = CODE_BASE + 0x100;
    cpu.writeMemory(armBase, armBytes([ARM_BX_R1]));
    cpu.writeMemory(
      thumbBase,
      new Uint8Array([
        0x37, 0x20, // movs r0, #0x37
        0x70, 0x47, // bx lr
      ]),
    );
    cpu.writeRegister("r1", toThumbAddress(thumbBase));
    cpu.writeRegister("lr", CODE_BASE + 0x20);

    const result = cpu.emuStart(armBase, { until: CODE_BASE + 0x20 });
    expect(result.reason).toBe("until");
    expect(result.pc).toBe(CODE_BASE + 0x20);
    expect(result.mode).toBe("arm");
    expect(cpu.readRegister("r0")).toBe(0x37);
  });
});

describe("代码钩子", () => {
  it("hookBlock 在基本块入口触发，可停止并移除", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x1000);
    // mov r0,#0 ; b +4（跳过两条 add）; add r0,#0x55 ; add r0,#0x55 ; add r0,#1 ; bx lr
    cpu.writeMemory(
      CODE_BASE,
      armBytes([
        ...armMovImm(0),
        0xea00_0001, // b 0x10010
        0xe280_0055, // add r0, r0, #0x55（被跳过）
        0xe280_0055,
        ARM_ADD_1,
        ARM_BX_LR,
      ]),
    );
    cpu.writeRegister("lr", CODE_BASE + 0x40);

    const blocks: Array<[number, number]> = [];
    const hook = cpu.hookBlock((address, size) => {
      blocks.push([address, size]);
    });
    expect(hook.active).toBe(true);
    const result = cpu.emuStart(CODE_BASE, { until: CODE_BASE + 0x40 });
    expect(result.reason).toBe("until");
    expect(cpu.readRegister("r0")).toBe(1);
    expect(blocks.some(([address]) => address === CODE_BASE)).toBe(true);
    expect(blocks.some(([address]) => address === CODE_BASE + 0x10)).toBe(true);
    expect(blocks.every(([, size]) => size > 0)).toBe(true);
    hook.remove();
    expect(hook.active).toBe(false);
    blocks.length = 0;

    // 移除后不再触发；再次执行前重新运行不应产生新的块回调
    cpu.emuStart(CODE_BASE, { until: CODE_BASE + 0x40 });
    expect(blocks).toEqual([]);
  });

  it("按区间在指令执行前触发，并可幂等移除", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x1000);
    cpu.writeMemory(
      CODE_BASE,
      armBytes([...armMovImm(0), ARM_ADD_1, ARM_ADD_1, ARM_BX_LR]),
    );
    cpu.writeRegister("lr", CODE_BASE + 0x40);
    const until = CODE_BASE + 0x40;

    const seen: Array<[number, number]> = [];
    const all = cpu.hookCode((address, size) => {
      expect(typeof address).toBe("number");
      seen.push([address, size]);
    });
    expect(all.active).toBe(true);
    cpu.emuStart(CODE_BASE, { until });
    expect(seen).toEqual([
      [CODE_BASE, 4],
      [CODE_BASE + 4, 4],
      [CODE_BASE + 8, 4],
      [CODE_BASE + 0x0c, 4],
    ]);
    all.remove();
    all.remove();
    expect(all.active).toBe(false);

    seen.length = 0;
    cpu.emuStart(CODE_BASE, { until });
    expect(seen).toEqual([]);

    const ranged = cpu.hookCode(
      (address) => {
        seen.push([address, 0]);
      },
      { begin: CODE_BASE + 4, end: CODE_BASE + 8 },
    );
    cpu.emuStart(CODE_BASE, { until });
    expect(seen.map(([address]) => address)).toEqual([
      CODE_BASE + 4,
      CODE_BASE + 8,
    ]);
    ranged.remove();
    expect(() =>
      cpu.hookCode(() => undefined, { begin: CODE_BASE }),
    ).toThrow(TypeError);
    expect(() =>
      cpu.hookCode(() => undefined, { begin: 8, end: 4 }),
    ).toThrow(RangeError);
  });

  it("回调中 emuStop 可停止本轮并从未执行指令恢复", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x1000);
    cpu.writeMemory(
      CODE_BASE,
      armBytes([...armMovImm(0), ARM_ADD_1, ARM_ADD_1, ARM_BX_LR]),
    );
    cpu.writeRegister("lr", CODE_BASE + 0x40);
    const until = CODE_BASE + 0x40;

    let calls = 0;
    const hook = cpu.hookCode(() => {
      calls += 1;
      if (calls === 2) cpu.emuStop();
    });
    const stopped = cpu.emuStart(CODE_BASE, { until });
    expect(stopped.reason).toBe("stopped");
    expect(stopped.pc).toBe(CODE_BASE + 4);
    expect(cpu.readRegister("r0")).toBe(0);

    calls = 10; // 后续不再触发停止
    const resumed = cpu.emuStart(cpu.resumeAddress(), { until });
    expect(resumed.reason).toBe("until");
    expect(resumed.pc).toBe(until);
    expect(cpu.readRegister("r0")).toBe(2);
    hook.remove();
  });

  it("回调异常不会穿越 Wasm 边界，emuStart 原样抛出并保留可恢复现场", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x1000);
    cpu.writeMemory(
      CODE_BASE,
      armBytes([...armMovImm(0), ARM_ADD_1, ARM_BX_LR]),
    );
    cpu.writeRegister("lr", CODE_BASE + 0x40);
    const until = CODE_BASE + 0x40;

    const boom = new Error("hook 失败");
    let calls = 0;
    const hook = cpu.hookCode(() => {
      calls += 1;
      if (calls === 2) throw boom;
    });
    expect(() => cpu.emuStart(CODE_BASE, { until })).toThrow(boom);
    expect(cpu.pc).toBe(CODE_BASE + 4);
    expect(cpu.readRegister("r0")).toBe(0);

    calls = 1; // 不再抛出
    hook.remove();
    const resumed = cpu.emuStart(cpu.resumeAddress(), { until });
    expect(resumed.reason).toBe("until");
    expect(cpu.readRegister("r0")).toBe(1);
  });
});

describe("执行异常与实例生命周期", () => {
  it("非法指令、取指保护、未映射取指与死循环预算中断", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x1000, MEMORY_PERMISSION.READ | MEMORY_PERMISSION.WRITE);
    cpu.writeMemory(CODE_BASE, armBytes([ARM_BX_LR]));
    try {
      cpu.emuStart(CODE_BASE);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(UnicornError);
      expect((error as UnicornError).code).toBe(UNICORN_ERR.FETCH_PROT);
    }

    cpu.protectMemory(CODE_BASE, 0x1000, MEMORY_PERMISSION.ALL);
    cpu.writeMemory(CODE_BASE, new Uint8Array([0xff, 0xff, 0xff, 0xff]));
    try {
      cpu.emuStart(CODE_BASE);
      expect.unreachable();
    } catch (error) {
      expect((error as UnicornError).code).toBe(UNICORN_ERR.INSN_INVALID);
    }

    try {
      cpu.emuStart(0x20_0000);
      expect.unreachable();
    } catch (error) {
      expect((error as UnicornError).code).toBe(UNICORN_ERR.FETCH_UNMAPPED);
    }

    // 自修改代码后需显式清空翻译块缓存
    cpu.writeMemory(CODE_BASE, armBytes([ARM_B_SELF]));
    cpu.flushTranslationCache();
    // 死循环 b . 在预算耗尽后返回，可继续或停止
    const loop = cpu.emuStart(CODE_BASE, { instructionBudget: 1000 });
    expect(loop.reason).toBe("budget");
    expect(loop.pc).toBe(CODE_BASE);
    cpu.emuStop();
  });

  it("自修改代码在 flushTranslationCache 后生效", async () => {
    const cpu = await newCpu();
    cpu.mapMemory(CODE_BASE, 0x1000);
    const until = CODE_BASE + 0x40;
    cpu.writeRegister("lr", until);
    cpu.writeMemory(CODE_BASE, armBytes([...armMovImm(0), ARM_BX_LR]));
    expect(cpu.emuStart(CODE_BASE, { until }).reason).toBe("until");
    expect(cpu.readRegister("r0")).toBe(0);

    cpu.writeMemory(CODE_BASE, armBytes([...armMovImm(7), ARM_BX_LR]));
    cpu.flushTranslationCache();
    expect(cpu.emuStart(CODE_BASE, { until }).reason).toBe("until");
    expect(cpu.readRegister("r0")).toBe(7);
    // 刷新后内存内容与权限保持不变
    expect(cpu.memoryRegions()).toEqual([
      { begin: CODE_BASE, end: CODE_BASE + 0xfff, perms: MEMORY_PERMISSION.ALL },
    ]);

    cpu.protectMemory(CODE_BASE, 0x1000, MEMORY_PERMISSION.ALL);
    cpu.writeMemory(CODE_BASE + 0x10, new Uint8Array([1, 2, 3]));
    cpu.writeMemory(CODE_BASE, armBytes([...armMovImm(1), ARM_BX_LR]));
    cpu.flushTranslationCache();
    expect(Array.from(cpu.readMemory(CODE_BASE + 0x10, 3))).toEqual([1, 2, 3]);
  });

  it("close 幂等且关闭后拒绝所有操作", async () => {
    const cpu = await UnicornCpu.create();
    expect(cpu.closed).toBe(false);
    cpu.close();
    cpu.close();
    expect(cpu.closed).toBe(true);
    expect(() => cpu.readRegister("r0")).toThrow(/已关闭/);
    expect(() => cpu.mapMemory(CODE_BASE, 0x1000)).toThrow(/已关闭/);
    expect(() => cpu.emuStart(CODE_BASE)).toThrow(/已关闭/);
    expect(() => cpu.hookCode(() => undefined)).toThrow(/已关闭/);
    expect(() => cpu.emuStop()).toThrow(/已关闭/);
  });
});
