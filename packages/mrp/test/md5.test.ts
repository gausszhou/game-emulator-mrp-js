/**
 * MRP 模拟器 —— MD5 状态与 RFC 1321 测试向量
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MD5_STATE_SIZE, md5Append, md5Finish, md5Init } from "../src/md5.ts";

function digest(data: Uint8Array, chunkSize = data.length): string {
  const state = new Uint8Array(MD5_STATE_SIZE);
  md5Init(state);
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    md5Append(state, data.subarray(offset, offset + chunkSize));
  }
  return Buffer.from(md5Finish(state)).toString("hex");
}

function expected(data: Uint8Array): string {
  return createHash("md5").update(data).digest("hex");
}

describe("MD5 state", () => {
  it("matches RFC 1321 test vectors", () => {
    const vectors = [
      "",
      "a",
      "abc",
      "message digest",
      "abcdefghijklmnopqrstuvwxyz",
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
    ];
    for (const text of vectors) {
      const data = new TextEncoder().encode(text);
      expect(digest(data)).toBe(expected(data));
    }
  });

  it("handles arbitrary chunk boundaries and 64-byte blocks", () => {
    const data = new Uint8Array(1000);
    for (let index = 0; index < data.length; index += 1) data[index] = (index * 37) & 0xff;
    for (const chunk of [1, 7, 63, 64, 65, 127, 512]) {
      expect(digest(data, chunk)).toBe(expected(data));
    }
  });
});
