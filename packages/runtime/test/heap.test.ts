/**
 * MRP 模拟器 —— 堆分配器测试（阶段 4）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { AbiBridge, HEAP_START, readUint32 } from "@gausszhou/mrp-core";
import {
  HEAP_ALIGNMENT,
  HEAP_HEADER_SIZE,
  HeapAllocator,
  HeapError,
} from "../src/index.ts";

async function withHeap<T>(
  size: number | undefined,
  fn: (heap: HeapAllocator, bridge: AbiBridge) => T,
): Promise<T> {
  const bridge = await AbiBridge.create();
  try {
    const heap =
      size === undefined ? new HeapAllocator(bridge.cpu) : new HeapAllocator(bridge.cpu, { size });
    return fn(heap, bridge);
  } finally {
    bridge.close();
  }
}

describe("堆分配器基本分配 / 释放", () => {
  it("在堆区内按 8 字节对齐返回指针，块头写入 Guest 内存", async () => {
    await withHeap(undefined, (heap, bridge) => {
      expect(heap.start).toBe(HEAP_START);
      expect(heap.size).toBe(0x0080_0000);
      expect(heap.end).toBe(HEAP_START + heap.size);
      expect(heap.allocatedBytes).toBe(0);
      expect(heap.allocatedBlockCount).toBe(0);
      expect(heap.freeBytes).toBe(heap.size - HEAP_HEADER_SIZE);
      expect(heap.allBlocks()).toHaveLength(1);

      const p1 = heap.malloc(1);
      expect(p1).toBe(HEAP_START + HEAP_HEADER_SIZE);
      expect((p1 - HEAP_HEADER_SIZE) % HEAP_ALIGNMENT).toBe(0);
      expect(heap.blockInfo(p1)).toMatchObject({
        blockAddress: HEAP_START,
        payloadAddress: p1,
        payloadSize: HEAP_ALIGNMENT,
        allocated: true,
      });
      expect(readUint32(bridge.cpu, HEAP_START)).toBe(
        HEAP_HEADER_SIZE + HEAP_ALIGNMENT,
      );
      expect(readUint32(bridge.cpu, HEAP_START + 4)).toBe(0x4d52_5041);

      const p2 = heap.malloc(9);
      expect(p2).toBe(p1 + HEAP_ALIGNMENT + HEAP_HEADER_SIZE);
      expect(heap.blockInfo(p2)?.payloadSize).toBe(16); // 向上对齐到 8
      expect(heap.allocatedBytes).toBe(8 + 16);
      expect(heap.allocatedBlockCount).toBe(2);
      expect(heap.malloc(0)).toBe(0);

      // 不变式：payload + 空闲 payload + 块头 = 堆总大小
      expect(
        heap.allocatedBytes + heap.freeBytes + heap.blockCount * HEAP_HEADER_SIZE,
      ).toBe(heap.size);
    });
  });

  it("分配清零 payload，释放后合并相邻空闲块", async () => {
    await withHeap(undefined, (heap, bridge) => {
      const p1 = heap.malloc(64);
      const p2 = heap.malloc(64);
      const p3 = heap.malloc(64);
      bridge.cpu.writeMemory(p1, new Uint8Array(4).fill(0xaa));
      bridge.cpu.writeMemory(p2, new Uint8Array(4).fill(0xbb));

      heap.free(p2);
      expect(heap.allBlocks().map((block) => block.allocated)).toEqual([
        true,
        false,
        true,
        false,
      ]);
      expect(heap.allocatedBlocks().map((block) => block.payloadAddress)).toEqual([
        p1,
        p3,
      ]);

      // 释放前后块都空闲时三方合并
      heap.free(p1);
      heap.free(p3);
      expect(heap.allBlocks()).toHaveLength(1);
      expect(heap.allBlocks()[0]).toMatchObject({
        blockAddress: HEAP_START,
        blockSize: heap.size,
        allocated: false,
      });
      expect(heap.allocatedBytes).toBe(0);
      expect(heap.allocatedBlockCount).toBe(0);

      // 再次分配时旧数据被清零
      const again = heap.malloc(64);
      expect(again).toBe(p1);
      expect(Array.from(bridge.cpu.readMemory(again, 8))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    });
  });

  it("不存在重叠分配；首次适配复用空洞；释放后 leak 可检测", async () => {
    await withHeap(0x1000, (heap) => {
      const a = heap.malloc(0x100);
      const b = heap.malloc(0x100);
      const c = heap.malloc(0x100);
      const ranges = heap
        .allBlocks()
        .filter((block) => block.allocated)
        .map((block) => [block.payloadAddress, block.payloadAddress + block.payloadSize]);
      expect(ranges).toEqual([
        [a, a + 0x100],
        [b, b + 0x100],
        [c, c + 0x100],
      ]);

      heap.free(b);
      const d = heap.malloc(0x80);
      expect(d).toBe(b); // 复用空洞
      expect(heap.blockInfo(d)?.payloadSize).toBe(0x80);
      expect(heap.allocatedBlocks()).toHaveLength(3);

      const leaks = heap.leaks();
      expect(leaks.map((block) => block.payloadAddress)).toEqual([a, d, c]);
      expect(leaks.every((block) => block.allocated)).toBe(true);
      expect(heap.reset()).toBe(3);
      expect(heap.leaks()).toEqual([]);
      expect(heap.allocatedBytes).toBe(0);
      expect(heap.allBlocks()).toHaveLength(1);
    });
  });
});

describe("堆错误处理", () => {
  it("空间不足、非法大小、非法指针与重复释放", async () => {
    await withHeap(0x200, (heap) => {
      const p = heap.malloc(0x100);
      expect(() => heap.malloc(0x200)).toThrow(HeapError);
      try {
        heap.malloc(0x200);
      } catch (error) {
        expect((error as HeapError).code).toBe("OUT_OF_MEMORY");
      }
      expect(() => heap.malloc(-1)).toThrow(
        expect.objectContaining({ code: "INVALID_SIZE" }),
      );
      expect(() => heap.malloc(1.5)).toThrow(
        expect.objectContaining({ code: "INVALID_SIZE" }),
      );

      expect(() => heap.free(HEAP_START)).toThrow(
        expect.objectContaining({ code: "INVALID_POINTER" }),
      );
      expect(() => heap.free(0x1234_5678)).toThrow(
        expect.objectContaining({ code: "INVALID_POINTER" }),
      );
      expect(() => heap.free(p + 4)).toThrow(HeapError);

      heap.free(p);
      expect(() => heap.free(p)).toThrow(
        expect.objectContaining({ code: "DOUBLE_FREE" }),
      );
      expect(() => heap.free(0)).not.toThrow();
      expect(() => heap.free(1.5)).toThrow(HeapError);
    });
  });

  it("构造参数校验", async () => {
    const bridge = await AbiBridge.create();
    try {
      expect(
        () => new HeapAllocator(bridge.cpu, { start: HEAP_START + 1 }),
      ).toThrow(RangeError);
      expect(
        () => new HeapAllocator(bridge.cpu, { size: 15 }),
      ).toThrow(RangeError);
      const minimal = new HeapAllocator(bridge.cpu, { size: 16 });
      expect(minimal.malloc(8)).toBe(HEAP_START + HEAP_HEADER_SIZE);
      expect(
        () => new HeapAllocator(bridge.cpu, { start: 0xffff_fff8, size: 16 }),
      ).toThrow(RangeError);
    } finally {
      bridge.close();
    }
  });
});
