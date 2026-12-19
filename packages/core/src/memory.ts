/**
 * MRP 模拟器 —— 虚拟内存布局（MMU 规划部分）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 地址空间按 DESIGN_ARCH.md 第 3 节固定划分：
 *   0x0000_0000 - 0x0000_FFFF  保留零页（不映射）
 *   0x0001_0000 - 0x000F_FFFF  跳板区（RX，函数指针表 + 哨兵）
 *   0x0010_0000 - 0x004F_FFFF  代码与 .ext 区（RWX）
 *   0x0050_0000 - 0x005F_FFFF  显存区（RW）
 *   0x0060_0000 - 0x00DF_FFFF  堆区（RW）
 *   0x00E0_0000 - 0x00FF_FFFF  栈区（RW，向下增长，初始 SP = 0x0100_0000）
 */

import {
  MEMORY_PERMISSION,
  UnicornCpu,
  type MemoryPermission,
} from "@gausszhou/mrp-unicorn";

export const ZERO_PAGE_START = 0x0000_0000;
export const ZERO_PAGE_END = 0x0000_ffff;

export const TRAMPOLINE_START = 0x0001_0000;
export const TRAMPOLINE_SIZE = 0x000f_0000;
export const TRAMPOLINE_END = TRAMPOLINE_START + TRAMPOLINE_SIZE - 1;

export const CODE_START = 0x0010_0000;
export const CODE_SIZE = 0x0040_0000;
export const CODE_END = CODE_START + CODE_SIZE - 1;

export const FRAMEBUFFER_START = 0x0050_0000;
export const FRAMEBUFFER_SIZE = 0x0010_0000;
export const FRAMEBUFFER_END = FRAMEBUFFER_START + FRAMEBUFFER_SIZE - 1;

export const HEAP_START = 0x0060_0000;
export const HEAP_SIZE = 0x0080_0000;
export const HEAP_END = HEAP_START + HEAP_SIZE - 1;

export const STACK_START = 0x00e0_0000;
export const STACK_SIZE = 0x0020_0000;
export const STACK_END = STACK_START + STACK_SIZE - 1;

/** 栈顶：ARM 满递减栈的初始 SP 指向映射区之外一字节。 */
export const STACK_TOP = 0x0100_0000;

/** 哨兵 interworking 地址（奇数，表示 Thumb 返回点）。 */
export const SENTINEL_ADDRESS = 0x0001_ffff;
/** 哨兵实际指令地址（偶数，Thumb 半字对齐）。 */
export const SENTINEL_STOP_ADDRESS = 0x0001_fffe;

/** 跳板区函数指针表：第 index 个槽位地址 = 0x0001_0000 + index * 4。 */
export const TRAMPOLINE_STUB_BASE = TRAMPOLINE_START;
export const TRAMPOLINE_STUB_SIZE = 4;
/**
 * 可用槽位数量：哨兵地址 0x1FFFE 之前最多放置 16383 个 4 字节 ARM 桩。
 * 最后一个槽位起址为 0x1FFF8，占用至 0x1FFFB。
 */
export const TRAMPOLINE_STUB_LIMIT = Math.floor(
  (SENTINEL_STOP_ADDRESS - TRAMPOLINE_STUB_BASE) / TRAMPOLINE_STUB_SIZE,
);
export const LAST_TRAMPOLINE_STUB_BYTE =
  TRAMPOLINE_STUB_BASE + TRAMPOLINE_STUB_LIMIT * TRAMPOLINE_STUB_SIZE - 1;

/** 未注册 / 兜底槽位中的 ARM `b .`（死循环）。 */
export const FALLBACK_ARM_LOOP = 0xeaff_fffe;
/** 哨兵与末尾半字中的 Thumb `b .`（16 位）。 */
export const FALLBACK_THUMB_LOOP = 0xe7fe;

export interface MemoryRegionSpec {
  readonly name: "trampoline" | "code" | "framebuffer" | "heap" | "stack";
  readonly start: number;
  readonly end: number;
  readonly size: number;
  readonly permissions: MemoryPermission;
}

