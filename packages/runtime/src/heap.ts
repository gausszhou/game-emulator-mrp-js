/**
 * MRP 模拟器 —— 堆分配器（`mrc_malloc` / `mrc_free` 语义层）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 在虚拟内存「堆区」（默认 `0x0060_0000 - 0x00DF_FFFF`，RW）内按 8 字节对齐
 * 分配 / 释放：
 *   - 每个块有 8 字节头 `[blockSize, magic]`（小端 u32）写入 Guest 内存，
 *     同时分配器在 JS 侧维护权威块表与已分配指针表；
 *   - 首次适配查找空闲块，块过大时拆分；释放时与前后空闲块合并；
 *   - 分配成功时清零 payload（结果可预测，便于测试）；
 *   - 泄漏检测：`allocatedBlocks()` / `leaks()` / `allocatedBytes`；
 *   - 所有指针都校验落在堆区内且指向已分配块，拒绝重复释放与越界。
 */

import {
  HEAP_SIZE,
  HEAP_START,
  writeUint32,
  type UnicornCpu,
} from "@gausszhou/mrp-core";

/** 块头字节数（blockSize + magic）。 */
export const HEAP_HEADER_SIZE = 8;
/** 分配对齐粒度（字节）。 */
export const HEAP_ALIGNMENT = 8;
/** 空闲块最小 payload，保证拆分后剩余块至少为 16 字节（头 + 最小载荷）。 */
export const HEAP_MIN_PAYLOAD = 8;

const ALLOCATED_MAGIC = 0x4d525041; // "MRPA"
const FREED_MAGIC = 0x4d525046; // "MRPF"

export type HeapErrorCode =
  | "INVALID_SIZE"
  | "OUT_OF_MEMORY"
  | "INVALID_POINTER"
  | "DOUBLE_FREE";

export class HeapError extends Error {
  readonly code: HeapErrorCode;

  constructor(message: string, code: HeapErrorCode) {
    super(message);
    this.name = "HeapError";
    this.code = code;
  }
}

export interface HeapOptions {
  /** 堆区起址，默认 `HEAP_START`；须为 8 字节对齐。 */
  readonly start?: number;
  /** 堆区大小，默认 `HEAP_SIZE`；须为 8 的倍数且至少 24 字节。 */
  readonly size?: number;
}

export interface HeapBlockInfo {
  /** 块头起址。 */
  readonly blockAddress: number;
  /** payload 起址（`malloc` 返回的指针）。 */
  readonly payloadAddress: number;
  /** payload 字节数（8 字节对齐）。 */
  readonly payloadSize: number;
  /** 含块头的整块字节数。 */
  readonly blockSize: number;
  readonly allocated: boolean;
}

interface HeapBlock {
  readonly start: number;
  size: number;
  allocated: boolean;
}

function alignUp(value: number, alignment: number): number {
  const remainder = value % alignment;
  return remainder === 0 ? value : value + (alignment - remainder);
}

function infoOf(block: HeapBlock): HeapBlockInfo {
  return {
    blockAddress: block.start,
    payloadAddress: block.start + HEAP_HEADER_SIZE,
    payloadSize: block.size - HEAP_HEADER_SIZE,
    blockSize: block.size,
    allocated: block.allocated,
  };
}

export class HeapAllocator {
  readonly cpu: UnicornCpu;
  readonly start: number;
  readonly size: number;
  readonly end: number;

  readonly #blocks: HeapBlock[] = [];
  readonly #allocated = new Map<number, HeapBlock>();

  constructor(cpu: UnicornCpu, options: HeapOptions = {}) {
    const start = options.start ?? HEAP_START;
    const size = options.size ?? HEAP_SIZE;
    if (!Number.isInteger(start) || start < 0 || start % HEAP_ALIGNMENT !== 0) {
      throw new RangeError(`堆区起址必须是 ${HEAP_ALIGNMENT} 字节对齐的非负整数`);
    }
    if (
      !Number.isInteger(size) ||
      size % HEAP_ALIGNMENT !== 0 ||
      size < HEAP_HEADER_SIZE + HEAP_MIN_PAYLOAD
    ) {
      throw new RangeError(
        `堆区大小必须是 ${HEAP_ALIGNMENT} 的倍数且至少 ${HEAP_HEADER_SIZE + HEAP_MIN_PAYLOAD} 字节`,
      );
    }
    if (start + size > 0x1_0000_0000) {
      throw new RangeError("堆区超出 32 位地址空间");
    }
    this.cpu = cpu;
    this.start = start;
    this.size = size;
    this.end = start + size;
    this.reset();
  }

  /** 当前已分配 payload 总字节数。 */
  get allocatedBytes(): number {
    let total = 0;
    for (const block of this.#allocated.values()) {
      total += block.size - HEAP_HEADER_SIZE;
    }
    return total;
  }

  /** 空闲块可用 payload 字节数（不含块头）。 */
  get freeBytes(): number {
    let total = 0;
    for (const block of this.#blocks) {
      if (!block.allocated) total += block.size - HEAP_HEADER_SIZE;
    }
    return total;
  }

  /** 当前块数量（含已分配与空闲）。 */
  get blockCount(): number {
    return this.#blocks.length;
  }

  /** 已分配块数量。 */
  get allocatedBlockCount(): number {
    return this.#allocated.size;
  }

