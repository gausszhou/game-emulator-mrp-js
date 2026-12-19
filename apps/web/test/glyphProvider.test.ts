/**
 * MRP 模拟器 —— Web 宿主：浏览器字形提供者测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createCanvasGlyphProvider } from "../src/emulator/glyphProvider.ts";

class FakeCanvasContext {
  fillStyle = "";
  textAlign = "";
  textBaseline = "";
  font = "";

  setTransform(): void {}
  clearRect(): void {}
  fillText(): void {}

  getImageData(
    _x: number,
    _y: number,
    width: number,
    height: number,
  ): { readonly data: Uint8ClampedArray } {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let index = 3; index < data.length; index += 4) {
      data[index] = 255;
    }
    return { data };
  }
}

class FakeOffscreenCanvas {
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  getContext(): FakeCanvasContext {
    return new FakeCanvasContext();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createCanvasGlyphProvider", () => {
  it("把浏览器字体位图转换为 8x16 / 16x16 的 1bpp 点阵并缓存", () => {
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
    const provider = createCanvasGlyphProvider();
    expect(provider).toBeDefined();

    const ascii = provider!(0x41);
    expect(ascii).toMatchObject({ width: 8, height: 16 });
    expect(ascii?.data).toHaveLength(32);
    expect([...ascii!.data.subarray(0, 16)]).toEqual(Array(16).fill(0xff));
    expect([...ascii!.data.subarray(16)]).toEqual(Array(16).fill(0));

    const cjk = provider!(0x5f00);
    expect(cjk).toMatchObject({ width: 16, height: 16 });
    expect([...cjk!.data]).toEqual(Array(32).fill(0xff));

    expect(provider!(0x41)).toBe(ascii);
  });
});
