/*
 * MRP 模拟器 —— 真实 .ext ABI 的同步 gzip 解压。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 真实 `.ext`/固件 API 在 Guest 的同步调用内读取 pack 内容并需要解压，
 * 不能使用仅提供异步接口的 `DecompressionStream`；这里实现一个不依赖
 * 宿主 `node:zlib` 的同步 gzip/deflate 解码器，仅用于该场景。
 */

/** 单次同步解压的默认输出上限（64 MiB），防止 gzip 炸弹。 */
export const DEFAULT_SYNC_GZIP_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** 同步 gzip 解压错误。 */
export class SyncGzipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncGzipError";
  }
}

export interface SyncGunzipOptions {
  /** 解压输出上限，默认 64 MiB；超出时抛出 `SyncGzipError`。 */
  readonly maxOutputBytes?: number;
}

/** 判断数据是否以 gzip 魔数开头。 */
export function isGzipData(data: Uint8Array): boolean {
  return data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b;
}

const MAX_BITS = 15;
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
];
const DISTANCE_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DISTANCE_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
];

interface HuffmanTable {
  readonly counts: Uint16Array;
  readonly symbols: Uint16Array;
}

function buildHuffman(lengths: Uint8Array, maxBits = MAX_BITS): HuffmanTable {
  const counts = new Uint16Array(maxBits + 1);
  for (const length of lengths) {
    if (length > maxBits) {
      throw new SyncGzipError("deflate Huffman 码长超过上限");
    }
    counts[length] = (counts[length] ?? 0) + 1;
  }
  const offsets = new Uint16Array(maxBits + 1);
  let total = 0;
  for (let bits = 1; bits <= maxBits; bits += 1) {
    offsets[bits] = total;
    total += counts[bits] ?? 0;
  }
  const symbols = new Uint16Array(total);
  const next = new Uint16Array(offsets);
  for (let symbol = 0; symbol < lengths.length; symbol += 1) {
    const length = lengths[symbol] ?? 0;
    if (length === 0) continue;
    const index = next[length] ?? 0;
    symbols[index] = symbol;
    next[length] = index + 1;
  }
  return { counts, symbols };
}

class BitReader {
  readonly #data: Uint8Array;
  #position: number;
  #bitBuffer = 0;
  #bitCount = 0;

  constructor(data: Uint8Array, start: number) {
    this.#data = data;
    this.#position = start;
  }

  readBits(count: number): number {
    if (count === 0) return 0;
    while (this.#bitCount < count) {
      if (this.#position >= this.#data.length) {
        throw new SyncGzipError("deflate 数据不足");
      }
      this.#bitBuffer |= (this.#data[this.#position] ?? 0) << this.#bitCount;
      this.#position += 1;
      this.#bitCount += 8;
    }
    const mask = (1 << count) - 1;
    const value = this.#bitBuffer & mask;
    this.#bitBuffer >>>= count;
    this.#bitCount -= count;
    return value >>> 0;
  }

  alignToByte(): void {
    this.#bitBuffer = 0;
    this.#bitCount = 0;
  }

  readAlignedByte(): number {
    if (this.#bitCount !== 0) {
      throw new SyncGzipError("deflate 字节对齐失败");
    }
    if (this.#position >= this.#data.length) {
      throw new SyncGzipError("deflate 数据不足");
    }
    const value = this.#data[this.#position] ?? 0;
    this.#position += 1;
    return value;
  }
}

function decodeSymbol(reader: BitReader, table: HuffmanTable): number {
  let code = 0;
  let first = 0;
  let index = 0;
  for (let length = 1; length <= MAX_BITS; length += 1) {
    code |= reader.readBits(1);
    const count = table.counts[length] ?? 0;
    if (code - count < first) {
      return table.symbols[index + (code - first)] ?? -1;
    }
    index += count;
    first += count;
    first <<= 1;
    code <<= 1;
  }
  throw new SyncGzipError("无效的 deflate Huffman 码");
}

interface FixedTables {
  readonly literal: HuffmanTable;
  readonly distance: HuffmanTable;
}

let fixedTables: FixedTables | undefined;

function getFixedTables(): FixedTables {
  if (fixedTables !== undefined) return fixedTables;
  const literalLengths = new Uint8Array(288);
  literalLengths.fill(8, 0, 144);
  literalLengths.fill(9, 144, 256);
  literalLengths.fill(7, 256, 280);
  literalLengths.fill(8, 280, 288);
  const distanceLengths = new Uint8Array(32);
  distanceLengths.fill(5);
  fixedTables = {
    literal: buildHuffman(literalLengths),
    distance: buildHuffman(distanceLengths),
  };
  return fixedTables;
}