  /**
   * 分配 `byteLength` 字节并返回 payload 地址；`byteLength === 0` 返回 0。
   *
   * 空间不足抛出 `HeapError("OUT_OF_MEMORY")`；非法长度抛出
   * `HeapError("INVALID_SIZE")`。
   */
  malloc(byteLength: number): number {
    if (!Number.isInteger(byteLength) || byteLength < 0) {
      throw new HeapError(
        `malloc 长度非法：${String(byteLength)}`,
        "INVALID_SIZE",
      );
    }
    if (byteLength === 0) return 0;
    const payloadSize = alignUp(byteLength, HEAP_ALIGNMENT);
    const required = payloadSize + HEAP_HEADER_SIZE;
    const block = this.#blocks.find(
      (candidate) => !candidate.allocated && candidate.size >= required,
    );
    if (block === undefined) {
      throw new HeapError(
        `堆空间不足：请求 ${payloadSize} 字节，可用 ${this.freeBytes} 字节`,
        "OUT_OF_MEMORY",
      );
    }

    const remainder = block.size - required;
    if (remainder >= HEAP_HEADER_SIZE + HEAP_MIN_PAYLOAD) {
      const rest: HeapBlock = {
        start: block.start + required,
        size: remainder,
        allocated: false,
      };
      block.size = required;
      const index = this.#blocks.indexOf(block);
      this.#blocks.splice(index + 1, 0, rest);
      this.#writeHeader(rest);
    }
    block.allocated = true;
    this.#allocated.set(block.start + HEAP_HEADER_SIZE, block);
    this.#writeHeader(block);
    // 清零 payload，避免残留旧数据；小分配与大分配都覆盖完整对齐后范围
    this.cpu.writeMemory(block.start + HEAP_HEADER_SIZE, new Uint8Array(payloadSize));
    return block.start + HEAP_HEADER_SIZE;
  }

  /**
   * 释放指针；`pointer === 0` 为 no-op（C `free(NULL)` 语义）。
   *
   * 非法指针抛出 `HeapError("INVALID_POINTER")`，重复释放抛出
   * `HeapError("DOUBLE_FREE")`。
   */
  free(pointer: number): void {
    if (pointer === 0) return;
    if (!Number.isInteger(pointer)) {
      throw new HeapError(
        `free 指针非法：${String(pointer)}`,
        "INVALID_POINTER",
      );
    }
    const block = this.#allocated.get(pointer);
    if (block === undefined) {
      const maybeFree = this.#blocks.find(
        (candidate) =>
          candidate.start + HEAP_HEADER_SIZE === pointer &&
          candidate.start >= this.start &&
          candidate.start < this.end,
      );
      throw new HeapError(
        maybeFree !== undefined
          ? `重复释放指针 0x${(pointer >>> 0).toString(16).padStart(8, "0")}`
          : `非法释放指针 0x${(pointer >>> 0).toString(16).padStart(8, "0")}`,
        maybeFree !== undefined ? "DOUBLE_FREE" : "INVALID_POINTER",
      );
    }
    this.#allocated.delete(pointer);
    block.allocated = false;
    this.#writeHeader(block);

    // 与后继空闲块合并
    let index = this.#blocks.indexOf(block);
    const next = this.#blocks[index + 1];
    if (next !== undefined && !next.allocated) {
      block.size += next.size;
      this.#blocks.splice(index + 1, 1);
      this.#writeHeader(block);
    }
    // 与前驱空闲块合并
    index = this.#blocks.indexOf(block);
    const previous = this.#blocks[index - 1];
    if (previous !== undefined && !previous.allocated) {
      previous.size += block.size;
      this.#blocks.splice(index, 1);
      this.#writeHeader(previous);
    }
  }

  /** 查询某个 payload 指针所属块；未找到返回 `undefined`。 */
  blockInfo(pointer: number): HeapBlockInfo | undefined {
    const block = this.#blocks.find(
      (candidate) => candidate.start + HEAP_HEADER_SIZE === pointer,
    );
    return block === undefined ? undefined : infoOf(block);
  }

  /** 所有块信息（按地址升序）。 */
  allBlocks(): HeapBlockInfo[] {
    return this.#blocks.map(infoOf);
  }

  /** 当前未释放的分配（泄漏检测）。 */
  allocatedBlocks(): HeapBlockInfo[] {
    return this.#blocks.filter((block) => block.allocated).map(infoOf);
  }

  /** `allocatedBlocks()` 的别名，语义更直观。 */
  leaks(): HeapBlockInfo[] {
    return this.allocatedBlocks();
  }

  /** 释放全部分配并恢复为单个空闲块；返回被丢弃的分配块数（用于泄漏报告）。 */
  reset(): number {
    const leaked = this.#allocated.size;
    this.#allocated.clear();
    this.#blocks.length = 0;
    const whole: HeapBlock = { start: this.start, size: this.size, allocated: false };
    this.#blocks.push(whole);
    this.#writeHeader(whole);
    return leaked;
  }

  #writeHeader(block: HeapBlock): void {
    writeUint32(this.cpu, block.start, block.size);
    writeUint32(
      this.cpu,
      block.start + 4,
      block.allocated ? ALLOCATED_MAGIC : FREED_MAGIC,
    );
  }
}
