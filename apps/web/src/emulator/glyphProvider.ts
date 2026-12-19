/**
 * MRP 模拟器 —— Web 宿主：用浏览器字体为真实 ABI 生成 16x16 点阵字形。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 商业 MRP 包通常不携带固件的 `system/gb16.uc2` 字库；真实 `.ext` 的
 * `mr_getCharBitmap` / `DrawText` 需要宿主提供字形。这里在 Worker 中用
 * OffscreenCanvas 按需光栅化字符并缓存为 1bpp 点阵；没有 OffscreenCanvas
 *（例如 Node 测试）时返回 undefined，真实 ABI 会回退到包内字库或零位图。
 */

import type { RealExtGlyphProvider } from "@gausszhou/mrp";

const GLYPH_HEIGHT = 16;
const GLYPH_DATA_BYTES = 32;

function createGlyphCanvas(): OffscreenCanvasRenderingContext2D | undefined {
  if (typeof OffscreenCanvas === "undefined") return undefined;
  const canvas = new OffscreenCanvas(16, GLYPH_HEIGHT);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (context === null) return undefined;
  return context;
}

export function createCanvasGlyphProvider(): RealExtGlyphProvider | undefined {
  const context = createGlyphCanvas();
  if (context === undefined) return undefined;
  const cache = new Map<
    number,
    { readonly width: number; readonly height: number; readonly data: Uint8Array }
  >();
  return (character) => {
    const cached = cache.get(character);
    if (cached !== undefined) return cached;
    const width = character < 0x80 ? 8 : 16;
    const bytesPerRow = width >> 3;
    const data = new Uint8Array(GLYPH_DATA_BYTES);
    try {
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, 16, GLYPH_HEIGHT);
      context.fillStyle = "#000";
      context.textAlign = "left";
      context.textBaseline = "top";
      if (width === 8) {
        // 把 14px 等宽字体横向压到 8 像素，保持 Mythroad 的 8x16 约定。
        context.setTransform(0.55, 0, 0, 1, 0, 0);
        context.font =
          'bold 14px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        context.fillText(String.fromCodePoint(character), 0, 1);
      } else {
        context.font =
          '16px "Noto Sans CJK SC", "Microsoft YaHei", "PingFang SC", "WenQuanYi Micro Hei", sans-serif';
        context.fillText(String.fromCodePoint(character), 0, 0);
      }
      const pixels = context.getImageData(0, 0, width, GLYPH_HEIGHT).data;
      for (let row = 0; row < GLYPH_HEIGHT; row += 1) {
        for (let column = 0; column < width; column += 1) {
          const alpha = pixels[(row * width + column) * 4 + 3] ?? 0;
          if (alpha >= 80) {
            data[row * bytesPerRow + (column >> 3)] |= 0x80 >> (column & 7);
          }
        }
      }
    } catch {
      // 字体或画布不可用时保留零位图，不影响真实扩展继续执行。
    }
    const glyph = { width, height: GLYPH_HEIGHT, data };
    cache.set(character, glyph);
    return glyph;
  };
}