class OutputBuffer {
  #data: Uint8Array;
  #length = 0;
  readonly #maxLength: number;

  constructor(maxLength: number) {
    this.#maxLength = maxLength;
    this.#data = new Uint8Array(Math.min(Math.max(maxLength, 0), 1024));
  }

  get length(): number {
    return this.#length;
  }

  ensure(extra: number): void {
    const required = this.#length + extra;
    if (required > this.#maxLength) {
      throw new SyncGzipError(
        `gzip 解压输出超过上限 ${this.#maxLength} 字节`,
      );
    }
    if (required <= this.#data.length) return;
    let capacity = Math.max(this.#data.length, 1);
    while (capacity < required) capacity *= 2;
    capacity = Math.min(capacity, this.#maxLength);
    const next = new Uint8Array(capacity);
    next.set(this.#data.subarray(0, this.#length));
    this.#data = next;
  }

  writeByte(value: number): void {
    this.ensure(1);
    this.#data[this.#length] = value & 0xff;
    this.#length += 1;
  }

  writeMatch(distance: number, length: number): void {
    if (distance <= 0 || distance > this.#length) {
      throw new SyncGzipError("deflate 距离超出已输出数据");
    }
    this.ensure(length);
    for (let index = 0; index < length; index += 1) {
      this.#data[this.#length] = this.#data[this.#length - distance] ?? 0;
      this.#length += 1;
    }
  }

  view(): Uint8Array {
    return this.#data.subarray(0, this.#length);
  }
}

function inflateBlock(
  reader: BitReader,
  output: OutputBuffer,
  literal: HuffmanTable,
  distance: HuffmanTable,
): void {
  for (;;) {
    const symbol = decodeSymbol(reader, literal);
    if (symbol < 0) throw new SyncGzipError("无效的 deflate 字面量");
    if (symbol < 256) {
      output.writeByte(symbol);
      continue;
    }
    if (symbol === 256) return;
    if (symbol > 285) throw new SyncGzipError("无效的 deflate 长度码");
    const lengthIndex = symbol - 257;
    const length =
      (LENGTH_BASE[lengthIndex] ?? 0) +
      reader.readBits(LENGTH_EXTRA[lengthIndex] ?? 0);
    const distanceCode = decodeSymbol(reader, distance);
    if (distanceCode < 0 || distanceCode > 29) {
      throw new SyncGzipError("无效的 deflate 距离码");
    }
    const copyDistance =
      (DISTANCE_BASE[distanceCode] ?? 0) +
      reader.readBits(DISTANCE_EXTRA[distanceCode] ?? 0);
    output.writeMatch(copyDistance, length);
  }
}

function inflateDynamicBlock(
  reader: BitReader,
  output: OutputBuffer,
): void {
  const literalCount = reader.readBits(5) + 257;
  const distanceCount = reader.readBits(5) + 1;
  const codeLengthCount = reader.readBits(4) + 4;
  if (literalCount > 286 || distanceCount > 32) {
    throw new SyncGzipError("deflate 动态块表大小非法");
  }
  const codeLengths = new Uint8Array(19);
  for (let index = 0; index < codeLengthCount; index += 1) {
    codeLengths[CODE_LENGTH_ORDER[index] ?? 0] = reader.readBits(3);
  }
  const codeLengthTable = buildHuffman(codeLengths, 7);
  const lengths = new Uint8Array(literalCount + distanceCount);
  let index = 0;
  while (index < lengths.length) {
    const symbol = decodeSymbol(reader, codeLengthTable);
    if (symbol < 0) throw new SyncGzipError("无效的 deflate 码长");
    if (symbol < 16) {
      lengths[index] = symbol;
      index += 1;
    } else if (symbol === 16) {
      if (index === 0) throw new SyncGzipError("deflate 码长重复缺少前值");
      const repeat = reader.readBits(2) + 3;
      const previous = lengths[index - 1] ?? 0;
      if (index + repeat > lengths.length) {
        throw new SyncGzipError("deflate 码长重复超出范围");
      }
      lengths.fill(previous, index, index + repeat);
      index += repeat;
    } else if (symbol === 17) {
      const repeat = reader.readBits(3) + 3;
      if (index + repeat > lengths.length) {
        throw new SyncGzipError("deflate 零码长超出范围");
      }
      index += repeat;
    } else if (symbol === 18) {
      const repeat = reader.readBits(7) + 11;
      if (index + repeat > lengths.length) {
        throw new SyncGzipError("deflate 长零码长超出范围");
      }
      index += repeat;
    } else {
      throw new SyncGzipError("未知的 deflate 码长符号");
    }
  }
  const literal = buildHuffman(lengths.subarray(0, literalCount));
  const distance = buildHuffman(lengths.subarray(literalCount));
  inflateBlock(reader, output, literal, distance);
}

let crcTable: Uint32Array | undefined;

function crc32(data: Uint8Array): number {
  if (crcTable === undefined) {
    const table = new Uint32Array(256);
    for (let value = 0; value < 256; value += 1) {
      let crc = value;
      for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
      }
      table[value] = crc >>> 0;
    }
    crcTable = table;
  }
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readU32(data: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > data.length) {
    throw new SyncGzipError("gzip 数据不足");
  }
  return (
    ((data[offset] ?? 0) |
      ((data[offset + 1] ?? 0) << 8) |
      ((data[offset + 2] ?? 0) << 16) |
      ((data[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

/**
 * 同步解压单个 gzip 成员。
 *
 * 仅支持 deflate（存储块 / 固定 Huffman / 动态 Huffman）；验证 gzip
 * 尾部 CRC32 和 ISIZE，输出超过 `maxOutputBytes` 时拒绝。
 */
export function gunzipSync(
  data: Uint8Array,
  options: SyncGunzipOptions = {},
): Uint8Array {
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_SYNC_GZIP_MAX_OUTPUT_BYTES;
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new SyncGzipError("maxOutputBytes 必须是正整数");
  }
  if (data.length < 18) throw new SyncGzipError("gzip 数据过短");
  if (data[0] !== 0x1f || data[1] !== 0x8b || data[2] !== 8) {
    throw new SyncGzipError("不是 gzip/deflate 数据");
  }
  const flags = data[3] ?? 0;
  if ((flags & 0xe0) !== 0) throw new SyncGzipError("gzip 标志位非法");
  let position = 10;
  if ((flags & 4) !== 0) {
    const extraLength = (data[position] ?? 0) | ((data[position + 1] ?? 0) << 8);
    position += 2 + extraLength;
  }
  if ((flags & 8) !== 0) {
    while (position < data.length && data[position] !== 0) position += 1;
    position += 1;
  }
  if ((flags & 16) !== 0) {
    while (position < data.length && data[position] !== 0) position += 1;
    position += 1;
  }
  if ((flags & 2) !== 0) position += 2;
  if (position > data.length - 8) throw new SyncGzipError("gzip 头部损坏");

  const expectedCrc = readU32(data, data.length - 8);
  const expectedSize = readU32(data, data.length - 4);
  if (expectedSize > maxOutputBytes) {
    throw new SyncGzipError(
      `gzip 声明的输出 ${expectedSize} 字节超过上限 ${maxOutputBytes}`,
    );
  }

  const reader = new BitReader(data, position);
  const output = new OutputBuffer(maxOutputBytes);
  let final = false;
  while (!final) {
    final = reader.readBits(1) === 1;
    const blockType = reader.readBits(2);
    if (blockType === 0) {
      reader.alignToByte();
      const length = reader.readBits(16);
      const complement = reader.readBits(16);
      if (((length ^ 0xffff) & 0xffff) !== complement) {
        throw new SyncGzipError("deflate 存储块长度校验失败");
      }
      for (let index = 0; index < length; index += 1) {
        output.writeByte(reader.readAlignedByte());
      }
    } else if (blockType === 1) {
      const tables = getFixedTables();
      inflateBlock(reader, output, tables.literal, tables.distance);
    } else if (blockType === 2) {
      inflateDynamicBlock(reader, output);
    } else {
      throw new SyncGzipError("deflate 块类型非法");
    }
  }

  const result = output.view();
  if (result.length !== expectedSize) {
    throw new SyncGzipError(
      `gzip ISIZE 校验失败：声明 ${expectedSize}，实际 ${result.length}`,
    );
  }
  if (crc32(result) !== expectedCrc) {
    throw new SyncGzipError("gzip CRC32 校验失败");
  }
  return result;
}
