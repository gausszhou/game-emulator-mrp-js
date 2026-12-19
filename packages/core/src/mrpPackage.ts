/**
 * MRP 模拟器 —— `.mrp` 包解析、内部资源读取与结构诊断。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 格式依据对公开样本的逆向整理（参见 docs/adr/0004-mrp-package-and-ext-abi.md）：
 *   - 0xF0（240）字节头：魔数 `MRPG`、格式版本、文件大小、条目表偏移、
 *     应用名 / 显示名 / 鉴权串 / AppID / 版本 / 标志 / 格式版本 / CRC32 /
 *     厂商 / 描述 / 屏幕尺寸 / 平台等；
 *   - 从 `entryTableOffset` 开始的索引表：u32 nameLen + name + u32 offset +
 *     u32 size + u32 flags，紧凑排列；
 *   - 数据区：自描述块 u32 nameLen + name + u32 size + 数据（通常为 gzip）；
 *   - 条目表与数据区互为冗余索引，诊断时交叉校验。
 *
 * 所有解析边界都按声明文件大小与输入长度做上限检查，畸形输入抛出
 * `MrpFormatError`，不会越界读取或执行任何内容。
 */

import { crc32 } from "./crc32.ts";
import {
  collectChunks,
  gunzipStream,
  isGzipData,
} from "./gzip.ts";
import { normalizeVfsPath, type VirtualFileSystem, VfsError } from "./vfs.ts";

export const MRP_MAGIC = "MRPG";
export const MRP_HEADER_SIZE = 0xf0;
export const MRP_MAX_NAME_LENGTH = 200;
export const MRP_EXT_MAGIC = "MRPGCMAP";
export const MRP_EXT_HEADER_SIZE = 8;
export const DEFAULT_ENTRY_CHUNK_SIZE = 16 * 1024;

export type MrpFormatErrorCode =
  | "SHORT_FILE"
  | "BAD_MAGIC"
  | "TRUNCATED"
  | "UNSUPPORTED_FORMAT"
  | "BAD_HEADER"
  | "NO_ENTRIES"
  | "ENTRY_NOT_FOUND"
  | "BAD_GZIP";

export class MrpFormatError extends Error {
  readonly code: MrpFormatErrorCode;

  constructor(
    message: string,
    code: MrpFormatErrorCode,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "MrpFormatError";
    this.code = code;
  }
}

export interface MrpHeader {
  /** 0x04：格式版本（实测 282 / 287 / 507 / 519）。 */
  readonly version: number;
  /** 0x08：声明的文件总大小。 */
  readonly declaredFileSize: number;
  /** 0x0C：条目表（索引表）起始偏移，通常 0xF0。 */
  readonly entryTableOffset: number;
  /** 0x10：编译时文件名（12 字节，ASCII）。 */
  readonly fileName: string;
  /** 0x1C：应用显示名（24 字节，GBK）。 */
  readonly displayName: string;
  /** 0x34：编译器鉴权串（16 字节）。 */
  readonly authCode: string;
  /** 0x44：应用 ID（小端 u32）。 */
  readonly appId: number;
  /** 0x48：应用版本（小端 u32）。 */
  readonly appVersion: number;
  /** 0x4C：标志位（bit0 可见，bit1-2 CPU，bit3 shell）。 */
  readonly flags: number;
  /** 0x50：编译 / 格式版本号（常见 10002）。 */
  readonly formatVersion: number;
  /** 0x54：头部记录的 CRC32（计算时本字段视为 0）。 */
  readonly crc32: number;
  /** 0x58：厂商 / 作者（40 字节，GBK）。 */
  readonly vendor: string;
  /** 0x80：描述（64 字节，GBK）。 */
  readonly description: string;
  /** 0xC0：应用 ID（大端 u32）。 */
  readonly appIdBigEndian: number;
  /** 0xC4：应用版本（大端 u32）。 */
  readonly appVersionBigEndian: number;
  /** 0xC8：保留字段。 */
  readonly reserved: number;
  /** 0xCC：屏幕宽度（0 表示未指定）。 */
  readonly screenWidth: number;
  /** 0xCE：屏幕高度（0 表示未指定）。 */
  readonly screenHeight: number;
  /** 0xD0：平台（0 未指定 / 1 MTK 或 MStar / 2 展讯）。 */
  readonly platform: number;
  /** 条目表偏移减去 240 字节的额外头长度。 */
  readonly extraHeaderSize: number;
  /** CRC32 校验是否通过。 */
  readonly crc32Valid: boolean;
  /** 实际传入的字节数。 */
  readonly actualFileSize: number;
}

