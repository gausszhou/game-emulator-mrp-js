/**
 * MRP 模拟器 —— 合成 `.mrp` 样本构造器（仅测试使用）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 * （第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 按公开逆向整理的格式生成 240 字节头 + 索引表 + 自描述数据区块；
 * 测试内使用 `node:zlib` 压缩，不依赖任何商业 MRP 文件。
 */

import { gzipSync } from "node:zlib";
import { crc32 } from "../src/crc32.ts";
import { MRP_HEADER_SIZE, MRP_MAGIC } from "../src/mrpPackage.ts";

export interface SyntheticEntry {
  readonly name: string;
  readonly data: Uint8Array;
  /** 是否 gzip 压缩后写入，默认 `true`（与真实包一致）。 */
  readonly compress?: boolean;
  readonly flags?: number;
}

export interface SyntheticMrpOptions {
  readonly version?: number;
  readonly fileName?: string;
  /** ASCII 显示名（GBK 编码测试直接测解码函数）。 */
  readonly displayName?: string;
  readonly authCode?: string;
  readonly appId?: number;
  readonly appVersion?: number;
  readonly flags?: number;
  readonly formatVersion?: number;
  readonly vendor?: string;
  readonly description?: string;
  readonly screenWidth?: number;
  readonly screenHeight?: number;
  readonly platform?: number;
  readonly entries: readonly SyntheticEntry[];
  /** 故意写错 CRC 字段（测试校验告警）。 */
  readonly corruptCrc?: boolean;
  /** 头部声明的文件大小（测试截断 / 不一致）。 */
  readonly declaredFileSize?: number;
  /** 覆盖条目表偏移（测试旧格式 / 额外头）。 */
  readonly entryTableOffset?: number;
  /** 额外头部字节（放在 0xF0 与条目表之间）。 */
  readonly extraHeader?: Uint8Array;
}

export interface SyntheticMrp {
  readonly bytes: Uint8Array;
  readonly entryOffsets: Readonly<Record<string, number>>;
  readonly tableEnd: number;
  readonly totalSize: number;
}

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  for (let index = 0; index < text.length && offset + index < target.length; index += 1) {
    target[offset + index] = text.charCodeAt(index) & 0x7f;
  }
}

function writeU16(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
}

function writeU32(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

/** 构造合成 `.mrp` 包字节。 */
export function buildMrp(options: SyntheticMrpOptions): SyntheticMrp {
  const entries = options.entries;
  const payloads = entries.map((entry) =>
    entry.compress === false ? entry.data : new Uint8Array(gzipSync(entry.data)),
  );
  const tableStart =
    options.extraHeader === undefined
      ? options.entryTableOffset ?? MRP_HEADER_SIZE
      : MRP_HEADER_SIZE + options.extraHeader.length;

  let tableSize = 0;
  for (const entry of entries) {
    tableSize += 4 + entry.name.length + 1 + 12;
  }
  const tableEnd = tableStart + tableSize;
  let payloadCursor = tableEnd;
  const offsets: Record<string, number> = {};
  const blocks = entries.map((entry, index) => {
    const nameLength = entry.name.length + 1;
    const dataOffset = payloadCursor + 4 + nameLength + 4;
    const payload = payloads[index]!;
    offsets[entry.name] = dataOffset;
    payloadCursor = dataOffset + payload.length;
    return { nameLength, dataOffset, payload };
  });
  const totalSize = payloadCursor;
  const declaredFileSize = options.declaredFileSize ?? totalSize;

  const bytes = new Uint8Array(totalSize > MRP_HEADER_SIZE ? totalSize : MRP_HEADER_SIZE);
  writeAscii(bytes, 0x00, MRP_MAGIC);
  writeU32(bytes, 0x04, options.version ?? 287);
  writeU32(bytes, 0x08, declaredFileSize);
  writeU32(bytes, 0x0c, tableStart);
  writeAscii(bytes, 0x10, options.fileName ?? "synthetic.mrp");
  writeAscii(bytes, 0x1c, options.displayName ?? "Synthetic");
  writeAscii(bytes, 0x34, options.authCode ?? "AUTH");
  writeU32(bytes, 0x44, options.appId ?? 0x1234_5678);
  writeU32(bytes, 0x48, options.appVersion ?? 7);
  writeU32(bytes, 0x4c, options.flags ?? 1);
  writeU32(bytes, 0x50, options.formatVersion ?? 10002);
  writeAscii(bytes, 0x58, options.vendor ?? "TestVendor");
  writeAscii(bytes, 0x80, options.description ?? "Synthetic package for unit tests");
  writeU32(bytes, 0xc0, 0x7856_3412);
  writeU32(bytes, 0xc4, options.appVersion ?? 7);
  writeU32(bytes, 0xc8, 0);
  writeU16(bytes, 0xcc, options.screenWidth ?? 240);
  writeU16(bytes, 0xce, options.screenHeight ?? 320);
  bytes[0xd0] = options.platform ?? 1;
  if (options.extraHeader !== undefined) {
    bytes.set(options.extraHeader, MRP_HEADER_SIZE);
  }

  let tableCursor = tableStart;
  entries.forEach((entry, index) => {
    const block = blocks[index]!;
    const payload = payloads[index]!;
    writeU32(bytes, tableCursor, block.nameLength);
    writeAscii(bytes, tableCursor + 4, entry.name);
    tableCursor += 4 + block.nameLength;
    writeU32(bytes, tableCursor, block.dataOffset);
    writeU32(bytes, tableCursor + 4, payload.length);
    writeU32(bytes, tableCursor + 8, entry.flags ?? 0);
    tableCursor += 12;
  });
  blocks.forEach((block, index) => {
    const entry = entries[index]!;
    const payload = payloads[index]!;
    writeU32(bytes, block.dataOffset - 4 - block.nameLength - 4, block.nameLength);
    writeAscii(bytes, block.dataOffset - 4 - block.nameLength, entry.name);
    writeU32(bytes, block.dataOffset - 4, payload.length);
    bytes.set(payload, block.dataOffset);
  });

  const crcOffset = 0x54;
  writeU32(bytes, crcOffset, 0);
  const checksum = crc32(bytes.subarray(0, Math.min(declaredFileSize, bytes.length)), {
    start: crcOffset,
    end: crcOffset + 4,
  });
  writeU32(bytes, crcOffset, options.corruptCrc ? (checksum ^ 0xffff_ffff) >>> 0 : checksum);

  return { bytes, entryOffsets: offsets, tableEnd, totalSize };
}

/** 构造 `MRPGCMAP` + ARM 代码字节流（`\.ext` 模块内容）。 */
export function buildExtBytes(code: Uint8Array, magic = "MRPGCMAP"): Uint8Array {
  const result = new Uint8Array(8 + code.length);
  for (let index = 0; index < 8; index += 1) {
    result[index] = magic.charCodeAt(index) & 0xff;
  }
  result.set(code, 8);
  return result;
}
