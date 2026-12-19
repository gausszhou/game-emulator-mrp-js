/**
 * MRP 模拟器 —— CRC32（IEEE 802.3）实现。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 用于 MRP 头部 CRC32 校验与合成样本生成。
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? (0xedb8_8320 ^ (value >>> 1)) >>> 0 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export interface Crc32ZeroRange {
  readonly start: number;
  readonly end: number;
}

/**
 * 计算字节数组的 CRC32。
 *
 * 若提供 `zeroRange`，计算时把该半开区间内的字节视为 0
 * （MRP 头部 CRC 就是先把 CRC 字段置零后对整个文件计算的）。
 */
export function crc32(data: Uint8Array, zeroRange?: Crc32ZeroRange): number {
  let crc = 0xffff_ffff;
  for (let index = 0; index < data.length; index += 1) {
    const zeroed =
      zeroRange !== undefined &&
      index >= zeroRange.start &&
      index < zeroRange.end;
    const byte = zeroed ? 0 : data[index]!;
    crc = (CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}
