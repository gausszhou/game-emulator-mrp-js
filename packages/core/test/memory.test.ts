/**
 * MRP 模拟器 —— 虚拟内存布局测试（阶段 2.1）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  CODE_END,
  CODE_START,
  FALLBACK_ARM_LOOP,
  FALLBACK_THUMB_LOOP,
  FRAMEBUFFER_END,
  FRAMEBUFFER_START,
  HEAP_END,
  HEAP_START,
  MRP_MEMORY_REGIONS,
  SENTINEL_ADDRESS,
  SENTINEL_STOP_ADDRESS,
  STACK_END,
  STACK_START,
  STACK_TOP,
  TRAMPOLINE_END,
  TRAMPOLINE_START,
  TRAMPOLINE_STUB_BASE,
  TRAMPOLINE_STUB_LIMIT,
  UnicornCpu,
  UnicornError,
  isExecutableAddress,
  isThumbAddress,
  isZeroPageAddress,
  isValidCodeAddress,
  mapMrpMemory,
  normalizeCodeAddress,
  readUint32,
  stubAddress,
  stubIndexAt,
  writeUint32,
} from "../src/index.ts";

async function withMemory<T>(fn: (cpu: UnicornCpu) => T): Promise<T> {
  const cpu = await UnicornCpu.create();
  try {
    mapMrpMemory(cpu);
    return fn(cpu);
  } finally {
    cpu.close();
  }
}

describe("MRP 虚拟内存布局", () => {
  it("按 DESIGN_ARCH 分区映射，零页保持未映射", async () => {
    await withMemory((cpu) => {
      const regions = cpu
        .memoryRegions()
        .slice()
        .sort((a, b) => a.begin - b.begin);
      expect(regions).toEqual([
        { begin: TRAMPOLINE_START, end: TRAMPOLINE_END, perms: 5 },
        { begin: CODE_START, end: CODE_END, perms: 7 },
        { begin: FRAMEBUFFER_START, end: FRAMEBUFFER_END, perms: 3 },
        { begin: HEAP_START, end: HEAP_END, perms: 3 },
        { begin: STACK_START, end: STACK_END, perms: 3 },
      ]);
      expect(MRP_MEMORY_REGIONS.map((region) => region.name)).toEqual([
        "trampoline",
        "code",
        "framebuffer",
        "heap",
        "stack",
      ]);

      // 零页不映射：读写都抛出可识别的 UnicornError
      expect(() => cpu.readMemory(0, 4)).toThrow(UnicornError);
      expect(() => cpu.readMemory(0xffff, 1)).toThrow(UnicornError);
      expect(() => cpu.writeMemory(0, new Uint8Array([1]))).toThrow(
        UnicornError,
      );
      expect(isZeroPageAddress(0)).toBe(true);
      expect(isZeroPageAddress(0xffff)).toBe(true);
      expect(isZeroPageAddress(0x1_0000)).toBe(false);

      // 各分区的权限符合规划
      cpu.writeMemory(FRAMEBUFFER_START, new Uint8Array([1, 2, 3, 4]));
      expect(Array.from(cpu.readMemory(FRAMEBUFFER_START, 4))).toEqual([
        1, 2, 3, 4,
      ]);
      expect(() => cpu.emuStart(FRAMEBUFFER_START)).toThrow(
        UnicornError,
      );
      cpu.writeMemory(HEAP_START, new Uint8Array([5]));
      cpu.writeMemory(STACK_TOP - 4, new Uint8Array([6]));
    });
  });

  it("跳板区填充分发槽位兜底指令与 Thumb 哨兵", async () => {
    await withMemory((cpu) => {
      // 所有 ARM 槽位都是 `b .`
      expect(readUint32(cpu, stubAddress(0))).toBe(FALLBACK_ARM_LOOP);
      expect(readUint32(cpu, stubAddress(1))).toBe(FALLBACK_ARM_LOOP);
      expect(readUint32(cpu, stubAddress(TRAMPOLINE_STUB_LIMIT - 1))).toBe(
        FALLBACK_ARM_LOOP,
      );

      // 末尾 4 字节是两条 Thumb `b .`，哨兵停止地址为 0x0001FFFE
      expect(SENTINEL_ADDRESS).toBe(0x0001_ffff);
      expect(SENTINEL_STOP_ADDRESS).toBe(0x0001_fffe);
      expect(isThumbAddress(SENTINEL_ADDRESS)).toBe(true);
      expect(normalizeCodeAddress(SENTINEL_ADDRESS)).toBe(SENTINEL_STOP_ADDRESS);
      expect(Array.from(cpu.readMemory(SENTINEL_STOP_ADDRESS, 2))).toEqual([
        FALLBACK_THUMB_LOOP & 0xff,
        (FALLBACK_THUMB_LOOP >> 8) & 0xff,
      ]);
      expect(Array.from(cpu.readMemory(SENTINEL_STOP_ADDRESS - 2, 4))).toEqual([
        FALLBACK_THUMB_LOOP & 0xff,
        (FALLBACK_THUMB_LOOP >> 8) & 0xff,
        FALLBACK_THUMB_LOOP & 0xff,
        (FALLBACK_THUMB_LOOP >> 8) & 0xff,
      ]);
    });
  });

  it("函数指针表地址换算与可执行区间判定", () => {
    expect(TRAMPOLINE_STUB_BASE).toBe(0x0001_0000);
    expect(stubAddress(0)).toBe(0x0001_0000);
    expect(stubAddress(1)).toBe(0x0001_0004);
    expect(TRAMPOLINE_STUB_LIMIT).toBe(16383);
    const last = stubAddress(TRAMPOLINE_STUB_LIMIT - 1);
    expect(last).toBe(0x0001_fff8);
    expect(stubIndexAt(0x0001_0000)).toBe(0);
    expect(stubIndexAt(0x0001_0004)).toBe(1);
    expect(stubIndexAt(last)).toBe(TRAMPOLINE_STUB_LIMIT - 1);
    expect(stubIndexAt(0x0001_0002)).toBeUndefined();
    expect(stubIndexAt(0x0001_fffc)).toBeUndefined();
    expect(stubIndexAt(SENTINEL_STOP_ADDRESS)).toBeUndefined();
    expect(stubIndexAt(0x0000_fffc)).toBeUndefined();

    expect(isValidCodeAddress(CODE_START)).toBe(true);
    expect(isValidCodeAddress(CODE_END - 1)).toBe(true);
    expect(isValidCodeAddress(CODE_END + 1)).toBe(false);
    expect(isValidCodeAddress(TRAMPOLINE_START)).toBe(false);
    expect(isValidCodeAddress(0)).toBe(false);

    expect(isExecutableAddress(CODE_START)).toBe(true);
    expect(isExecutableAddress(TRAMPOLINE_START)).toBe(true);
    expect(isExecutableAddress(SENTINEL_STOP_ADDRESS)).toBe(true);
    expect(isExecutableAddress(FRAMEBUFFER_START)).toBe(false);
    expect(isExecutableAddress(HEAP_START)).toBe(false);
    expect(isExecutableAddress(STACK_START)).toBe(false);
    expect(isExecutableAddress(0)).toBe(false);
  });

  it("小端 32 位读写助手保持字节序正确", async () => {
    await withMemory((cpu) => {
      writeUint32(cpu, HEAP_START + 0x10, 0x1234_5678);
      expect(Array.from(cpu.readMemory(HEAP_START + 0x10, 4))).toEqual([
        0x78, 0x56, 0x34, 0x12,
      ]);
      expect(readUint32(cpu, HEAP_START + 0x10)).toBe(0x1234_5678);
      writeUint32(cpu, HEAP_START + 0x10, -1);
      expect(readUint32(cpu, HEAP_START + 0x10)).toBe(0xffff_ffff);
      expect(() => readUint32(cpu, 0)).toThrow(UnicornError);
    });
  });

  it("重新映射后各分区被显式清零，不残留旧会话数据", async () => {
    const cpu = await UnicornCpu.create();
    try {
      mapMrpMemory(cpu);
      cpu.writeMemory(HEAP_START, new Uint8Array([1, 2, 3, 4]));
      cpu.writeMemory(FRAMEBUFFER_START, new Uint8Array([9, 9, 9, 9]));
      cpu.writeMemory(STACK_START, new Uint8Array([7, 7, 7, 7]));
      for (const region of MRP_MEMORY_REGIONS) {
        cpu.unmapMemory(region.start, region.size);
      }
      mapMrpMemory(cpu);
      expect(Array.from(cpu.readMemory(HEAP_START, 4))).toEqual([0, 0, 0, 0]);
      expect(Array.from(cpu.readMemory(FRAMEBUFFER_START, 4))).toEqual([0, 0, 0, 0]);
      expect(Array.from(cpu.readMemory(STACK_START, 4))).toEqual([0, 0, 0, 0]);
      // 跳板区重新写入兜底指令与哨兵
      expect(readUint32(cpu, stubAddress(0))).toBe(FALLBACK_ARM_LOOP);
      expect(Array.from(cpu.readMemory(SENTINEL_STOP_ADDRESS, 2))).toEqual([
        FALLBACK_THUMB_LOOP & 0xff,
        (FALLBACK_THUMB_LOOP >> 8) & 0xff,
      ]);
    } finally {
      cpu.close();
    }
  });
});
