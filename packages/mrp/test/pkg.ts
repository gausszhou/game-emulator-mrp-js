/**
 * MRP 模拟器 —— mrp 包测试用合成 `.mrp` 构造器。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { gzipSync } from "node:zlib";
import { crc32 } from "@gausszhou/mrp-core";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** 构造最小合成 `.mrp`（240 字节头 + 索引表 + gzip 数据区块）。 */
export function buildSyntheticPackage(
  entries: ReadonlyArray<{ name: string; data: Uint8Array }>,
): Uint8Array {
  const tableStart = 0xf0;
  const tableSize = entries.reduce(
    (sum, entry) => sum + 4 + entry.name.length + 1 + 12,
    0,
  );
  const tableEnd = tableStart + tableSize;
  const payloads = entries.map((entry) => new Uint8Array(gzipSync(entry.data)));
  let cursor = tableEnd;
  const offsetList = entries.map((entry, index) => {
    const offset = cursor + 4 + entry.name.length + 1 + 4;
    cursor = offset + payloads[index]!.length;
    return offset;
  });
  const totalSize = cursor;
  const raw = new Uint8Array(totalSize);
  const view = new DataView(raw.buffer);
  raw.set(bytes("MRPG"), 0);
  view.setUint32(0x04, 287, true);
  view.setUint32(0x08, totalSize, true);
  view.setUint32(0x0c, tableStart, true);
  raw.set(bytes("session.mrp"), 0x10);
  raw.set(bytes("Session"), 0x1c);
  view.setUint32(0x44, 0x2026_0002, true);
  view.setUint32(0x48, 1, true);
  view.setUint32(0x4c, 1, true);
  view.setUint32(0x50, 10002, true);
  view.setUint16(0xcc, 240, true);
  view.setUint16(0xce, 320, true);
  raw[0xd0] = 1;
  let tableCursor = tableStart;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const nameLength = entry.name.length + 1;
    view.setUint32(tableCursor, nameLength, true);
    raw.set(bytes(entry.name), tableCursor + 4);
    tableCursor += 4 + nameLength;
    view.setUint32(tableCursor, offsetList[index]!, true);
    view.setUint32(tableCursor + 4, payloads[index]!.length, true);
    view.setUint32(tableCursor + 8, 0, true);
    tableCursor += 12;
  }
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const nameLength = entry.name.length + 1;
    const header = offsetList[index]! - 8 - nameLength;
    view.setUint32(header, nameLength, true);
    raw.set(bytes(entry.name), header + 4);
    view.setUint32(header + 4 + nameLength, payloads[index]!.length, true);
    raw.set(payloads[index]!, offsetList[index]!);
  }
  view.setUint32(0x54, 0, true);
  view.setUint32(0x54, crc32(raw, { start: 0x54, end: 0x58 }), true);
  return raw;
}

/** 把若干带偏移的代码段合并为单个二进制 blob。 */
export function assembleBinaryBlob(
  parts: ReadonlyArray<{ offset: number; bytes: Uint8Array }>,
): Uint8Array {
  const size = Math.max(...parts.map((part) => part.offset + part.bytes.length));
  const result = new Uint8Array(size);
  for (const part of parts) result.set(part.bytes, part.offset);
  return result;
}
