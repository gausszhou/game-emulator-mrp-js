/**
 * MRP 模拟器 —— 同步 gzip / deflate 解压测试
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import { gunzipSync, isGzipData, SyncGzipError } from "../src/syncGzip.ts";

function gzip(text: string, level = 6): Uint8Array {
  return new Uint8Array(gzipSync(Buffer.from(text, "utf8"), { level }));
}

describe("sync gzip", () => {
  it("decodes stored, fixed and dynamic deflate blocks", () => {
    const text = "Mythroad ".repeat(2000);
    for (const level of [0, 1, 6, 9]) {
      const compressed = gzip(text, level);
      expect(isGzipData(compressed)).toBe(true);
      const output = gunzipSync(compressed);
      expect(new TextDecoder().decode(output)).toBe(text);
    }
  });

  it("decodes headers with optional fields", () => {
    const text = "optional header fields ".repeat(100);
    const compressed = gzip(text);
    // 在 gzip 头中注入 FEXTRA(FNAME/FCOMMENT 较复杂，这里只测 FEXTRA)
    const header = compressed.subarray(0, 10);
    const body = compressed.subarray(10);
    const extra = new Uint8Array([0x41, 0x42, 0x00, 0x43, 0x44, 0x45]);
    const out = new Uint8Array(10 + 2 + extra.length + body.length);
    out.set(header);
    out[3] = out[3]! | 4;
    out.set([extra.length, 0], 10);
    out.set(extra, 12);
    out.set(body, 12 + extra.length);
    expect(new TextDecoder().decode(gunzipSync(out))).toBe(text);
  });

  it("rejects bad CRC and oversized output", () => {
    const compressed = gzip("hello");
    const bad = compressed.slice();
    bad[bad.length - 8] ^= 0xff;
    expect(() => gunzipSync(bad)).toThrow(SyncGzipError);
    const big = new Uint8Array(0);
    expect(() => gunzipSync(big)).toThrow(SyncGzipError);
    expect(() => gunzipSync(compressed, { maxOutputBytes: 4 })).toThrow(/超过上限/);
  });
});
