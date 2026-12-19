/**
 * MRP 模拟器 —— 虚拟显存帧缓冲（RGB565）绘制。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 显存区（`0x0050_0000 - 0x005F_FFFF`，RW）中保存 RGB565 像素（每像素 2 字节，
 * 小端）。本类在 JS 侧维护一份 `Uint16Array` 镜像，绘制时修改镜像并记录
 * 脏矩形，`flush()` 把脏区按行写回 Guest 虚拟显存，Guest 立即可以读到。
 *
 * 坐标系原点在左上角，x 向右、y 向下；所有绘制操作按屏幕尺寸裁剪。
 */

import {
  FRAMEBUFFER_END,
  FRAMEBUFFER_SIZE,
  FRAMEBUFFER_START,
  type UnicornCpu,
} from "@gausszhou/mrp-core";

export const DEFAULT_SCREEN_WIDTH = 240;
export const DEFAULT_SCREEN_HEIGHT = 320;
export const RGB565_BYTES_PER_PIXEL = 2;

/** 当前 JS 运行平台是否为小端（Node / 浏览器均通常为小端）。 */
const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint16Array([0x1234]).buffer)[0] === 0x34;

export interface FrameBufferOptions {
  readonly width?: number;
  readonly height?: number;
  readonly baseAddress?: number;
}

export interface DirtyRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 把 8 位 R / G / B 打包为 RGB565 颜色。 */
export function packRgb565(red: number, green: number, blue: number): number {
  return (
    (((red & 0xff) >>> 3) << 11) |
    (((green & 0xff) >>> 2) << 5) |
    ((blue & 0xff) >>> 3)
  ) & 0xffff;
}

/** 把 RGB565 颜色拆成 8 位 R / G / B（高位复制低位以补满 8 位）。 */
export function unpackRgb565(color: number): {
  readonly red: number;
  readonly green: number;
  readonly blue: number;
} {
  const value = color & 0xffff;
  const red5 = (value >>> 11) & 0x1f;
  const green6 = (value >>> 5) & 0x3f;
  const blue5 = value & 0x1f;
  return {
    red: ((red5 << 3) | (red5 >>> 2)) & 0xff,
    green: ((green6 << 2) | (green6 >>> 4)) & 0xff,
    blue: ((blue5 << 3) | (blue5 >>> 2)) & 0xff,
  };
}

interface MutableDirtyRegion {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function assertInteger(value: number, label: string): void {
  if (!Number.isInteger(value)) {
    throw new TypeError(`${label} 必须是整数：${String(value)}`);
  }
}

function assertSize(value: number, label: string): void {
  assertInteger(value, label);
  if (value < 0) {
    throw new RangeError(`${label} 不能为负数：${value}`);
  }
}

export class VgaFrameBuffer {
  readonly cpu: UnicornCpu;
  readonly width: number;
  readonly height: number;
  readonly baseAddress: number;
  readonly byteLength: number;

  readonly #pixels: Uint16Array;
  /** 回写显存用复用缓冲（避免每次 flush 分配）；大小等于整屏字节数。 */
  readonly #transferBytes: Uint8Array;
  readonly #transferWords: Uint16Array | undefined;
  readonly #transferView: DataView;
  #dirty: MutableDirtyRegion | undefined;
  /** 自上次 takeCommittedRegion() 以来所有 flush() 提交区域的并集。 */
  #committed: MutableDirtyRegion | undefined;

