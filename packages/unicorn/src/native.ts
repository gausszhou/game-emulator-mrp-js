/**
 * MRP 模拟器 —— Unicorn.js 原生模块的最小类型描述。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

/** `mem_regions()` 返回的区间，`begin` / `end` 均为闭区间（含 end）。 */
export interface NativeMemoryRegion {
  readonly begin: bigint;
  readonly end: bigint;
  readonly perms: number;
}

/** `hook_add()` 返回的不透明句柄，仅用于 `hook_del()`。 */
export interface NativeHook {
  readonly handle: unknown;
  readonly callback: unknown;
}

export interface NativeUnicornInstance {
  reg_read_i32(regid: number): number;
  reg_write_i32(regid: number, value: number): void;

  mem_map(address: number, size: number, perms: number): void;
  mem_unmap(address: number, size: number): void;
  mem_protect(address: number, size: number, perms: number): void;
  mem_write(address: number, bytes: Uint8Array): void;
  mem_read(address: number, size: number): Uint8Array;
  mem_regions(): NativeMemoryRegion[];

  hook_add(
    type: number,
    callback: (...args: unknown[]) => void,
    userData?: unknown,
    begin?: number,
    end?: number,
    extra?: number,
  ): NativeHook;
  hook_del(hook: NativeHook): void;

  emu_start(begin: number, until: number, timeout: number, count: number): void;
  emu_stop(): void;
  errno(): number;

  close(): void;
}

/**
 * Emscripten 产出的 `MUnicorn` 模块对象。
 *
 * 常量以字符串键暴露（如 `ARM_REG_R0`、`PROT_ALL`），通过索引访问。
 */
export interface NativeUnicornModule {
  Unicorn: new (arch: number, mode: number) => NativeUnicornInstance;

  ARCH_ARM: number;
  MODE_ARM: number;
  MODE_THUMB: number;
  MODE_LITTLE_ENDIAN: number;
  MODE_BIG_ENDIAN: number;
  PROT_NONE: number;
  PROT_READ: number;
  PROT_WRITE: number;
  PROT_EXEC: number;
  PROT_ALL: number;
  HOOK_CODE: number;
  HOOK_BLOCK: number;

  VERSION_MAJOR: number;
  VERSION_MINOR: number;
  VERSION_PATCH: number;
  VERSION_EXTRA: number;
  version(): number;
  [key: string]: unknown;
}
