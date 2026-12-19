/**
 * MRP 模拟器 —— 代码区页分配器。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 用于在代码与 `.ext` 区（`0x0010_0000 - 0x004F_FFFF`，RWX）内按 4KB 页
 * 分配主程序与扩展模块空间，并支持生命周期结束后的回收。
 */

import { PAGE_SIZE } from "@gausszhou/mrp-unicorn";
import { CODE_SIZE, CODE_START } from "./memory.ts";

export interface CodeAllocation {
  readonly start: number;
  readonly size: number;
  readonly label: string;
}

export class CodeRegionAllocator {
  readonly regionStart: number;
  readonly regionSize: number;
  readonly #allocations: CodeAllocation[] = [];

  constructor(regionStart = CODE_START, regionSize = CODE_SIZE) {
    if (
      !Number.isInteger(regionStart) ||
      !Number.isInteger(regionSize) ||
      regionStart < 0 ||
      regionSize <= 0 ||
      regionStart % PAGE_SIZE !== 0 ||
      regionSize % PAGE_SIZE !== 0
    ) {
      throw new RangeError("代码分配器的区域起址与大小必须为非负页对齐整数");
    }
    this.regionStart = regionStart;
    this.regionSize = regionSize;
  }

  /** 当前已分配区间（按起始地址排序）。 */
  get allocations(): readonly CodeAllocation[] {
    return [...this.#allocations].sort((a, b) => a.start - b.start);
  }

  get usedBytes(): number {
    return this.#allocations.reduce((sum, allocation) => sum + allocation.size, 0);
  }

  get freeBytes(): number {
    return this.regionSize - this.usedBytes;
  }

  /** 按页对齐首次适配分配；空间不足抛出 `RangeError`。 */
  allocate(byteLength: number, label = ""): CodeAllocation {
    if (!Number.isInteger(byteLength) || byteLength <= 0) {
      throw new RangeError(`代码分配长度必须是正整数：${String(byteLength)}`);
    }
    const size = Math.ceil(byteLength / PAGE_SIZE) * PAGE_SIZE;
    if (size > this.regionSize) {
      throw new RangeError(
        `代码区分配失败：请求 ${size} 字节超过区域大小 ${this.regionSize}`,
      );
    }
    const regionEnd = this.regionStart + this.regionSize;
    let candidate = this.regionStart;
    for (const existing of this.allocations) {
      if (candidate + size <= existing.start) break;
      candidate = Math.max(candidate, existing.start + existing.size);
    }
    if (candidate + size > regionEnd) {
      throw new RangeError(
        `代码区空间不足：请求 ${size} 字节，剩余 ${this.freeBytes} 字节`,
      );
    }
    const allocation: CodeAllocation = { start: candidate, size, label };
    this.#allocations.push(allocation);
    return allocation;
  }

  /** 按起始地址释放分配；未找到返回 `false`。 */
  free(start: number): boolean {
    const index = this.#allocations.findIndex(
      (allocation) => allocation.start === start,
    );
    if (index === -1) return false;
    this.#allocations.splice(index, 1);
    return true;
  }

  /** 查找包含指定地址的已分配区间。 */
  allocationAt(address: number): CodeAllocation | undefined {
    return this.#allocations.find(
      (allocation) =>
        address >= allocation.start && address < allocation.start + allocation.size,
    );
  }
}