export interface MrpEntry {
  readonly index: number;
  readonly name: string;
  /** 名称字节数（含结尾 NUL）。 */
  readonly nameLength: number;
  /** 数据在文件中的绝对偏移。 */
  readonly dataOffset: number;
  /** 数据大小（字节，gzip 时是压缩后大小）。 */
  readonly dataSize: number;
  readonly flags: number;
  /** 数据是否以 gzip 魔数开头。 */
  readonly compressed: boolean;
}

export interface MrpBlock {
  readonly index: number;
  readonly name: string;
  readonly nameLength: number;
  /** 数据块头在文件中的偏移。 */
  readonly headerOffset: number;
  readonly dataOffset: number;
  readonly dataSize: number;
  readonly compressed: boolean;
}

export interface MrpDiagnostics {
  readonly header: MrpHeader;
  readonly entries: readonly MrpEntry[];
  readonly blocks: readonly MrpBlock[];
  readonly entriesMatchBlocks: boolean;
  readonly tableEndOffset: number;
  readonly dataEndOffset: number;
  readonly warnings: readonly string[];
}

function decodeLatin1Text(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}

/** 解码 GBK 字节串；运行环境不支持 GBK 时退化为 latin1。 */
export function decodeGbkText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("gbk").decode(bytes);
  } catch {
    return decodeLatin1Text(bytes);
  }
}

function stripTrailingNul(bytes: Uint8Array): Uint8Array {
  const nul = bytes.indexOf(0);
  return nul === -1 ? bytes : bytes.subarray(0, nul);
}

