/*
 * MRP 模拟器 —— 真实 `.ext` ABI 的 MD5（表槽 113/114/115）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `md5_state_t` 的布局与 Mythroad SDK 的 `include/md5.h` 一致（88 字节）：
 * count[2]（位计数，低字在前）+ abcd[4] + buf[64]。槽 113/114/115 直接
 * 以 Guest 内存中的这个结构为上下文。
 */

export const MD5_STATE_SIZE = 88;

const COUNT0_OFFSET = 0;
const COUNT1_OFFSET = 4;
const ABCD_OFFSET = 8;
const BUF_OFFSET = 24;

const K = new Uint32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a,
  0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
  0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340,
  0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8,
  0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
  0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
  0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92,
  0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
  0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

const SHIFT = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);

function viewOf(state: Uint8Array): DataView {
  return new DataView(state.buffer, state.byteOffset, state.byteLength);
}

function processBlock(state: Uint8Array, block: Uint8Array): void {
  const stateView = viewOf(state);
  const blockView = new DataView(block.buffer, block.byteOffset, 64);
  const words = new Uint32Array(16);
  for (let index = 0; index < 16; index += 1) {
    words[index] = blockView.getUint32(index * 4, true);
  }

  let a = stateView.getUint32(ABCD_OFFSET, true);
  let b = stateView.getUint32(ABCD_OFFSET + 4, true);
  let c = stateView.getUint32(ABCD_OFFSET + 8, true);
  let d = stateView.getUint32(ABCD_OFFSET + 12, true);
  const originalA = a;
  const originalB = b;
  const originalC = c;
  const originalD = d;

  for (let round = 0; round < 64; round += 1) {
    let f: number;
    let wordIndex: number;
    if (round < 16) {
      f = (b & c) | (~b & d);
      wordIndex = round;
    } else if (round < 32) {
      f = (d & b) | (~d & c);
      wordIndex = (5 * round + 1) & 15;
    } else if (round < 48) {
      f = b ^ c ^ d;
      wordIndex = (3 * round + 5) & 15;
    } else {
      f = c ^ (b | ~d);
      wordIndex = (7 * round) & 15;
    }
    const sum = (a + f + (K[round] ?? 0) + (words[wordIndex] ?? 0)) >>> 0;
    const shift = SHIFT[round] ?? 0;
    const rotated = ((sum << shift) | (sum >>> (32 - shift))) >>> 0;
    a = d;
    d = c;
    c = b;
    b = (b + rotated) >>> 0;
  }

  stateView.setUint32(ABCD_OFFSET, (originalA + a) >>> 0, true);
  stateView.setUint32(ABCD_OFFSET + 4, (originalB + b) >>> 0, true);
  stateView.setUint32(ABCD_OFFSET + 8, (originalC + c) >>> 0, true);
  stateView.setUint32(ABCD_OFFSET + 12, (originalD + d) >>> 0, true);
}

/** 初始化 `md5_state_t`（88 字节）。 */
export function md5Init(state: Uint8Array): void {
  if (state.length < MD5_STATE_SIZE) {
    throw new RangeError(`MD5 上下文至少需要 ${MD5_STATE_SIZE} 字节`);
  }
  const view = viewOf(state);
  view.setUint32(COUNT0_OFFSET, 0, true);
  view.setUint32(COUNT1_OFFSET, 0, true);
  view.setUint32(ABCD_OFFSET, 0x67452301, true);
  view.setUint32(ABCD_OFFSET + 4, 0xefcdab89, true);
  view.setUint32(ABCD_OFFSET + 8, 0x98badcfe, true);
  view.setUint32(ABCD_OFFSET + 12, 0x10325476, true);
  state.fill(0, BUF_OFFSET, BUF_OFFSET + 64);
}

/** 追加数据；`state` 是 Guest 中的 `md5_state_t` 副本。 */
export function md5Append(state: Uint8Array, data: Uint8Array): void {
  if (data.length === 0) return;
  const view = viewOf(state);
  const previousCount0 = view.getUint32(COUNT0_OFFSET, true);
  const offset = (previousCount0 >>> 3) & 63;
  const bitCount = (data.length << 3) >>> 0;
  let count1 = (view.getUint32(COUNT1_OFFSET, true) + (data.length >>> 29)) >>> 0;
  const count0 = (previousCount0 + bitCount) >>> 0;
  if (count0 < bitCount) count1 = (count1 + 1) >>> 0;
  view.setUint32(COUNT0_OFFSET, count0, true);
  view.setUint32(COUNT1_OFFSET, count1, true);

  let sourceOffset = 0;
  let remaining = data.length;
  if (offset !== 0) {
    const copy = Math.min(64 - offset, remaining);
    state.set(data.subarray(0, copy), BUF_OFFSET + offset);
    if (offset + copy < 64) return;
    processBlock(state, state.subarray(BUF_OFFSET, BUF_OFFSET + 64));
    sourceOffset += copy;
    remaining -= copy;
  }
  while (remaining >= 64) {
    processBlock(state, data.subarray(sourceOffset, sourceOffset + 64));
    sourceOffset += 64;
    remaining -= 64;
  }
  if (remaining > 0) {
    state.set(data.subarray(sourceOffset, sourceOffset + remaining), BUF_OFFSET);
  }
}

/** 完成摘要，返回 16 字节 MD5；Guest 上下文也会更新到最终 abcd。 */
export function md5Finish(state: Uint8Array): Uint8Array {
  const view = viewOf(state);
  const originalCount0 = view.getUint32(COUNT0_OFFSET, true);
  const originalCount1 = view.getUint32(COUNT1_OFFSET, true);
  const padLength = ((55 - ((originalCount0 >>> 3) & 63)) & 63) + 1;
  const padding = new Uint8Array(64);
  padding[0] = 0x80;
  md5Append(state, padding.subarray(0, padLength));
  const length = new Uint8Array(8);
  const lengthView = new DataView(length.buffer);
  lengthView.setUint32(0, originalCount0, true);
  lengthView.setUint32(4, originalCount1, true);
  md5Append(state, length);
  const digest = new Uint8Array(16);
  const digestView = new DataView(digest.buffer);
  for (let index = 0; index < 4; index += 1) {
    digestView.setUint32(index * 4, view.getUint32(ABCD_OFFSET + index * 4, true), true);
  }
  return digest;
}