export const MRP_MEMORY_REGIONS: readonly MemoryRegionSpec[] = [
  {
    name: "trampoline",
    start: TRAMPOLINE_START,
    end: TRAMPOLINE_END,
    size: TRAMPOLINE_SIZE,
    permissions: MEMORY_PERMISSION.READ | MEMORY_PERMISSION.EXEC,
  },
  {
    name: "code",
    start: CODE_START,
    end: CODE_END,
    size: CODE_SIZE,
    permissions: MEMORY_PERMISSION.ALL,
  },
  {
    name: "framebuffer",
    start: FRAMEBUFFER_START,
    end: FRAMEBUFFER_END,
    size: FRAMEBUFFER_SIZE,
    permissions: MEMORY_PERMISSION.READ | MEMORY_PERMISSION.WRITE,
  },
  {
    name: "heap",
    start: HEAP_START,
    end: HEAP_END,
    size: HEAP_SIZE,
    permissions: MEMORY_PERMISSION.READ | MEMORY_PERMISSION.WRITE,
  },
  {
    name: "stack",
    start: STACK_START,
    end: STACK_END,
    size: STACK_SIZE,
    permissions: MEMORY_PERMISSION.READ | MEMORY_PERMISSION.WRITE,
  },
];

/**
 * 将 MRP 标准虚拟内存布局映射到 CPU 上，并写入跳板区兜底指令与哨兵。
 *
 * 零页故意不映射。跳板区每个 4 字节槽位都填入 ARM `b .`，
 * 末尾半字（0x1FFFC 起）填入 Thumb `b .`，使哨兵地址在未被停止时原地死循环
 * （仍受指令预算约束）。
 */
export function mapMrpMemory(cpu: UnicornCpu): void {
  for (const region of MRP_MEMORY_REGIONS) {
    cpu.mapMemory(region.start, region.size, region.permissions);
    // Unicorn 的 mem_map 在同一进程内复用内存时可能保留旧字节（跨实例隔离
    // 不可依赖底层清零）；显式清零，避免上一个会话 / 实例的数据泄漏给新 Guest。
    cpu.writeMemory(region.start, new Uint8Array(region.size));
  }

  const trampoline = new Uint8Array(TRAMPOLINE_SIZE);
  const words = new DataView(trampoline.buffer);
  for (let offset = 0; offset < TRAMPOLINE_SIZE; offset += 4) {
    words.setUint32(offset, FALLBACK_ARM_LOOP, true);
  }
  cpu.writeMemory(TRAMPOLINE_START, trampoline);

  // 末尾 4 字节放两条 Thumb `b .`：0x1FFFE 是哨兵停止地址，
  // 0x1FFFC 作为未使用的尾部半字兜底。
  const sentinelArea = new Uint8Array(4);
  const sentinelView = new DataView(sentinelArea.buffer);
  sentinelView.setUint16(0, FALLBACK_THUMB_LOOP, true);
  sentinelView.setUint16(2, FALLBACK_THUMB_LOOP, true);
  cpu.writeMemory(SENTINEL_STOP_ADDRESS - 2, sentinelArea);
}

/** 第 index 个系统函数桩地址（不校验 index 上界，调用方需先检查）。 */
export function stubAddress(index: number): number {
  return (TRAMPOLINE_STUB_BASE + index * TRAMPOLINE_STUB_SIZE) >>> 0;
}

/** 若地址正好命中一个合法槽位，返回槽位下标。 */
export function stubIndexAt(address: number): number | undefined {
  const value = address >>> 0;
  if (value < TRAMPOLINE_STUB_BASE || value > LAST_TRAMPOLINE_STUB_BYTE - 3) {
    return undefined;
  }
  const offset = value - TRAMPOLINE_STUB_BASE;
  if (offset % TRAMPOLINE_STUB_SIZE !== 0) return undefined;
  const index = offset / TRAMPOLINE_STUB_SIZE;
  return index < TRAMPOLINE_STUB_LIMIT ? index : undefined;
}

/** 是否为保留零页地址（未映射）。 */
export function isZeroPageAddress(address: number): boolean {
  const value = address >>> 0;
  return value >= ZERO_PAGE_START && value <= ZERO_PAGE_END;
}

/** 指令地址是否落在代码与 .ext 区（合法 Guest 代码段）。 */
export function isValidCodeAddress(address: number): boolean {
  const value = (address & ~1) >>> 0;
  return value >= CODE_START && value <= CODE_END;
}

/** 是否为可执行地址（代码区或跳板区）。 */
export function isExecutableAddress(address: number): boolean {
  const value = (address & ~1) >>> 0;
  return (
    (value >= CODE_START && value <= CODE_END) ||
    (value >= TRAMPOLINE_START && value <= TRAMPOLINE_END)
  );
}

/** 小端读取 32 位字；越界或未映射时抛出底层错误（由调用方转为 Guest 异常）。 */
export function readUint32(cpu: UnicornCpu, address: number): number {
  const bytes = cpu.readMemory(address >>> 0, 4);
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
}

/** 小端写入 32 位字。 */
export function writeUint32(cpu: UnicornCpu, address: number, value: number): void {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
  cpu.writeMemory(address >>> 0, bytes);
}
