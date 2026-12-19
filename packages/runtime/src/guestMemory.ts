/**
 * MRP 模拟器 —— Guest 内存字符串 / 字节读写助手（HLE 基础 API 共用）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 字符串按 UTF-8 字节处理（ASCII 兼容）；C 字符串以 NUL 结尾，读取上限防止
 * 畸形 Guest 指针造成无限扫描。底层未映射访问会抛出 `UnicornError`，由调用方
 * 转换为 HLE 错误码。
 */

import type { UnicornCpu } from "@gausszhou/mrp-core";

/** C 字符串默认最大读取字节数（含结尾 NUL 之前的字节）。 */
export const DEFAULT_GUEST_STRING_MAX_BYTES = 4096;
/** 单次内存拷贝 / 读取允许的最大字节数，防止宿主被畸形长度拖垮。 */
export const MAX_GUEST_BULK_BYTES = 16 * 1024 * 1024;

function assertAddress(address: number, label: string): void {
  if (!Number.isInteger(address) || address < 0 || address > 0xffff_ffff) {
    throw new RangeError(`${label} 地址非法：${String(address)}`);
  }
}

/**
 * 从 Guest 内存读取以 NUL 结尾的字节串（不含 NUL）。
 *
 * 超过 `maxLength` 仍未见 NUL 时抛出 `RangeError`；未映射内存抛出底层读取错误。
 */
export function readCStringBytes(
  cpu: UnicornCpu,
  address: number,
  maxLength: number = DEFAULT_GUEST_STRING_MAX_BYTES,
): Uint8Array {
  assertAddress(address, "C 字符串");
  if (
    !Number.isInteger(maxLength) ||
    maxLength <= 0 ||
    maxLength > MAX_GUEST_BULK_BYTES
  ) {
    throw new RangeError(`maxLength 必须是 1..${MAX_GUEST_BULK_BYTES} 的整数`);
  }
  const bytes: number[] = [];
  for (let offset = 0; offset < maxLength; offset += 1) {
    const current = address + offset;
    if (current > 0xffff_ffff) {
      throw new RangeError("C 字符串地址越过 32 位地址空间");
    }
    const byte = cpu.readMemory(current, 1)[0]!;
    if (byte === 0) return new Uint8Array(bytes);
    bytes.push(byte);
  }
  throw new RangeError(
    `C 字符串超过上限 ${maxLength} 字节或缺少结尾 NUL`,
  );
}

/** 读取 C 字符串并按 UTF-8 解码。 */
export function readCString(
  cpu: UnicornCpu,
  address: number,
  maxLength: number = DEFAULT_GUEST_STRING_MAX_BYTES,
): string {
  return new TextDecoder("utf-8").decode(
    readCStringBytes(cpu, address, maxLength),
  );
}

/** 从 Guest 内存读取 `length` 字节并返回副本；长度超过上限时抛出 `RangeError`。 */
export function readGuestBytes(
  cpu: UnicornCpu,
  address: number,
  length: number,
  maxLength: number = MAX_GUEST_BULK_BYTES,
): Uint8Array {
  assertAddress(address, "Guest 内存");
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError(`读取长度必须是非负整数：${String(length)}`);
  }
  if (length > maxLength) {
    throw new RangeError(`读取长度 ${length} 超过上限 ${maxLength}`);
  }
  if (length === 0) return new Uint8Array(0);
  if (address + length > 0x1_0000_0000) {
    throw new RangeError("Guest 内存读取区间越过 32 位地址空间");
  }
  return cpu.readMemory(address, length);
}

/** 向 Guest 内存写入字节。 */
export function writeGuestBytes(
  cpu: UnicornCpu,
  address: number,
  bytes: Uint8Array,
): void {
  assertAddress(address, "Guest 内存");
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("写入内容必须是 Uint8Array");
  }
  if (bytes.length === 0) return;
  if (address + bytes.length > 0x1_0000_0000) {
    throw new RangeError("Guest 内存写入区间越过 32 位地址空间");
  }
  cpu.writeMemory(address, bytes);
}

/** 把 JS 字符串编码为 UTF-8 字节（供测试与宿主写入 Guest 字符串使用）。 */
export function encodeGuestString(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