function readFixedString(
  bytes: Uint8Array,
  offset: number,
  length: number,
  encoding: "latin1" | "gbk",
): string {
  const raw = stripTrailingNul(bytes.subarray(offset, offset + length));
  return encoding === "gbk" ? decodeGbkText(raw) : decodeLatin1Text(raw);
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 2 > bytes.length) {
    throw new MrpFormatError(`读取 u16 越界：偏移 0x${offset.toString(16)}`, "TRUNCATED");
  }
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > bytes.length) {
    throw new MrpFormatError(`读取 u32 越界：偏移 0x${offset.toString(16)}`, "TRUNCATED");
  }
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function parseHeader(bytes: Uint8Array): MrpHeader {
  if (bytes.length < MRP_HEADER_SIZE) {
    throw new MrpFormatError(
      `MRP 文件过短：${bytes.length} 字节，不足 240 字节头`,
      "SHORT_FILE",
    );
  }
  const magic = decodeLatin1Text(bytes.subarray(0, 4));
  if (magic !== MRP_MAGIC) {
    throw new MrpFormatError(`不是 MRP 包：魔数为 "${magic}"，期望 "${MRP_MAGIC}"`, "BAD_MAGIC");
  }

  const version = readU32LE(bytes, 0x04);
  const declaredFileSize = readU32LE(bytes, 0x08);
  const entryTableOffset = readU32LE(bytes, 0x0c);
  if (declaredFileSize < MRP_HEADER_SIZE) {
    throw new MrpFormatError(
      `头部声明的文件大小非法：${declaredFileSize}`,
      "BAD_HEADER",
    );
  }
  if (declaredFileSize > bytes.length) {
    throw new MrpFormatError(
      `MRP 文件被截断：声明 ${declaredFileSize} 字节，实际 ${bytes.length} 字节`,
      "TRUNCATED",
    );
  }
  if (entryTableOffset < MRP_HEADER_SIZE) {
    throw new MrpFormatError(
      `不支持的 MRP 头格式：条目表偏移 0x${entryTableOffset.toString(16)} 小于 0xF0（旧版格式无索引表）`,
      "UNSUPPORTED_FORMAT",
    );
  }
  if (entryTableOffset > declaredFileSize) {
    throw new MrpFormatError(
      `条目表偏移 0x${entryTableOffset.toString(16)} 超出文件大小 ${declaredFileSize}`,
      "BAD_HEADER",
    );
  }

  const recordedCrc = readU32LE(bytes, 0x54);
  const computedCrc = crc32(bytes.subarray(0, declaredFileSize), {
    start: 0x54,
    end: 0x58,
  });
  return {
    version,
    declaredFileSize,
    entryTableOffset,
    fileName: readFixedString(bytes, 0x10, 12, "latin1"),
    displayName: readFixedString(bytes, 0x1c, 24, "gbk"),
    authCode: readFixedString(bytes, 0x34, 16, "latin1"),
    appId: readU32LE(bytes, 0x44),
    appVersion: readU32LE(bytes, 0x48),
    flags: readU32LE(bytes, 0x4c),
    formatVersion: readU32LE(bytes, 0x50),
    crc32: recordedCrc,
    vendor: readFixedString(bytes, 0x58, 40, "gbk"),
    description: readFixedString(bytes, 0x80, 64, "gbk"),
    appIdBigEndian: readU32LE(bytes, 0xc0),
    appVersionBigEndian: readU32LE(bytes, 0xc4),
    reserved: readU32LE(bytes, 0xc8),
    screenWidth: readU16LE(bytes, 0xcc),
    screenHeight: readU16LE(bytes, 0xce),
    platform: bytes[0xd0]!,
    extraHeaderSize: entryTableOffset - MRP_HEADER_SIZE,
    crc32Valid: computedCrc === recordedCrc,
    actualFileSize: bytes.length,
  };
}

interface ParsedEntries {
  readonly entries: MrpEntry[];
  readonly tableEnd: number;
}

function parseEntryTable(
  bytes: Uint8Array,
  fileSize: number,
  start: number,
  minimumDataOffset: number,
): ParsedEntries {
  const entries: MrpEntry[] = [];
  let position = start;
  while (position + 4 <= fileSize) {
    const nameLength = readU32LE(bytes, position);
    if (nameLength < 2 || nameLength > MRP_MAX_NAME_LENGTH) break;
    const nameStart = position + 4;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + 12 > fileSize) break;
    const nameBytes = bytes.subarray(nameStart, nameEnd);
    if (nameBytes[nameLength - 1] !== 0) break;
    if (nameBytes.subarray(0, nameLength - 1).includes(0)) break;
    const dataOffset = readU32LE(bytes, nameEnd);
    const dataSize = readU32LE(bytes, nameEnd + 4);
    const flags = readU32LE(bytes, nameEnd + 8);
    if (dataSize === 0) break;
    if (dataOffset < minimumDataOffset) break;
    if (dataOffset > fileSize || dataSize > fileSize - dataOffset) break;

    const name = decodeLatin1Text(nameBytes.subarray(0, nameLength - 1));
    if (name.length === 0) break;
    const entry: MrpEntry = {
      index: entries.length,
      name,
      nameLength,
      dataOffset,
      dataSize,
      flags,
      compressed: isGzipData(bytes.subarray(dataOffset, dataOffset + 2)),
    };
    entries.push(entry);
    position = nameEnd + 12;
  }
  return { entries, tableEnd: position };
}

