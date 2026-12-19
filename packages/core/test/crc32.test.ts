/**
 * MRP 模拟器 —— CRC32 测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { crc32 } from "../src/index.ts";

const textBytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("CRC32（IEEE 802.3）", () => {
  it("匹配标准测试向量", () => {
    expect(crc32(textBytes("123456789"))).toBe(0xcbf4_3926);
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32(textBytes("a"))).toBe(0xe8b7_be43);
  });

  it("zeroRange 把指定半开区间视为 0", () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    const expected = crc32(new Uint8Array([1, 0, 0, 4, 5]));
    expect(crc32(data, { start: 1, end: 3 })).toBe(expected);
    expect(crc32(data, { start: 0, end: 5 })).toBe(crc32(new Uint8Array(5)));
    expect(crc32(data, { start: 4, end: 4 })).toBe(crc32(data));
  });
});
