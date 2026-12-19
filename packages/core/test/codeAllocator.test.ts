/**
 * MRP 模拟器 —— 代码区页分配器测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  CODE_SIZE,
  CODE_START,
  CodeRegionAllocator,
  PAGE_SIZE,
} from "../src/index.ts";

describe("代码区页分配器", () => {
  it("按 4KB 页对齐首次适配分配并统计用量", () => {
    const allocator = new CodeRegionAllocator();
    expect(allocator.regionStart).toBe(CODE_START);
    expect(allocator.regionSize).toBe(CODE_SIZE);
    expect(allocator.allocations).toEqual([]);
    expect(allocator.freeBytes).toBe(CODE_SIZE);

    const first = allocator.allocate(1, "a");
    expect(first).toEqual({ start: CODE_START, size: PAGE_SIZE, label: "a" });
    const second = allocator.allocate(5000, "b");
    expect(second.start).toBe(CODE_START + PAGE_SIZE);
    expect(second.size).toBe(2 * PAGE_SIZE);
    expect(allocator.usedBytes).toBe(3 * PAGE_SIZE);
    expect(allocator.freeBytes).toBe(CODE_SIZE - 3 * PAGE_SIZE);
    expect(allocator.allocationAt(CODE_START)).toEqual(first);
    expect(allocator.allocationAt(CODE_START + 0x1000)).toEqual(second);
    expect(allocator.allocationAt(CODE_START + 0x2000)).toEqual(second);
    expect(allocator.allocationAt(CODE_START + 0x3000)).toBeUndefined();
  });

  it("释放后复用空洞并保持列表按地址排序", () => {
    const allocator = new CodeRegionAllocator(0x2000_0000, 4 * PAGE_SIZE);
    const a = allocator.allocate(PAGE_SIZE, "a");
    const b = allocator.allocate(PAGE_SIZE, "b");
    const c = allocator.allocate(PAGE_SIZE, "c");
    expect(allocator.allocations.map((item) => item.label)).toEqual(["a", "b", "c"]);

    expect(allocator.free(b.start)).toBe(true);
    expect(allocator.free(b.start)).toBe(false);
    expect(allocator.freeBytes).toBe(2 * PAGE_SIZE);

    const d = allocator.allocate(PAGE_SIZE, "d");
    expect(d.start).toBe(b.start);
    expect(allocator.allocations.map((item) => item.label)).toEqual(["a", "d", "c"]);

    // 空洞不足时顺延到末尾；剩余空间不够则抛错
    expect(() => allocator.allocate(2 * PAGE_SIZE, "too-big")).toThrow(RangeError);
    expect(allocator.free(a.start)).toBe(true);
    expect(allocator.allocations.map((item) => item.label)).toEqual(["d", "c"]);
    expect(() => allocator.allocate(2 * PAGE_SIZE, "still-too-big")).toThrow(RangeError);
    const e = allocator.allocate(PAGE_SIZE, "e");
    expect(e.start).toBe(a.start);
    const f = allocator.allocate(PAGE_SIZE, "f");
    expect(f.start).toBe(c.start + PAGE_SIZE);
    expect(allocator.freeBytes).toBe(0);
    expect(() => allocator.allocate(PAGE_SIZE)).toThrow(/空间不足/);
  });

  it("拒绝非法构造与分配参数", () => {
    expect(() => new CodeRegionAllocator(1, PAGE_SIZE)).toThrow(RangeError);
    expect(() => new CodeRegionAllocator(PAGE_SIZE, 1)).toThrow(RangeError);
    expect(() => new CodeRegionAllocator(PAGE_SIZE, 0)).toThrow(RangeError);
    const allocator = new CodeRegionAllocator();
    expect(() => allocator.allocate(0)).toThrow(RangeError);
    expect(() => allocator.allocate(-1)).toThrow(RangeError);
    expect(() => allocator.allocate(1.5)).toThrow(RangeError);
    expect(() => allocator.allocate(CODE_SIZE + PAGE_SIZE)).toThrow(/超过区域大小/);
  });
});
