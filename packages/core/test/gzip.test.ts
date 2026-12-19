/**
 * MRP 模拟器 —— gzip 流式解压测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectChunks,
  DEFAULT_GZIP_CHUNK_SIZE,
  gunzipBytes,
  gunzipStream,
  isGzipData,
} from "../src/index.ts";

function sampleBytes(length = 40_000): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 31 + (index >>> 8) * 7) & 0xff;
  }
  return bytes;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("gzip 流式解压", () => {
  it("识别 gzip 魔数", () => {
    expect(DEFAULT_GZIP_CHUNK_SIZE).toBe(16 * 1024);
    expect(isGzipData(new Uint8Array([0x1f, 0x8b, 0x08]))).toBe(true);
    expect(isGzipData(new Uint8Array([0x1f, 0x8b]))).toBe(true);
    expect(isGzipData(new Uint8Array([0x1f]))).toBe(false);
    expect(isGzipData(new Uint8Array([0x78, 0x9c]))).toBe(false);
    expect(isGzipData(new Uint8Array(0))).toBe(false);
  });

  it("分块流式解压结果与原始数据一致（多输出分块）", async () => {
    const original = sampleBytes(40_000);
    const compressed = new Uint8Array(gzipSync(original));
    const chunks: Uint8Array[] = [];
    for await (const chunk of gunzipStream(compressed, { chunkSize: 1024 })) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk instanceof Uint8Array && chunk.length > 0)).toBe(
      true,
    );
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    expect(total).toBe(original.length);
    const joined = await collectChunks(gunzipStream(compressed, { chunkSize: 1024 }));
    expect(Array.from(joined)).toEqual(Array.from(original));
    expect(await gunzipBytes(compressed)).toEqual(original);
  });

  it("拒绝非法 chunkSize 与缺失运行时能力", async () => {
    const compressed = new Uint8Array(gzipSync(new TextEncoder().encode("x")));
    await expect(collectChunks(gunzipStream(compressed, { chunkSize: 0 }))).rejects.toThrow(
      RangeError,
    );
    await expect(collectChunks(gunzipStream(compressed, { chunkSize: 1.5 }))).rejects.toThrow(
      RangeError,
    );
    await expect(collectChunks(gunzipStream(compressed, { chunkSize: -3 }))).rejects.toThrow(
      RangeError,
    );

    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "DecompressionStream");
    try {
      Object.defineProperty(globalThis, "DecompressionStream", {
        value: undefined,
        configurable: true,
      });
      await expect(
        collectChunks(gunzipStream(compressed)),
      ).rejects.toThrow(/DecompressionStream/);
    } finally {
      if (descriptor !== undefined) {
        Object.defineProperty(globalThis, "DecompressionStream", descriptor);
      }
    }
  });

  it("非法 gzip 流解压抛出错误", async () => {
    const bogus = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0xff, 0xff]);
    await expect(gunzipBytes(bogus)).rejects.toThrow();
    await expect(gunzipBytes(new Uint8Array([1, 2, 3]))).rejects.toThrow();
  });

  it("输出超过 maxOutputBytes 上限时中止解压（防 gzip 炸弹）", async () => {
    const compressed = new Uint8Array(gzipSync(new Uint8Array(4096)));
    await expect(
      collectChunks(gunzipStream(compressed, { maxOutputBytes: 1024 })),
    ).rejects.toThrow(/上限 1024 字节/);
    await expect(
      collectChunks(gunzipStream(compressed, { maxOutputBytes: 4096 })),
    ).resolves.toHaveLength(4096);
    await expect(
      collectChunks(gunzipStream(compressed, { maxOutputBytes: 0 })),
    ).rejects.toThrow(RangeError);
    await expect(
      collectChunks(gunzipStream(compressed, { maxOutputBytes: 1.5 })),
    ).rejects.toThrow(RangeError);
  });

  it("collectChunks 拼接多个分块并跳过空分块", async () => {
    const chunks = (async function* () {
      yield new Uint8Array([1, 2]);
      yield new Uint8Array(0);
      yield new Uint8Array([3, 4, 5]);
    })();
    expect(Array.from(await collectChunks(chunks))).toEqual([1, 2, 3, 4, 5]);
  });
});
