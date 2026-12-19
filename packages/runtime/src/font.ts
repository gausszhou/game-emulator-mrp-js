/**
 * MRP 模拟器 —— 位图字体与文字绘制（宿主注入字形数据）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 字形为 1bpp 行位图：`rows[row]` 的 bit `(width - 1 - column)` 对应
 * 第 `column` 列（MSB 在左）。字形可由字库表、宿主注入的 `GlyphResolver`
 * 或预渲染缓存提供；`BitmapFont` 会缓存 resolver 的结果（含缺失结果）。
 */

import type { VgaFrameBuffer } from "./framebuffer.ts";

export interface GlyphBitmap {
  /** 字形宽度（像素，正整数）。 */
  readonly width: number;
  /** 字形高度（像素，正整数）。 */
  readonly height: number;
  /** 绘制后光标前进量（像素，非负整数）。 */
  readonly advance: number;
  /** 每行一个位掩码，长度至少为 `height`；高位在左。 */
  readonly rows: readonly number[];
}

/** 宿主注入的字形查找函数；返回 `undefined` 表示缺失。 */
export type GlyphResolver = (codePoint: number) => GlyphBitmap | undefined;

export interface BitmapFontOptions {
  /** 直接提供的字形表（`Map` / 可迭代键值对，或 `{ [codePoint]: glyph }`）。 */
  readonly glyphs?:
    | Iterable<readonly [number, GlyphBitmap]>
    | Readonly<Record<number, GlyphBitmap>>;
  /** 按需字形解析器（结果会缓存）。 */
  readonly resolver?: GlyphResolver;
  /** 行高（像素，正整数）；默认取已提供字形的最大高度或回退字形的 8。 */
  readonly lineHeight?: number;
  /** 空格 / 缺失字形的默认前进量；默认取空格字形的 advance 或 4。 */
  readonly spaceAdvance?: number;
  /** 缺失非空白字符时使用的回退字形。 */
  readonly fallback?: GlyphBitmap;
}

/** 校验并返回字形；非法字形抛出 `TypeError` / `RangeError`。 */
export function validateGlyph(glyph: GlyphBitmap): GlyphBitmap {
  if (typeof glyph !== "object" || glyph === null) {
    throw new TypeError("字形必须是对象");
  }
  if (!Number.isInteger(glyph.width) || glyph.width <= 0) {
    throw new RangeError(`字形宽度必须是正整数：${String(glyph.width)}`);
  }
  if (!Number.isInteger(glyph.height) || glyph.height <= 0) {
    throw new RangeError(`字形高度必须是正整数：${String(glyph.height)}`);
  }
  if (!Number.isInteger(glyph.advance) || glyph.advance < 0) {
    throw new RangeError(`字形 advance 必须是非负整数：${String(glyph.advance)}`);
  }
  if (!Array.isArray(glyph.rows) || glyph.rows.length < glyph.height) {
    throw new RangeError(
      `字形 rows 至少需要 ${glyph.height} 行，实际 ${Array.isArray(glyph.rows) ? glyph.rows.length : "非数组"}`,
    );
  }
  const maxRow = glyph.width >= 32 ? 0xffff_ffff : (1 << glyph.width) - 1;
  for (let index = 0; index < glyph.height; index += 1) {
    const row = glyph.rows[index]!;
    if (!Number.isInteger(row) || row < 0 || row > maxRow) {
      throw new RangeError(
        `字形第 ${index} 行位掩码超出 ${glyph.width} 位宽度：${String(row)}`,
      );
    }
  }
  return {
    width: glyph.width,
    height: glyph.height,
    advance: glyph.advance,
    rows: glyph.rows.slice(0, glyph.height),
  };
}

function normalizeGlyphMap(
  input: NonNullable<BitmapFontOptions["glyphs"]>,
): Array<[number, GlyphBitmap]> {
  if (typeof input === "object" && input !== null && Symbol.iterator in input) {
    return [...(input as Iterable<readonly [number, GlyphBitmap]>)].map(
      ([codePoint, glyph]) => [codePoint, validateGlyph(glyph)],
    );
  }
  return Object.entries(input as Record<number, GlyphBitmap>).map(
    ([key, glyph]) => [Number(key), validateGlyph(glyph)] as [number, GlyphBitmap],
  );
}