  constructor(cpu: UnicornCpu, options: FrameBufferOptions = {}) {
    const width = options.width ?? DEFAULT_SCREEN_WIDTH;
    const height = options.height ?? DEFAULT_SCREEN_HEIGHT;
    const baseAddress = options.baseAddress ?? FRAMEBUFFER_START;
    if (!Number.isInteger(width) || width <= 0) {
      throw new RangeError(`屏幕宽度必须是正整数：${String(options.width)}`);
    }
    if (!Number.isInteger(height) || height <= 0) {
      throw new RangeError(`屏幕高度必须是正整数：${String(options.height)}`);
    }
    if (
      !Number.isInteger(baseAddress) ||
      baseAddress < FRAMEBUFFER_START ||
      baseAddress % RGB565_BYTES_PER_PIXEL !== 0
    ) {
      throw new RangeError(
        `显存基址必须是位于显存区内的偶数字节地址：${String(options.baseAddress)}`,
      );
    }
    const byteLength = width * height * RGB565_BYTES_PER_PIXEL;
    if (
      baseAddress + byteLength - 1 > FRAMEBUFFER_END ||
      byteLength > FRAMEBUFFER_SIZE
    ) {
      throw new RangeError(
        `屏幕尺寸 ${width}x${height}（${byteLength} 字节）超出显存区容量 ${FRAMEBUFFER_SIZE} 字节`,
      );
    }
    this.cpu = cpu;
    this.width = width;
    this.height = height;
    this.baseAddress = baseAddress;
    this.byteLength = byteLength;
    this.#pixels = new Uint16Array(width * height);
    this.#transferBytes = new Uint8Array(byteLength);
    this.#transferView = new DataView(this.#transferBytes.buffer);
    this.#transferWords = IS_LITTLE_ENDIAN
      ? new Uint16Array(this.#transferBytes.buffer)
      : undefined;
    this.refreshFromGuest();
  }

  /** 当前脏区（未 flush 的改动范围）；没有改动时为 `undefined`。 */
  get dirtyRegion(): DirtyRegion | undefined {
    const dirty = this.#dirty;
    if (dirty === undefined) return undefined;
    return {
      x: dirty.x0,
      y: dirty.y0,
      width: dirty.x1 - dirty.x0 + 1,
      height: dirty.y1 - dirty.y0 + 1,
    };
  }

  /** 读取 Guest 显存到本地镜像（丢弃未 flush 的本地改动）。 */
  refreshFromGuest(): void {
    const bytes = this.cpu.readMemory(this.baseAddress, this.byteLength);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pixels = this.#pixels;
    for (let index = 0; index < pixels.length; index += 1) {
      pixels[index] = view.getUint16(index * 2, true);
    }
    this.#dirty = undefined;
  }

  /** 用指定颜色填满整个屏幕并标记全屏脏区。 */
  clear(color: number): void {
    this.#pixels.fill(color & 0xffff);
    this.#markRect(0, 0, this.width, this.height);
  }

  /** 写单个像素；坐标越界时不修改并返回 `false`。 */
  setPixel(x: number, y: number, color: number): boolean {
    assertInteger(x, "x");
    assertInteger(y, "y");
    if (!this.#contains(x, y)) return false;
    this.#pixels[y * this.width + x] = color & 0xffff;
    this.#mark(x, y);
    return true;
  }

  /** 读取单个像素；坐标越界抛出 `RangeError`。 */
  getPixel(x: number, y: number): number {
    assertInteger(x, "x");
    assertInteger(y, "y");
    if (!this.#contains(x, y)) {
      throw new RangeError(`像素坐标越界：(${x}, ${y})`);
    }
    return this.#pixels[y * this.width + x]!;
  }

  /** Bresenham 画线（端点可越界，越界像素被裁剪）；返回实际绘制像素数。 */
  drawLine(x0: number, y0: number, x1: number, y1: number, color: number): number {
    assertInteger(x0, "x0");
    assertInteger(y0, "y0");
    assertInteger(x1, "x1");
    assertInteger(y1, "y1");
    let x = x0;
    let y = y0;
    const dx = Math.abs(x1 - x0);
    const sx = x0 < x1 ? 1 : -1;
    const dy = -Math.abs(y1 - y0);
    const sy = y0 < y1 ? 1 : -1;
    let error = dx + dy;
    let drawn = 0;
    for (;;) {
      if (this.#setPixelInternal(x, y, color)) drawn += 1;
      if (x === x1 && y === y1) break;
      const doubled = 2 * error;
      if (doubled >= dy) {
        error += dy;
        x += sx;
      }
      if (doubled <= dx) {
        error += dx;
        y += sy;
      }
    }
    return drawn;
  }

  /** 画矩形边框（宽 / 高为 0 时不做任何事）；返回绘制像素数。 */
  drawRect(x: number, y: number, width: number, height: number, color: number): number {
    assertInteger(x, "x");
    assertInteger(y, "y");
    assertSize(width, "width");
    assertSize(height, "height");
    if (width === 0 || height === 0) return 0;
    let drawn = 0;
    const fill = color & 0xffff;
    for (let column = x; column < x + width; column += 1) {
      if (this.#setPixelInternal(column, y, fill)) drawn += 1;
      if (height > 1 && this.#setPixelInternal(column, y + height - 1, fill)) {
        drawn += 1;
      }
    }
    for (let row = y + 1; row < y + height - 1; row += 1) {
      if (this.#setPixelInternal(x, row, fill)) drawn += 1;
      if (width > 1 && this.#setPixelInternal(x + width - 1, row, fill)) {
        drawn += 1;
      }
    }
    return drawn;
  }

  /** 填充矩形（按屏幕裁剪）；返回实际绘制像素数。 */
  fillRect(x: number, y: number, width: number, height: number, color: number): number {
    assertInteger(x, "x");
    assertInteger(y, "y");
    assertSize(width, "width");
    assertSize(height, "height");
    if (width === 0 || height === 0) return 0;
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const right = Math.min(this.width, x + width);
    const bottom = Math.min(this.height, y + height);
    if (left >= right || top >= bottom) return 0;
    const fill = color & 0xffff;
    for (let row = top; row < bottom; row += 1) {
      this.#pixels.fill(fill, row * this.width + left, row * this.width + right);
    }
    this.#markRect(left, top, right - left, bottom - top);
    return (right - left) * (bottom - top);
  }

  /**
   * 从 Guest 内存读取 RGB565 位图并拷贝到屏幕（按屏幕裁剪）。
   *
   * `sourceAddress` 指向 `width * height * 2` 字节的小端 RGB565 数据；
   * 返回实际绘制像素数。
   */
  drawBitmap(
    x: number,
    y: number,
    width: number,
    height: number,
    sourceAddress: number,
  ): number {
    assertInteger(sourceAddress, "sourceAddress");
    this.#assertBitmapSize(width, height);
    if (width === 0 || height === 0) return 0;
    if (sourceAddress < 0 || sourceAddress >= 0x1_0000_0000) {
      throw new RangeError(`位图源地址非法：${String(sourceAddress)}`);
    }
    const byteLength = width * height * RGB565_BYTES_PER_PIXEL;
    if (sourceAddress + byteLength > 0x1_0000_0000) {
      throw new RangeError("位图源地址区间越过 32 位地址空间");
    }
    const bytes = this.cpu.readMemory(sourceAddress, byteLength);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const source = new Uint16Array(width * height);
    for (let index = 0; index < source.length; index += 1) {
      source[index] = view.getUint16(index * 2, true);
    }
    return this.blitRgb565(x, y, width, height, source);
  }

  /** 把本地 RGB565 数组拷贝到屏幕（按屏幕裁剪）；返回绘制像素数。 */
  blitRgb565(
    x: number,
    y: number,
    width: number,
    height: number,
    source: Uint16Array | readonly number[],
  ): number {
    assertInteger(x, "x");
    assertInteger(y, "y");
    this.#assertBitmapSize(width, height);
    if (source.length < width * height) {
      throw new RangeError(
        `位图数据长度不足：需要 ${width * height} 像素，实际 ${source.length}`,
      );
    }
    if (width === 0 || height === 0) return 0;
    const screenLeft = Math.max(0, x);
    const screenTop = Math.max(0, y);
    const screenRight = Math.min(this.width, x + width);
    const screenBottom = Math.min(this.height, y + height);
    let drawn = 0;
    for (let row = screenTop; row < screenBottom; row += 1) {
      const sourceRow = row - y;
      for (let column = screenLeft; column < screenRight; column += 1) {
        const sourceColumn = column - x;
        this.#pixels[row * this.width + column] =
          (source[sourceRow * width + sourceColumn] ?? 0) & 0xffff;
        drawn += 1;
      }
    }
    if (drawn > 0) {
      this.#markRect(
        screenLeft,
        screenTop,
        screenRight - screenLeft,
        screenBottom - screenTop,
      );
    }
    return drawn;
  }

  /**
   * 把脏区写回 Guest 虚拟显存并清空脏区；返回刚刷新的区域（无脏区时 `undefined`）。
   *
   * 跨整个屏幕宽度时按连续字节一次写回，否则逐行写入。
   */
  flush(): DirtyRegion | undefined {
    const dirty = this.#dirty;
    if (dirty === undefined) return undefined;
    const { x0, y0, x1, y1 } = dirty;
    const region: DirtyRegion = {
      x: x0,
      y: y0,
      width: x1 - x0 + 1,
      height: y1 - y0 + 1,
    };
    const sliceWidth = region.width * RGB565_BYTES_PER_PIXEL;
    if (region.width === this.width) {
      const pixelCount = region.width * region.height;
      this.#copyPixelsToTransfer(y0 * this.width + x0, pixelCount, 0);
      this.cpu.writeMemory(
        this.baseAddress + (y0 * this.width + x0) * RGB565_BYTES_PER_PIXEL,
        this.#transferBytes.subarray(0, pixelCount * RGB565_BYTES_PER_PIXEL),
      );
    } else {
      for (let row = y0; row <= y1; row += 1) {
        this.#copyPixelsToTransfer(row * this.width + x0, region.width, 0);
        this.cpu.writeMemory(
          this.baseAddress + (row * this.width + x0) * RGB565_BYTES_PER_PIXEL,
          this.#transferBytes.subarray(0, sliceWidth),
        );
      }
    }
    this.#dirty = undefined;
    if (this.#committed === undefined) {
      this.#committed = { x0, y0, x1, y1 };
    } else {
      if (x0 < this.#committed.x0) this.#committed.x0 = x0;
      if (y0 < this.#committed.y0) this.#committed.y0 = y0;
      if (x1 > this.#committed.x1) this.#committed.x1 = x1;
      if (y1 > this.#committed.y1) this.#committed.y1 = y1;
    }
    return region;
  }

  /** 把连续像素复制到回写缓冲（小端平台走 Uint16Array，其它平台回退 DataView）。 */
  #copyPixelsToTransfer(
    startPixel: number,
    pixelCount: number,
    byteOffset: number,
  ): void {
    const words = this.#transferWords;
    if (words !== undefined) {
      const targetOffset = byteOffset >>> 1;
      if (pixelCount <= 64) {
        for (let index = 0; index < pixelCount; index += 1) {
          words[targetOffset + index] = this.#pixels[startPixel + index]!;
        }
      } else {
        words.set(
          this.#pixels.subarray(startPixel, startPixel + pixelCount),
          targetOffset,
        );
      }
      return;
    }
    for (let index = 0; index < pixelCount; index += 1) {
      this.#transferView.setUint16(
        byteOffset + index * RGB565_BYTES_PER_PIXEL,
        this.#pixels[startPixel + index]!,
        true,
      );
    }
  }

  /**
   * 取出并清空自上次调用以来由 `flush()` 提交过的区域并集。
   *
   * 绘制 API 每次调用后都会立即 `flush()` 以保证 Guest 立刻读到显存；宿主帧循环
   * 可用本方法汇总「这一帧内实际提交过的区域」用于上屏 / 诊断。
   */
  takeCommittedRegion(): DirtyRegion | undefined {
    const committed = this.#committed;
    if (committed === undefined) return undefined;
    this.#committed = undefined;
    return {
      x: committed.x0,
      y: committed.y0,
      width: committed.x1 - committed.x0 + 1,
      height: committed.y1 - committed.y0 + 1,
    };
  }

  /** 当前本地镜像的副本（RGB565，行优先）。 */
  snapshot(): Uint16Array {
    return new Uint16Array(this.#pixels);
  }

  /** 当前本地镜像的小端 RGB565 字节副本。 */
  snapshotBytes(): Uint8Array {
    const bytes = new Uint8Array(this.byteLength);
    const view = new DataView(bytes.buffer);
    for (let index = 0; index < this.#pixels.length; index += 1) {
      view.setUint16(index * 2, this.#pixels[index]!, true);
    }
    return bytes;
  }

  /** 把当前帧缓冲转换为 RGBA 像素（每像素 4 字节，A 恒为 255），供浏览器上屏。 */
  toRgba(): Uint8ClampedArray {
    const rgba = new Uint8ClampedArray(this.#pixels.length * 4);
    for (let index = 0; index < this.#pixels.length; index += 1) {
      const { red, green, blue } = unpackRgb565(this.#pixels[index]!);
      const offset = index * 4;
      rgba[offset] = red;
      rgba[offset + 1] = green;
      rgba[offset + 2] = blue;
      rgba[offset + 3] = 255;
    }
    return rgba;
  }

  #assertBitmapSize(width: number, height: number): void {
    assertSize(width, "width");
    assertSize(height, "height");
  }

  #contains(x: number, y: number): boolean {
    return x >= 0 && x < this.width && y >= 0 && y < this.height;
  }

  #setPixelInternal(x: number, y: number, color: number): boolean {
    if (!this.#contains(x, y)) return false;
    this.#pixels[y * this.width + x] = color & 0xffff;
    this.#mark(x, y);
    return true;
  }

  #mark(x: number, y: number): void {
    const dirty = this.#dirty;
    if (dirty === undefined) {
      this.#dirty = { x0: x, y0: y, x1: x, y1: y };
      return;
    }
    if (x < dirty.x0) dirty.x0 = x;
    if (x > dirty.x1) dirty.x1 = x;
    if (y < dirty.y0) dirty.y0 = y;
    if (y > dirty.y1) dirty.y1 = y;
  }

  #markRect(x: number, y: number, width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(this.width - 1, x + width - 1);
    const y1 = Math.min(this.height - 1, y + height - 1);
    if (x0 > x1 || y0 > y1) return;
    const dirty = this.#dirty;
    if (dirty === undefined) {
      this.#dirty = { x0, y0, x1, y1 };
      return;
    }
    if (x0 < dirty.x0) dirty.x0 = x0;
    if (y0 < dirty.y0) dirty.y0 = y0;
    if (x1 > dirty.x1) dirty.x1 = x1;
    if (y1 > dirty.y1) dirty.y1 = y1;
  }
}
