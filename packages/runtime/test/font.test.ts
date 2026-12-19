/**
 * MRP 模拟器 —— 位图字体与文字绘制测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { AbiBridge } from "@gausszhou/mrp-core";
import {
  BitmapFont,
  FontRenderer,
  validateGlyph,
  VgaFrameBuffer,
  type GlyphBitmap,
} from "../src/index.ts";

// 3x5 字母 A：顶部居中的像素三角形
const GLYPH_A: GlyphBitmap = {
  width: 3,
  height: 5,
  advance: 4,
  rows: [0b010, 0b101, 0b111, 0b101, 0b101],
};
// 1x2 简单字形 X
const GLYPH_X: GlyphBitmap = { width: 1, height: 2, advance: 2, rows: [1, 0] };

describe("字形校验与 BitmapFont", () => {
  it("从表 / Map / resolver / fallback 提供字形并缓存 resolver 结果", () => {
    const font = new BitmapFont({
      glyphs: { 65: GLYPH_A, 32: { width: 1, height: 1, advance: 2, rows: [0] } },
      lineHeight: 6,
    });
    expect(font.glyphFor(65)).toEqual(GLYPH_A);
    expect(font.glyphCount).toBe(2);
    expect(font.spaceAdvance).toBe(2);
    expect(font.lineHeight).toBe(6);
    expect(font.glyphFor(88)).toBeUndefined();
    expect(font.measureWidth("AA")).toBe(8);
    expect(font.measureWidth(" A")).toBe(6);
    expect(font.measureWidth("A\nAA", 2)).toBe(16);
    expect(font.measureWidth("A\nAA")).toBe(8);

    let resolverCalls = 0;
    const resolved = new BitmapFont({
      resolver: (codePoint) => {
        resolverCalls += 1;
        return codePoint === 88 ? GLYPH_X : undefined;
      },
      fallback: { width: 1, height: 1, advance: 1, rows: [1] },
      spaceAdvance: 1,
    });
    expect(resolved.glyphFor(88)).toEqual(GLYPH_X);
    expect(resolved.glyphFor(88)).toEqual(GLYPH_X);
    expect(resolverCalls).toBe(1);
    // 缺失码点缓存 null 后仍返回 fallback，且不重复调用 resolver
    expect(resolved.glyphFor(89)).toEqual({
      width: 1,
      height: 1,
      advance: 1,
      rows: [1],
    });
    expect(resolved.glyphFor(89)).toBeDefined();
    expect(resolverCalls).toBe(2);
    expect(resolved.lineHeight).toBe(8);
    resolved.registerGlyph(89, GLYPH_X);
    expect(resolved.glyphFor(89)).toEqual(GLYPH_X);
    expect(resolved.lineHeight).toBe(8);

    const fromMap = new BitmapFont({ glyphs: new Map([[65, GLYPH_A]]) });
    expect(fromMap.glyphFor(65)).toEqual(GLYPH_A);
    expect(fromMap.lineHeight).toBe(8);
    expect(fromMap.spaceAdvance).toBe(4);
  });

  it("非法字形与参数被拒绝", () => {
    expect(() => validateGlyph({ width: 0, height: 1, advance: 1, rows: [0] })).toThrow(
      RangeError,
    );
    expect(() => validateGlyph({ width: 1, height: 1, advance: -1, rows: [0] })).toThrow(
      RangeError,
    );
    expect(() => validateGlyph({ width: 2, height: 2, advance: 2, rows: [1] })).toThrow(
      RangeError,
    );
    expect(() => validateGlyph({ width: 2, height: 1, advance: 2, rows: [4] })).toThrow(
      RangeError,
    );
    expect(() =>
      validateGlyph({ width: 1, height: 1, advance: 1, rows: [-1] }),
    ).toThrow(RangeError);
    expect(() => validateGlyph(null as never)).toThrow(TypeError);
    expect(
      () => new BitmapFont({ glyphs: [[-1, GLYPH_A]] as never }),
    ).toThrow(RangeError);
    expect(() => new BitmapFont({ resolver: 1 as never })).toThrow(TypeError);
    expect(() => new BitmapFont({ lineHeight: 0 })).toThrow(RangeError);
    expect(() => new BitmapFont({ spaceAdvance: -1 })).toThrow(RangeError);
    expect(() => new FontRenderer({} as never)).toThrow(TypeError);
  });
});

describe("FontRenderer 绘制", () => {
  async function withFb<T>(
    width: number,
    height: number,
    fn: (fb: VgaFrameBuffer, bridge: AbiBridge) => T,
  ): Promise<T> {
    const bridge = await AbiBridge.create();
    try {
      return fn(new VgaFrameBuffer(bridge.cpu, { width, height }), bridge);
    } finally {
      bridge.close();
    }
  }

  it("在帧缓冲上绘制字形像素与缩放", async () => {
    await withFb(16, 12, (fb) => {
      const renderer = new FontRenderer(new BitmapFont({ glyphs: { 65: GLYPH_A }, lineHeight: 6 }));
      fb.clear(0);
      const result = renderer.drawText(fb, "A", 1, 1, 0xf800);
      expect(result).toEqual({
        width: 4,
        height: 6,
        glyphsDrawn: 1,
        missingGlyphs: 0,
        lines: 1,
      });
      // (2,1) 顶部中心；(1,2),(3,2)；(1,3),(2,3),(3,3)
      expect(fb.getPixel(2, 1)).toBe(0xf800);
      expect(fb.getPixel(1, 1)).toBe(0);
      expect(fb.getPixel(1, 2)).toBe(0xf800);
      expect(fb.getPixel(3, 2)).toBe(0xf800);
      expect(fb.getPixel(2, 3)).toBe(0xf800);
      expect(fb.getPixel(3, 4)).toBe(0xf800);
      expect(fb.getPixel(4, 1)).toBe(0);

      fb.clear(0);
      const scaled = renderer.drawText(fb, "A", 0, 0, 0x07e0, { scale: 2 });
      expect(scaled.width).toBe(8);
      expect(scaled.height).toBe(12);
      // 顶部中心列（列 1）缩放后对应像素块 (2..3, 0..1) 置色
      expect(fb.getPixel(2, 0)).toBe(0x07e0);
      expect(fb.getPixel(3, 1)).toBe(0x07e0);
      expect(fb.getPixel(1, 0)).toBe(0);
      expect(renderer.measure("A", { scale: 2 })).toEqual({ width: 8, height: 12, lines: 1 });
    });
  });

  it("多行、空格与缺失字形按约定推进", async () => {
    await withFb(24, 16, (fb) => {
      const renderer = new FontRenderer(
        new BitmapFont({ glyphs: { 65: GLYPH_A, 66: GLYPH_A }, lineHeight: 6, spaceAdvance: 2 }),
      );
      fb.clear(0);
      const result = renderer.drawText(fb, "A B\nA?", 0, 0, 0xffff);
      // 第一行：A(4) + 空格(2) + B(4) = 10；第二行：A(4) + 缺失?(2) = 6
      expect(result).toMatchObject({
        width: 10,
        height: 12,
        glyphsDrawn: 3,
        missingGlyphs: 1,
        lines: 2,
      });
      // 空格位置 (4..5,0..4) 无像素
      expect(fb.getPixel(4, 1)).toBe(0);
      expect(fb.getPixel(5, 3)).toBe(0);
      // B 从 x=6 开始，其顶部中心在 (8,1)
      expect(fb.getPixel(8, 1)).toBe(0xffff);
      // 第二行 A 从 y=6 开始，顶部中心在 (2,7)
      expect(fb.getPixel(2, 7)).toBe(0xffff);
      const measured = renderer.measure("A B\nA?");
      expect(measured).toEqual({ width: 10, height: 12, lines: 2 });
    });
  });

  it("resolver 注入的字形带缓存，非法坐标 / 缩放被拒绝", async () => {
    await withFb(8, 8, (fb) => {
      let calls = 0;
      const font = new BitmapFont({
        resolver: (codePoint) => {
          calls += 1;
          return codePoint === 88 ? GLYPH_X : undefined;
        },
        spaceAdvance: 1,
        lineHeight: 4,
      });
      const renderer = new FontRenderer(font);
      fb.clear(0);
      renderer.drawText(fb, "XX", 0, 0, 0x1111);
      expect(calls).toBe(1);
      expect(fb.getPixel(0, 0)).toBe(0x1111);
      expect(fb.getPixel(0, 1)).toBe(0);
      expect(fb.getPixel(2, 0)).toBe(0x1111);
      expect(() => renderer.drawText(fb, "X", 0.5, 0, 0)).toThrow(TypeError);
      expect(() => renderer.drawText(fb, "X", 0, 0, 0, { scale: 0 })).toThrow(RangeError);
      expect(() => renderer.measure("X", { scale: 1.5 })).toThrow(RangeError);
      expect(() => font.registerGlyph(-1, GLYPH_X)).toThrow(RangeError);
    });
  });
});
