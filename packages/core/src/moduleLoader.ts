/**
 * MRP 模拟器 —— 主程序与 `.ext` 扩展模块加载器。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 约定（v1 合成 / 兼容模块 ABI，详见 docs/adr/0004-mrp-package-and-ext-abi.md）：
 *   - 主程序条目为 `.ext` 或 `.bin`（默认优先 `main.bin` / `main.ext`）；
 *     带 `MRPGCMAP` 魔数时入口在魔数之后（+8），否则从条目数据起址执行；
 *   - `.ext` 模块数据必须是 gzip 压缩的 `MRPGCMAP` + ARM 代码；
 *   - 加载器在代码区起始处保留一页扩展目录（512 个 8 字节槽位）：
 *     槽位 i = `[entryAddress, exportTableAddress]`（小端 u32 × 2）；
 *   - 主程序入口：R0 = 扩展目录地址，SP = STACK_TOP，LR = 哨兵地址，PC = 入口；
 *   - 扩展模块入口：R0 = 导出表地址（数组元素为宿主 API 桩地址，默认按
 *     `AbiBridge` 注册顺序），其余参数由调用方以 R1–R3 / 栈传入；
 *   - 加载 / 卸载通过 `flushTranslationCache()` 使代码区翻译块失效，卸载时
 *     先清空目录槽位再清零并回收页，避免残留入口指针；
 *   - 代码区保持 RWX：支持动态解压写入、自修改代码与运行期重映射；导入符号
 *     通过导出表指针在运行期绑定（不依赖 ELF 静态重定位）。
 */

import type {
  AbiBridge,
  GuestInvocationResult,
  GuestRunResult,
  InvokeGuestOptions,
} from "./bridge.ts";
import { CodeRegionAllocator, type CodeAllocation } from "./codeAllocator.ts";
import { PAGE_SIZE } from "@gausszhou/mrp-unicorn";
import {
  SENTINEL_ADDRESS,
  SENTINEL_STOP_ADDRESS,
  STACK_TOP,
  writeUint32,
} from "./memory.ts";
import {
  MRP_EXT_HEADER_SIZE,
  MRP_EXT_MAGIC,
  type MrpEntry,
  type MrpPackage,
} from "./mrpPackage.ts";

/** 扩展目录槽位大小：两个 u32（entryAddress, exportTableAddress）。 */
export const EXTENSION_DIRECTORY_ENTRY_SIZE = 8;
/** 扩展目录容量（目录占一页代码区）。 */
export const EXTENSION_DIRECTORY_CAPACITY =
  PAGE_SIZE / EXTENSION_DIRECTORY_ENTRY_SIZE;

export type MrpLoadErrorCode =
  | "BRIDGE_BUSY"
  | "BRIDGE_CLOSED"
  | "MAIN_ALREADY_LOADED"
  | "NO_MAIN_ENTRY"
  | "UNSUPPORTED_START_MR"
  | "NO_MAIN"
  | "ENTRY_NOT_FOUND"
  | "EMPTY_MODULE"
  | "BAD_OFFSET"
  | "BAD_EXT_MAGIC"
  | "DUPLICATE_EXTENSION"
  | "EXTENSION_NOT_FOUND"
  | "DIRECTORY_FULL"
  | "BAD_EXPORT";

export class MrpLoadError extends Error {
  readonly code: MrpLoadErrorCode;

  constructor(message: string, code: MrpLoadErrorCode, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MrpLoadError";
    this.code = code;
  }
}

export interface LoadedMain {
  readonly name: string;
  readonly baseAddress: number;
  /** 代码区页对齐分配大小。 */
  readonly allocatedSize: number;
  /** 实际写入的代码字节数。 */
  readonly codeSize: number;
  readonly entryAddress: number;
  /** 条目数据是否带 `MRPGCMAP` 魔数。 */
  readonly hasExtMagic: boolean;
}

export interface LoadedExtension {
  readonly name: string;
  /** 扩展目录槽位下标。 */
  readonly index: number;
  readonly baseAddress: number;
  readonly allocatedSize: number;
  readonly codeSize: number;
  /** 模块入口（`baseAddress + 8`，ARM 模式）。 */
  readonly entryAddress: number;
  /** 导出表地址（`u32` 数组，导出表指针由调用方放入 R0）。 */
  readonly exportTableAddress: number;
  readonly exportTableSize: number;
  readonly exportCount: number;
}

export interface LoadMainOptions {
  /** 覆盖入口偏移；默认为带魔数时 +8，否则 0。 */
  readonly entryOffset?: number;
}

export interface LoadExtensionOptions {
  /** 导出表中的宿主 API 桩地址；默认按 `bridge.listApis()` 顺序。 */
  readonly exports?: readonly number[];
}