function parseDataBlocks(
  bytes: Uint8Array,
  fileSize: number,
  start: number,
): MrpBlock[] {
  const blocks: MrpBlock[] = [];
  let position = start;
  while (position + 8 <= fileSize) {
    const headerOffset = position;
    const nameLength = readU32LE(bytes, position);
    if (nameLength < 2 || nameLength > MRP_MAX_NAME_LENGTH) break;
    const nameStart = position + 4;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + 4 > fileSize) break;
    const nameBytes = bytes.subarray(nameStart, nameEnd);
    if (nameBytes[nameLength - 1] !== 0) break;
    if (nameBytes.subarray(0, nameLength - 1).includes(0)) break;
    const dataSize = readU32LE(bytes, nameEnd);
    const dataOffset = nameEnd + 4;
    if (dataSize === 0 || dataOffset > fileSize || dataSize > fileSize - dataOffset) {
      break;
    }
    const name = decodeLatin1Text(nameBytes.subarray(0, nameLength - 1));
    if (name.length === 0) break;
    blocks.push({
      index: blocks.length,
      name,
      nameLength,
      headerOffset,
      dataOffset,
      dataSize,
      compressed: isGzipData(bytes.subarray(dataOffset, dataOffset + 2)),
    });
    position = dataOffset + dataSize;
  }
  return blocks;
}

async function* streamEntryChunks(
  entry: MrpEntry,
  raw: Uint8Array,
  chunkSize: number,
): AsyncGenerator<Uint8Array, void, void> {
  if (isGzipData(raw)) {
    try {
      yield* gunzipStream(raw, { chunkSize });
    } catch (error) {
      if (error instanceof MrpFormatError) throw error;
      throw new MrpFormatError(
        `条目 ${entry.name} 的 gzip 解压失败：${error instanceof Error ? error.message : String(error)}`,
        "BAD_GZIP",
        { cause: error },
      );
    }
    return;
  }
  for (let offset = 0; offset < raw.length; offset += chunkSize) {
    yield new Uint8Array(raw.subarray(offset, Math.min(offset + chunkSize, raw.length)));
  }
}

export class MrpPackage {
  readonly header: MrpHeader;
  readonly entries: readonly MrpEntry[];
  readonly blocks: readonly MrpBlock[];
  readonly diagnostics: MrpDiagnostics;

  readonly #data: Uint8Array;
  readonly #byName = new Map<string, MrpEntry>();

  private constructor(
    data: Uint8Array,
    header: MrpHeader,
    entries: readonly MrpEntry[],
    blocks: readonly MrpBlock[],
    diagnostics: MrpDiagnostics,
  ) {
    this.#data = data;
    this.header = header;
    this.entries = entries;
    this.blocks = blocks;
    this.diagnostics = diagnostics;
    for (const entry of entries) this.#byName.set(entry.name, entry);
  }

  /** 解析 MRP 包（只解析，不执行任何内容）。 */
  static parse(bytes: Uint8Array): MrpPackage {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError("MRP 数据必须是 Uint8Array");
    }
    const data = new Uint8Array(bytes);
    const header = parseHeader(data);
    const fileSize = header.declaredFileSize;

    const { entries, tableEnd } = parseEntryTable(
      data,
      fileSize,
      header.entryTableOffset,
      header.entryTableOffset,
    );
    if (entries.length === 0) {
      throw new MrpFormatError("MRP 包中没有任何有效文件条目", "NO_ENTRIES");
    }
    const seenNames = new Set<string>();
    const duplicateNames = new Set<string>();
    for (const entry of entries) {
      if (seenNames.has(entry.name)) {
        duplicateNames.add(entry.name);
      } else {
        seenNames.add(entry.name);
      }
    }

    const blocks = parseDataBlocks(data, fileSize, tableEnd);
    const entriesMatchBlocks =
      entries.length === blocks.length &&
      entries.every((entry, index) => {
        const block = blocks[index];
        return (
          block !== undefined &&
          block.name === entry.name &&
          block.dataOffset === entry.dataOffset &&
          block.dataSize === entry.dataSize
        );
      });

