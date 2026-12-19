/**
 * MRP 模拟器 —— 畸形 `.mrp` / `.ext` 输入安全性与健壮性测试（不崩溃、不越界、有上限）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MrpFormatError,
  MrpLoadError,
  parseMrp,
} from "../packages/core/src/index.ts";
import { MrpSession } from "../packages/mrp/src/index.ts";
import { buildSyntheticPackage } from "../packages/mrp/test/pkg.ts";

const fixture = new Uint8Array(
  readFileSync(join(import.meta.dirname, "fixtures", "synthetic.mrp")),
);

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

describe("畸形 MRP 输入安全性", () => {
  it("随机字节只产生 MrpFormatError，不抛出未包装异常或挂起", () => {
    const random = createRandom(0x1234_5678);
    for (let round = 0; round < 160; round += 1) {
      const length = random() % 800;
      const bytes = new Uint8Array(length);
      for (let index = 0; index < length; index += 1) {
        bytes[index] = random() & 0xff;
      }
      try {
        const pkg = parseMrp(bytes);
        // 极小概率随机到合法 MRP 头；仍不得有越界条目
        expect(pkg.fileSize).toBeLessThanOrEqual(length);
      } catch (error) {
        expect(error).toBeInstanceOf(MrpFormatError);
        expect(String((error as Error).message).length).toBeLessThan(1000);
      }
    }
  });

  it("任意截断位置都抛出带类型的格式错误；任意字节翻转不崩溃", () => {
    for (const length of [0, 1, 4, 239, 240, 256, 300, fixture.length - 1]) {
      expect(() => parseMrp(fixture.slice(0, length))).toThrow(MrpFormatError);
    }
    const positions = [0, 3, 4, 8, 12, 0x54, 0xf0, 0xf4, 0xf8, fixture.length - 1];
    for (const position of positions) {
      const mutated = fixture.slice();
      mutated[position] = mutated[position]! ^ 0xff;
      try {
        const pkg = parseMrp(mutated);
        expect(pkg.fileSize).toBeLessThanOrEqual(mutated.length);
      } catch (error) {
        expect(error).toBeInstanceOf(MrpFormatError);
      }
    }
  });

  it("MrpSession.create 对随机字节拒绝且不崩溃", async () => {
    const random = createRandom(0xdead_beef);
    for (let round = 0; round < 20; round += 1) {
      const bytes = new Uint8Array(random() % 1024);
      for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = random() & 0xff;
      }
      await expect(MrpSession.create({ packageBytes: bytes })).rejects.toBeInstanceOf(
        MrpFormatError,
      );
    }
  });

  it("损坏的 gzip 条目抛出 MrpFormatError(BAD_GZIP)，不会解压越界", async () => {
    const bytes = buildSyntheticPackage([
      {
        name: "main.bin",
        data: new Uint8Array([0x1e, 0xff, 0x2f, 0xe1]), // bx lr
      },
    ]);
    const parsed = parseMrp(bytes);
    const entry = parsed.entries[0]!;
    bytes[entry.dataOffset + entry.dataSize - 5] ^= 0xff;
    const corrupted = parseMrp(bytes);
    await expect(corrupted.readEntry("main.bin")).rejects.toMatchObject({
      name: "MrpFormatError",
      code: "BAD_GZIP",
    });
  });

  it("畸形 .ext（短数据 / 错误魔数）被拒绝为 MrpLoadError，不加载进代码区", async () => {
    const packageBytes = buildSyntheticPackage([
      {
        name: "main.bin",
        data: new Uint8Array([0x1e, 0xff, 0x2f, 0xe1]), // bx lr
      },
      { name: "bad.ext", data: new Uint8Array([1, 2, 3]) },
    ]);
    await expect(
      MrpSession.create({ packageBytes }),
    ).rejects.toBeInstanceOf(MrpLoadError);

    const wrongMagic = buildSyntheticPackage([
      {
        name: "main.bin",
        data: new Uint8Array([0x1e, 0xff, 0x2f, 0xe1]),
      },
      {
        name: "bad.ext",
        data: new TextEncoder().encode("NOPE00XX"),
      },
    ]);
    await expect(
      MrpSession.create({ packageBytes: wrongMagic }),
    ).rejects.toMatchObject({ name: "MrpLoadError", code: "BAD_EXT_MAGIC" });
  });
});