export interface StartMainOptions {
  /** 停止地址；默认哨兵停止地址 `0x0001_FFFE`。 */
  readonly until?: number;
  readonly instructionBudget?: number;
}

interface MainRecord {
  readonly handle: LoadedMain;
  readonly allocation: CodeAllocation;
}

interface ExtensionRecord {
  readonly handle: LoadedExtension;
  readonly code: CodeAllocation;
  readonly table: CodeAllocation;
}

function hasExtMagic(bytes: Uint8Array): boolean {
  if (bytes.length < MRP_EXT_HEADER_SIZE) return false;
  for (let index = 0; index < MRP_EXT_HEADER_SIZE; index += 1) {
    if (bytes[index] !== MRP_EXT_MAGIC.charCodeAt(index)) return false;
  }
  return true;
}

export class MrpModuleLoader {
  readonly #bridge: AbiBridge;
  readonly #package: MrpPackage;
  readonly #allocator: CodeRegionAllocator;
  readonly #directoryAddress: number;
  readonly #extensions = new Map<string, ExtensionRecord>();
  #main: MainRecord | undefined;

  constructor(bridge: AbiBridge, pkg: MrpPackage) {
    this.#bridge = bridge;
    this.#package = pkg;
    this.#allocator = new CodeRegionAllocator();
    this.#directoryAddress = this.#allocator.allocate(
      PAGE_SIZE,
      "extension-directory",
    ).start;
  }

  get bridge(): AbiBridge {
    return this.#bridge;
  }

  get package(): MrpPackage {
    return this.#package;
  }

  /** 扩展目录页起始地址（也是主程序入口的 R0）。 */
  get directoryAddress(): number {
    return this.#directoryAddress;
  }

  get codeAllocator(): CodeRegionAllocator {
    return this.#allocator;
  }

  get main(): LoadedMain | undefined {
    return this.#main?.handle;
  }

  /** 当前已加载的扩展模块（按目录槽位下标排序）。 */
  get extensions(): readonly LoadedExtension[] {
    return [...this.#extensions.values()]
      .map((record) => record.handle)
      .sort((a, b) => a.index - b.index);
  }

  /**
   * 加载主程序条目到代码区并设置入口 PC / SP / LR / R0。
   *
   * 条目内容来自 `package.readEntry`（自动 gzip 解压）；写入后刷新翻译块缓存。
   */
  async loadMain(
    entryName?: string,
    options: LoadMainOptions = {},
  ): Promise<LoadedMain> {
    this.#assertUsable("加载主程序");
    if (this.#main !== undefined) {
      throw new MrpLoadError("主程序已加载；请先调用 unloadMain()", "MAIN_ALREADY_LOADED");
    }
    const entry =
      entryName === undefined
        ? this.#selectMainEntry()
        : this.#requireEntry(entryName);
    const bytes = await this.#package.readEntry(entry.name);
    this.#assertUsable("加载主程序");
    if (this.#main !== undefined) {
      throw new MrpLoadError("主程序已加载；请先调用 unloadMain()", "MAIN_ALREADY_LOADED");
    }
    if (bytes.length === 0) {
      throw new MrpLoadError(`主程序条目 ${entry.name} 为空`, "EMPTY_MODULE");
    }
    const extMagic = hasExtMagic(bytes);
    const entryOffset = options.entryOffset ?? (extMagic ? MRP_EXT_HEADER_SIZE : 0);
    if (
      !Number.isInteger(entryOffset) ||
      entryOffset < 0 ||
      entryOffset >= bytes.length
    ) {
      throw new MrpLoadError(
        `主程序入口偏移非法：${String(entryOffset)}（代码长度 ${bytes.length}）`,
        "BAD_OFFSET",
      );
    }

    const allocation = this.#allocator.allocate(bytes.length, `main:${entry.name}`);
    try {
      this.#writeModule(allocation, bytes);
      this.#bridge.cpu.flushTranslationCache();
    } catch (error) {
      this.#discard(allocation);
      throw error;
    }

    const entryAddress = (allocation.start + entryOffset) >>> 0;
    this.#bridge.cpu.writeRegister("sp", STACK_TOP);
    this.#bridge.cpu.writeRegister("lr", SENTINEL_ADDRESS);
    this.#bridge.cpu.writeRegister("r0", this.#directoryAddress);
    this.#bridge.cpu.writeRegister("pc", entryAddress);
    const handle: LoadedMain = {
      name: entry.name,
      baseAddress: allocation.start,
      allocatedSize: allocation.size,
      codeSize: bytes.length,
      entryAddress,
      hasExtMagic: extMagic,
    };
    this.#main = { handle, allocation };
    return handle;
  }

  /**
   * 加载 `.ext` 扩展模块到独立页，写入导出表并登记到扩展目录。
   *
   * 条目数据必须是 `MRPGCMAP` + ARM 代码；导出表指针作为入口首参（R0）。
   */
  async loadExtension(
    entryName: string,
    options: LoadExtensionOptions = {},
  ): Promise<LoadedExtension> {
    this.#assertUsable("加载扩展模块");
    if (this.#extensions.has(entryName)) {
      throw new MrpLoadError(`扩展模块重复加载：${entryName}`, "DUPLICATE_EXTENSION");
    }
    const entry = this.#requireEntry(entryName);
    const index = this.#findFreeDirectoryIndex();
    if (index === -1) {
      throw new MrpLoadError(
        `扩展目录已满（最多 ${EXTENSION_DIRECTORY_CAPACITY} 个模块）`,
        "DIRECTORY_FULL",
      );
    }
    const exportsList = [
      ...(options.exports ?? this.#bridge.listApis().map((api) => api.address)),
    ];
    for (const address of exportsList) {
      if (!Number.isInteger(address) || address < 0 || address > 0xffff_ffff) {
        throw new MrpLoadError(
          `导出表地址非法：${String(address)}`,
          "BAD_EXPORT",
        );
      }
    }

    const bytes = await this.#package.readEntry(entry.name);
    this.#assertUsable("加载扩展模块");
    if (this.#extensions.has(entryName)) {
      throw new MrpLoadError(`扩展模块重复加载：${entryName}`, "DUPLICATE_EXTENSION");
    }
    if (!hasExtMagic(bytes)) {
      throw new MrpLoadError(
        `扩展模块 ${entryName} 缺少 ${MRP_EXT_MAGIC} 魔数`,
        "BAD_EXT_MAGIC",
      );
    }
    if (bytes.length <= MRP_EXT_HEADER_SIZE) {
      throw new MrpLoadError(`扩展模块 ${entryName} 没有代码负载`, "EMPTY_MODULE");
    }

    const code = this.#allocator.allocate(bytes.length, `ext:${entryName}`);
    let table: CodeAllocation | undefined;
    try {
      // 即使没有导出也保留一页有效表指针（零填充），便于模块安全读取。
      table = this.#allocator.allocate(
        Math.max(4, exportsList.length * 4),
        `exports:${entryName}`,
      );
      this.#writeModule(code, bytes);
      const tableBytes = new Uint8Array(table.size);
      const view = new DataView(tableBytes.buffer);
      exportsList.forEach((address, exportIndex) => {
        view.setUint32(exportIndex * 4, address >>> 0, true);
      });
      this.#bridge.cpu.writeMemory(table.start, tableBytes);

      const entryAddress = (code.start + MRP_EXT_HEADER_SIZE) >>> 0;
      const slot =
        (this.#directoryAddress + index * EXTENSION_DIRECTORY_ENTRY_SIZE) >>> 0;
      writeUint32(this.#bridge.cpu, slot, entryAddress);
      writeUint32(this.#bridge.cpu, slot + 4, table.start);
      this.#bridge.cpu.flushTranslationCache();

      const handle: LoadedExtension = {
        name: entryName,
        index,
        baseAddress: code.start,
        allocatedSize: code.size,
        codeSize: bytes.length,
        entryAddress,
        exportTableAddress: table.start,
        exportTableSize: table.size,
        exportCount: exportsList.length,
      };
      this.#extensions.set(entryName, { handle, code, table });
      return handle;
    } catch (error) {
      try {
        const slot =
          (this.#directoryAddress + index * EXTENSION_DIRECTORY_ENTRY_SIZE) >>> 0;
        writeUint32(this.#bridge.cpu, slot, 0);
        writeUint32(this.#bridge.cpu, slot + 4, 0);
      } catch {
        // 清理失败不覆盖原始错误
      }
      this.#discard(code);
      if (table !== undefined && this.#allocator.free(table.start)) {
        // 已回收到分配器
      }
      throw error;
    }
  }

  /** 启动（或重新开始）已加载的主程序，默认运行到哨兵返回。 */
  startMain(options: StartMainOptions = {}): GuestRunResult {
    if (this.#main === undefined) {
      throw new MrpLoadError("尚未加载主程序；请先调用 loadMain()", "NO_MAIN");
    }
    // 每次启动恢复约定入口现场：R0 = 扩展目录地址、SP = 栈顶、LR = 哨兵。
    this.#bridge.cpu.writeRegister("sp", STACK_TOP);
    this.#bridge.cpu.writeRegister("lr", SENTINEL_ADDRESS);
    this.#bridge.cpu.writeRegister("r0", this.#directoryAddress);
    return this.#bridge.runGuest(this.#main.handle.entryAddress, {
      until: options.until ?? SENTINEL_STOP_ADDRESS,
      ...(options.instructionBudget !== undefined
        ? { instructionBudget: options.instructionBudget }
        : {}),
    });
  }

  /**
   * 以 R0 = 导出表地址调用扩展模块入口（其余参数作为 R1–R3 / 栈参数）。
   *
   * 与宿主其他回调一样遵循重入排队规则：若 Guest 正在执行则进入事件队列。
   */
  invokeExtension(
    entryName: string,
    args: readonly number[] = [],
    options: InvokeGuestOptions = {},
  ): GuestInvocationResult {
    const record = this.#extensions.get(entryName);
    if (record === undefined) {
      throw new MrpLoadError(`未加载扩展模块：${entryName}`, "EXTENSION_NOT_FOUND");
    }
    return this.#bridge.invokeGuest(
      record.handle.entryAddress,
      [record.handle.exportTableAddress, ...args],
      options,
    );
  }

  /**
   * 卸载扩展模块：清空目录槽位、清零代码与导出表页、回收分配并刷新 TB。
   *
   * 必须先无 Guest 执行；返回 `false` 表示该模块未加载。
   */
  unloadExtension(entryName: string): boolean {
    const record = this.#extensions.get(entryName);
    if (record === undefined) return false;
    this.#assertUsable("卸载扩展模块");
    this.#extensions.delete(entryName);
    const slot =
      (this.#directoryAddress + record.handle.index * EXTENSION_DIRECTORY_ENTRY_SIZE) >>> 0;
    writeUint32(this.#bridge.cpu, slot, 0);
    writeUint32(this.#bridge.cpu, slot + 4, 0);
    this.#discard(record.code);
    this.#discard(record.table);
    this.#bridge.cpu.flushTranslationCache();
    return true;
  }

  /** 卸载主程序：清零代码页、回收分配并刷新 TB；返回 `false` 表示未加载。 */
  unloadMain(): boolean {
    if (this.#main === undefined) return false;
    this.#assertUsable("卸载主程序");
    const record = this.#main;
    this.#main = undefined;
    this.#discard(record.allocation);
    this.#bridge.cpu.flushTranslationCache();
    return true;
  }

  #assertUsable(action: string): void {
    if (this.#bridge.closed) {
      throw new MrpLoadError(`${action}：桥接器已关闭`, "BRIDGE_CLOSED");
    }
    if (this.#bridge.busy) {
      throw new MrpLoadError(
        `${action}：Guest 正在执行 / 重入中，不能修改模块内存`,
        "BRIDGE_BUSY",
      );
    }
  }

  #requireEntry(name: string): MrpEntry {
    const entry = this.#package.getEntry(name);
    if (entry === undefined) {
      throw new MrpLoadError(`MRP 包中不存在条目：${name}`, "ENTRY_NOT_FOUND");
    }
    return entry;
  }

  #selectMainEntry(): MrpEntry {
    const entries = this.#package.entries;
    for (const preferred of ["main.bin", "main.ext"]) {
      const found = entries.find(
        (entry) => entry.name.toLowerCase() === preferred,
      );
      if (found !== undefined) return found;
    }
    if (entries.some((entry) => entry.name.toLowerCase() === "start.mr")) {
      throw new MrpLoadError(
        "检测到 Mythroad 字节码主程序 start.mr：当前运行时只支持 ARM 主程序（main.bin / main.ext），" +
          "尚未实现 MRP Lua 字节码运行时，无法启动真实商业 MRP 应用（详见 COMPATIBILITY.md）",
        "UNSUPPORTED_START_MR",
      );
    }
    const candidate = entries.find((entry) => /\.(ext|bin)$/i.test(entry.name));
    if (candidate === undefined) {
      throw new MrpLoadError(
        "MRP 包内没有可执行的主程序条目（需要 .ext 或 .bin，例如 main.bin）",
        "NO_MAIN_ENTRY",
      );
    }
    return candidate;
  }

  #findFreeDirectoryIndex(): number {
    const used = new Set<number>();
    for (const record of this.#extensions.values()) {
      used.add(record.handle.index);
    }
    for (let index = 0; index < EXTENSION_DIRECTORY_CAPACITY; index += 1) {
      if (!used.has(index)) return index;
    }
    return -1;
  }

  #writeModule(allocation: CodeAllocation, bytes: Uint8Array): void {
    // 先清零整段分配（可能复用已释放页），再写入模块内容。
    this.#bridge.cpu.writeMemory(allocation.start, new Uint8Array(allocation.size));
    this.#bridge.cpu.writeMemory(allocation.start, bytes);
  }

  #discard(allocation: CodeAllocation): void {
    try {
      this.#bridge.cpu.writeMemory(allocation.start, new Uint8Array(allocation.size));
    } catch {
      // 清零失败仍尝试回收分配记录
    }
    this.#allocator.free(allocation.start);
  }
}