    const warnings: string[] = [];
    if (duplicateNames.size > 0) {
      warnings.push(
        `存在重复条目名（按后项覆盖前项解析）：${[...duplicateNames].join(", ")}`,
      );
    }
    if (header.actualFileSize !== header.declaredFileSize) {
      warnings.push(
        `实际文件大小 ${header.actualFileSize} 与头部声明 ${header.declaredFileSize} 不一致（按声明大小解析）`,
      );
    }
    if (!header.crc32Valid) {
      warnings.push(
        `CRC32 校验失败：头部记录 0x${header.crc32.toString(16).padStart(8, "0")}`,
      );
    }
    if (!entriesMatchBlocks) {
      warnings.push(
        `条目表（${entries.length} 项）与数据区块表（${blocks.length} 个）不一致，以条目表为准`,
      );
    }
    const lastBlock = blocks.at(-1);
    const dataEndOffset =
      lastBlock === undefined ? tableEnd : lastBlock.dataOffset + lastBlock.dataSize;
    const diagnostics: MrpDiagnostics = {
      header,
      entries,
      blocks,
      entriesMatchBlocks,
      tableEndOffset: tableEnd,
      dataEndOffset,
      warnings,
    };
    return new MrpPackage(data, header, entries, blocks, diagnostics);
  }

  get fileSize(): number {
    return this.header.declaredFileSize;
  }

  getEntry(name: string): MrpEntry | undefined {
    return this.#byName.get(name);
  }

  requireEntry(name: string): MrpEntry {
    const entry = this.#byName.get(name);
    if (entry === undefined) {
      throw new MrpFormatError(`MRP 包中不存在条目：${name}`, "ENTRY_NOT_FOUND");
    }
    return entry;
  }

  /** 读取条目原始（未解压）字节的副本。 */
  readEntryRaw(name: string): Uint8Array {
    const entry = this.requireEntry(name);
    return new Uint8Array(
      this.#data.subarray(entry.dataOffset, entry.dataOffset + entry.dataSize),
    );
  }

  /**
   * 流式读取条目内容：gzip 条目按 `chunkSize` 流式解压，普通条目按块返回。
   */
  streamEntry(
    name: string,
    options: { readonly chunkSize?: number } = {},
  ): AsyncGenerator<Uint8Array, void, void> {
    const entry = this.requireEntry(name);
    const chunkSize = options.chunkSize ?? DEFAULT_ENTRY_CHUNK_SIZE;
    if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
      throw new RangeError(`chunkSize 必须是正整数：${String(options.chunkSize)}`);
    }
    const raw = this.#data.subarray(entry.dataOffset, entry.dataOffset + entry.dataSize);
    return streamEntryChunks(entry, raw, chunkSize);
  }

  /** 读取条目完整内容（自动 gzip 解压）。 */
  async readEntry(name: string): Promise<Uint8Array> {
    return collectChunks(this.streamEntry(name));
  }

  /** 返回完整原始 `.mrp` 字节副本（供真实 ABI / 宿主重新读取包文件）。 */
  rawBytes(): Uint8Array {
    return new Uint8Array(this.#data);
  }
}

export function parseMrp(bytes: Uint8Array): MrpPackage {
  return MrpPackage.parse(bytes);
}

function entryExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "(无扩展名)" : name.slice(dot).toLowerCase();
}