function isWhitespace(codePoint: number): boolean {
  return codePoint === 0x20 || codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d;
}

export class BitmapFont {
  readonly lineHeight: number;
  readonly spaceAdvance: number;

  readonly #glyphs = new Map<number, GlyphBitmap>();
  readonly #cache = new Map<number, GlyphBitmap | null>();
  readonly #resolver: GlyphResolver | undefined;
  readonly #fallback: GlyphBitmap | undefined;

  constructor(options: BitmapFontOptions = {}) {
    if (options.glyphs !== undefined) {
      for (const [codePoint, glyph] of normalizeGlyphMap(options.glyphs)) {
        if (!Number.isInteger(codePoint) || codePoint < 0) {
          throw new RangeError(`字形码点必须是非负整数：${String(codePoint)}`);
        }
        this.#glyphs.set(codePoint, glyph);
      }
    }
    if (options.resolver !== undefined && typeof options.resolver !== "function") {
      throw new TypeError("resolver 必须是函数");
    }
    this.#resolver = options.resolver;
    this.#fallback =
      options.fallback === undefined ? undefined : validateGlyph(options.fallback);
    const defaultSpace =
      this.#glyphs.get(0x20)?.advance ?? options.spaceAdvance ?? 4;
    this.spaceAdvance = options.spaceAdvance ?? defaultSpace;
    if (!Number.isInteger(this.spaceAdvance) || this.spaceAdvance < 0) {
      throw new RangeError(
        `spaceAdvance 必须是非负整数：${String(options.spaceAdvance)}`,
      );
    }
    const maxGlyphHeight = Math.max(
      0,
      ...[...this.#glyphs.values()].map((glyph) => glyph.height),
    );
    this.lineHeight =
      options.lineHeight ?? Math.max(maxGlyphHeight, this.#fallback?.height ?? 0, 8);
    if (!Number.isInteger(this.lineHeight) || this.lineHeight <= 0) {
      throw new RangeError(
        `lineHeight 必须是正整数：${String(options.lineHeight)}`,
      );
    }
  }

  /** 直接提供的字形数量（不含 resolver 缓存）。 */
  get glyphCount(): number {
    return this.#glyphs.size;
  }

  /** 注册 / 覆盖单个码点字形并清理该码点缓存。 */
  registerGlyph(codePoint: number, glyph: GlyphBitmap): void {
    if (!Number.isInteger(codePoint) || codePoint < 0) {
      throw new RangeError(`字形码点必须是非负整数：${String(codePoint)}`);
    }
    this.#glyphs.set(codePoint, validateGlyph(glyph));
    this.#cache.delete(codePoint);
  }

  /** 查找字形：直供表 → resolver（缓存）→ fallback；缺失返回 `undefined`。 */
  glyphFor(codePoint: number): GlyphBitmap | undefined {
    const direct = this.#glyphs.get(codePoint);
    if (direct !== undefined) return direct;
    if (this.#cache.has(codePoint)) {
      const cached = this.#cache.get(codePoint);
      return cached === null || cached === undefined ? this.#fallback : cached;
    }
    if (this.#resolver !== undefined) {
      const resolved = this.#resolver(codePoint);
      if (resolved !== undefined) {
        const validated = validateGlyph(resolved);
        this.#cache.set(codePoint, validated);
        return validated;
      }
      this.#cache.set(codePoint, null);
    }
    return this.#fallback;
  }

  /** 估算文本宽度（像素），支持 `\n` 多行并取最宽一行。 */
  measureWidth(text: string, scale = 1): number {
    assertScale(scale);
    let widest = 0;
    for (const line of splitLines(text)) {
      let width = 0;
      for (const character of line) {
        const codePoint = character.codePointAt(0)!;
        const glyph = isWhitespace(codePoint)
          ? undefined
          : this.glyphFor(codePoint);
        width += (glyph?.advance ?? this.spaceAdvance) * scale;
      }
      if (width > widest) widest = width;
    }
    return widest;
  }
}

export interface TextRenderOptions {
  /** 整数缩放倍数，默认 1。 */
  readonly scale?: number;
}

export interface TextRenderResult {
  /** 实际内容宽度（像素，最大行宽）。 */
  readonly width: number;
  /** 实际内容高度（`行数 * lineHeight * scale`）。 */
  readonly height: number;
  readonly glyphsDrawn: number;
  /** 缺失且非空白的字符数。 */
  readonly missingGlyphs: number;
  readonly lines: number;
}

function assertScale(scale: number): void {
  if (!Number.isInteger(scale) || scale <= 0) {
    throw new RangeError(`scale 必须是正整数：${String(scale)}`);
  }
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

export class FontRenderer {
  readonly font: BitmapFont;

  constructor(font: BitmapFont) {
    if (!(font instanceof BitmapFont)) {
      throw new TypeError("FontRenderer 需要 BitmapFont 实例");
    }
    this.font = font;
  }

  /** 测量文本尺寸（像素）。 */
  measure(
    text: string,
    options: TextRenderOptions = {},
  ): { readonly width: number; readonly height: number; readonly lines: number } {
    const scale = options.scale ?? 1;
    assertScale(scale);
    const lines = splitLines(text);
    return {
      width: this.font.measureWidth(text, scale),
      height: lines.length * this.font.lineHeight * scale,
      lines: lines.length,
    };
  }

  /**
   * 在帧缓冲上绘制文本（不自动 flush；调用方绘制完成后 flush 到显存）。
   *
   * 字体缺失的空白字符仅按 `spaceAdvance` 前进；缺失的非空白字符使用
   * fallback 字形（若有）或按 `spaceAdvance` 前进，并计入 `missingGlyphs`。
   */
  drawText(
    framebuffer: VgaFrameBuffer,
    text: string,
    x: number,
    y: number,
    color: number,
    options: TextRenderOptions = {},
  ): TextRenderResult {
    const scale = options.scale ?? 1;
    assertScale(scale);
    if (!Number.isInteger(x) || !Number.isInteger(y)) {
      throw new TypeError(`文本坐标必须是整数：(${String(x)}, ${String(y)})`);
    }
    const lines = splitLines(text);
    let glyphsDrawn = 0;
    let missingGlyphs = 0;
    let widest = 0;
    const lineHeight = this.font.lineHeight * scale;
    lines.forEach((line, lineIndex) => {
      const baseY = y + lineIndex * lineHeight;
      let cursorX = x;
      for (const character of line) {
        const codePoint = character.codePointAt(0)!;
        const glyph = isWhitespace(codePoint)
          ? undefined
          : this.font.glyphFor(codePoint);
        if (glyph === undefined) {
          if (!isWhitespace(codePoint)) missingGlyphs += 1;
          cursorX += this.font.spaceAdvance * scale;
          continue;
        }
        for (let row = 0; row < glyph.height; row += 1) {
          const bits = glyph.rows[row]!;
          if (bits === 0) continue;
          for (let column = 0; column < glyph.width; column += 1) {
            const mask = 1 << (glyph.width - 1 - column);
            if ((bits & mask) === 0) continue;
            const pixelX = cursorX + column * scale;
            const pixelY = baseY + row * scale;
            if (scale === 1) {
              framebuffer.setPixel(pixelX, pixelY, color);
            } else {
              for (let dy = 0; dy < scale; dy += 1) {
                for (let dx = 0; dx < scale; dx += 1) {
                  framebuffer.setPixel(pixelX + dx, pixelY + dy, color);
                }
              }
            }
          }
        }
        glyphsDrawn += 1;
        cursorX += glyph.advance * scale;
      }
      widest = Math.max(widest, cursorX - x);
    });
    return {
      width: widest,
      height: lines.length * lineHeight,
      glyphsDrawn,
      missingGlyphs,
      lines: lines.length,
    };
  }
}