/** 把结构诊断格式化为多行文本（供 CLI / 日志使用，不执行任何 Guest 代码）。 */
export function formatMrpDiagnostics(diagnostics: MrpDiagnostics): string {
  const { header, entries, blocks } = diagnostics;
  const lines: string[] = [
    "MRP 包结构诊断",
    `  魔数: ${MRP_MAGIC}`,
    `  格式版本: ${header.version} (0x${header.version.toString(16)})`,
    `  声明大小: ${header.declaredFileSize} 字节（实际 ${header.actualFileSize} 字节）`,
    `  条目表偏移: ${header.entryTableOffset} (0x${header.entryTableOffset.toString(16)})`,
    `  额外头长度: ${header.extraHeaderSize} 字节`,
    `  应用名(短): ${header.fileName}`,
    `  显示名: ${header.displayName}`,
    `  应用 ID: 0x${header.appId.toString(16).padStart(8, "0")} (${header.appId})`,
    `  应用版本: ${header.appVersion}`,
    `  标志: 0x${header.flags.toString(16).padStart(8, "0")}（可见=${header.flags & 1}，CPU=${(header.flags >>> 1) & 0b11}，Shell=${(header.flags >>> 3) & 1}）`,
    `  格式版本字段: ${header.formatVersion}`,
    `  CRC32: 0x${header.crc32.toString(16).padStart(8, "0")}（${header.crc32Valid ? "有效" : "无效"}）`,
    `  屏幕: ${header.screenWidth}x${header.screenHeight}`,
    `  平台: ${header.platform}`,
    `  厂商: ${header.vendor}`,
    `  描述: ${header.description}`,
    `  条目表结束偏移: 0x${diagnostics.tableEndOffset.toString(16)}`,
    `  数据区块结束偏移: 0x${diagnostics.dataEndOffset.toString(16)}`,
    `  条目数: ${entries.length}；数据区块数: ${blocks.length}（${diagnostics.entriesMatchBlocks ? "一致" : "不一致"}）`,
    "  条目列表:",
  ];
  for (const entry of entries) {
    lines.push(
      `    #${entry.index} 名称=${entry.name} 偏移=0x${entry.dataOffset.toString(16)} ` +
        `压缩大小=${entry.dataSize} gzip=${entry.compressed ? "是" : "否"} ` +
        `类型=${entryExtension(entry.name)} flags=0x${entry.flags.toString(16)}`,
    );
  }
  if (diagnostics.warnings.length > 0) {
    lines.push("  警告:");
    for (const warning of diagnostics.warnings) {
      lines.push(`    - ${warning}`);
    }
  } else {
    lines.push("  警告: 无");
  }
  return lines.join("\n");
}

/** 只解析不执行，返回 `{ diagnostics, text }` 结构诊断结果。 */
export function inspectMrp(bytes: Uint8Array): {
  readonly diagnostics: MrpDiagnostics;
  readonly text: string;
} {
  const pkg = MrpPackage.parse(bytes);
  return { diagnostics: pkg.diagnostics, text: formatMrpDiagnostics(pkg.diagnostics) };
}

export interface MrpExtractOptions {
  /** 是否解压 gzip 条目后再写入 VFS，默认 `true`。 */
  readonly decompress?: boolean;
}

/**
 * 把 MRP 内部条目写入 VFS（路径统一为 `/<条目名>`，不执行任何内容）。
 *
 * 条目名会按 VFS 规则规范化；越出根目录或与根目录冲突的条目名抛出 `VfsError`。
 * 返回写入的 VFS 路径列表。
 */
export async function extractMrpToVfs(
  pkg: MrpPackage,
  vfs: VirtualFileSystem,
  options: MrpExtractOptions = {},
): Promise<string[]> {
  const decompress = options.decompress ?? true;
  const paths: string[] = [];
  for (const entry of pkg.entries) {
    const data = decompress
      ? await pkg.readEntry(entry.name)
      : pkg.readEntryRaw(entry.name);
    const path = entry.name.startsWith("/") ? entry.name : `/${entry.name}`;
    try {
      vfs.writeFile(path, data);
    } catch (error) {
      if (error instanceof VfsError) {
        throw new VfsError(
          `MRP 条目 ${entry.name} 无法映射到 VFS：${error.message}`,
          error.code,
          { cause: error },
        );
      }
      throw error;
    }
    paths.push(normalizeVfsPath(path));
  }
  return paths;
}
