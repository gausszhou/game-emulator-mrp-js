/**
 * MRP 模拟器 —— 虚拟显存帧缓冲绘制与 golden 像素测试（阶段 4）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  AbiBridge,
  crc32,
  FRAMEBUFFER_SIZE,
  FRAMEBUFFER_START,
  HEAP_START,
} from "@gausszhou/mrp-core";
import {
  DEFAULT_SCREEN_HEIGHT,
  DEFAULT_SCREEN_WIDTH,
  packRgb565,
  unpackRgb565,
  VgaFrameBuffer,
} from "../src/index.ts";

const openBridges: AbiBridge[] = [];

async function withFrameBuffer<T>(
  options: { width?: number; height?: number; baseAddress?: number } | undefined,
  fn: (fb: VgaFrameBuffer, bridge: AbiBridge) => T,
): Promise<T> {
  const bridge = await AbiBridge.create();
  openBridges.push(bridge);
  try {
    const fb = new VgaFrameBuffer(bridge.cpu, options);
    return fn(fb, bridge);
  } finally {
    bridge.close();
    openBridges.pop();
  }
}

afterEach(() => {
  for (const bridge of openBridges.splice(0)) {
    if (!bridge.closed) bridge.close();
  }
});

describe("RGB565 颜色工具", () => {
  it("打包 / 拆包与 8 位扩展", () => {
    expect(packRgb565(255, 0, 0)).toBe(0xf800);
    expect(packRgb565(0, 255, 0)).toBe(0x07e0);
    expect(packRgb565(0, 0, 255)).toBe(0x001f);
    expect(packRgb565(255, 255, 255)).toBe(0xffff);
    expect(packRgb565(0, 0, 0)).toBe(0x0000);
    expect(unpackRgb565(0xf800)).toEqual({ red: 255, green: 0, blue: 0 });
    expect(unpackRgb565(0x07e0)).toEqual({ red: 0, green: 255, blue: 0 });
    expect(unpackRgb565(0x001f)).toEqual({ red: 0, green: 0, blue: 255 });
    expect(unpackRgb565(0xffff)).toEqual({ red: 255, green: 255, blue: 255 });
    expect(unpackRgb565(0x0000)).toEqual({ red: 0, green: 0, blue: 0 });
  });
});

describe("帧缓冲基本绘制", () => {
  it("清屏、单点、越界裁剪与 getPixel 校验", async () => {
    await withFrameBuffer({ width: 8, height: 6 }, (fb) => {
      expect(fb.width).toBe(8);
      expect(fb.height).toBe(6);
      expect(fb.baseAddress).toBe(FRAMEBUFFER_START);
      expect(fb.byteLength).toBe(8 * 6 * 2);
      expect(fb.dirtyRegion).toBeUndefined();

      fb.clear(0x1234);
      expect(fb.dirtyRegion).toEqual({ x: 0, y: 0, width: 8, height: 6 });
      expect(fb.getPixel(0, 0)).toBe(0x1234);
      expect(fb.getPixel(7, 5)).toBe(0x1234);
      expect(fb.setPixel(2, 3, 0xabcd)).toBe(true);
      expect(fb.getPixel(2, 3)).toBe(0xabcd);
      expect(fb.setPixel(-1, 0, 1)).toBe(false);
      expect(fb.setPixel(8, 0, 1)).toBe(false);
      expect(fb.setPixel(0, 6, 1)).toBe(false);
      expect(() => fb.getPixel(8, 0)).toThrow(RangeError);
      expect(() => fb.getPixel(0, -1)).toThrow(RangeError);
      expect(() => fb.setPixel(1.5, 0, 0)).toThrow(TypeError);
      expect(() => fb.setPixel("1" as never, 0, 0)).toThrow(TypeError);
    });
  });

  it("画线、矩形、填充与裁剪", async () => {
    await withFrameBuffer({ width: 10, height: 10 }, (fb) => {
      fb.clear(0);
      expect(fb.drawLine(0, 0, 4, 0, 0x1111)).toBe(5);
      for (let x = 0; x <= 4; x += 1) expect(fb.getPixel(x, 0)).toBe(0x1111);
      expect(fb.drawLine(9, 1, 9, 9, 0x2222)).toBe(9);
      expect(fb.getPixel(9, 9)).toBe(0x2222);
      expect(fb.drawLine(0, 9, 9, 0, 0x3333)).toBe(10);
      expect(fb.getPixel(0, 9)).toBe(0x3333);
      expect(fb.getPixel(4, 5)).toBe(0x3333);
      expect(fb.getPixel(9, 0)).toBe(0x3333);
      // 越界端点只绘制屏幕内的像素
      expect(fb.drawLine(-5, 5, 20, 5, 0x4444)).toBe(10);
      for (let x = 0; x < 10; x += 1) expect(fb.getPixel(x, 5)).toBe(0x4444);

      fb.clear(0);
      expect(fb.drawRect(1, 1, 4, 3, 0x5555)).toBe(10);
      expect(fb.getPixel(1, 1)).toBe(0x5555);
      expect(fb.getPixel(4, 1)).toBe(0x5555);
      expect(fb.getPixel(1, 3)).toBe(0x5555);
      expect(fb.getPixel(4, 3)).toBe(0x5555);
      expect(fb.getPixel(2, 2)).toBe(0);
      expect(fb.drawRect(0, 0, 1, 1, 0x7777)).toBe(1);
      expect(fb.drawRect(0, 0, 0, 5, 0x1)).toBe(0);
      expect(() => fb.drawRect(0, 0, -1, 1, 0)).toThrow(RangeError);
      expect(() => fb.fillRect(0, 0, 1.5, 1, 0)).toThrow(TypeError);

      fb.clear(0);
      expect(fb.fillRect(-2, -3, 5, 6, 0x6666)).toBe(3 * 3);
      expect(fb.getPixel(0, 0)).toBe(0x6666);
      expect(fb.getPixel(2, 2)).toBe(0x6666);
      expect(fb.getPixel(3, 3)).toBe(0);
      expect(fb.fillRect(20, 20, 5, 5, 0x1)).toBe(0);
      expect(fb.dirtyRegion).toBeDefined();
    });
  });

  it("位图拷贝（Guest 内存）与越界裁剪", async () => {
    await withFrameBuffer({ width: 8, height: 8 }, (fb, bridge) => {
      fb.clear(0);
      const source = new Uint8Array(3 * 2 * 2);
      const view = new DataView(source.buffer);
      for (let index = 0; index < 6; index += 1) {
        view.setUint16(index * 2, 0x1000 + index, true);
      }
      bridge.cpu.writeMemory(HEAP_START, source);
      expect(fb.drawBitmap(6, 6, 3, 2, HEAP_START)).toBe(2 * 2);
      expect(fb.getPixel(6, 6)).toBe(0x1000);
      expect(fb.getPixel(7, 6)).toBe(0x1001);
      expect(fb.getPixel(6, 7)).toBe(0x1003);
      expect(fb.getPixel(7, 7)).toBe(0x1004);
      expect(() => fb.getPixel(8, 8)).toThrow(RangeError);
      expect(fb.drawBitmap(0, 0, 0, 0, HEAP_START)).toBe(0);
      expect(() => fb.drawBitmap(0, 0, -1, 2, HEAP_START)).toThrow(RangeError);
      expect(() => fb.blitRgb565(0, 0, 2, 2, new Uint16Array(3))).toThrow(RangeError);
      // 未映射源地址抛出底层读取错误
      expect(() => fb.drawBitmap(0, 0, 2, 2, 0)).toThrow();
      fb.flush();
      expect(fb.dirtyRegion).toBeUndefined();
    });
  });
});

describe("帧缓冲与 Guest 显存同步", () => {
  it("flush 将脏区按小端 RGB565 写回 Guest 内存并清空脏区", async () => {
    await withFrameBuffer({ width: 4, height: 3 }, (fb, bridge) => {
      fb.clear(0x0001);
      fb.setPixel(1, 1, 0xbeef);
      const region = fb.flush();
      expect(region).toEqual({ x: 0, y: 0, width: 4, height: 3 });
      expect(fb.dirtyRegion).toBeUndefined();
      expect(fb.flush()).toBeUndefined();
      expect(fb.takeCommittedRegion()).toEqual({
        x: 0,
        y: 0,
        width: 4,
        height: 3,
      });
      expect(fb.takeCommittedRegion()).toBeUndefined();

      const memory = bridge.cpu.readMemory(fb.baseAddress, fb.byteLength);
      const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
      expect(view.getUint16((1 * 4 + 1) * 2, true)).toBe(0xbeef);
      expect(view.getUint16(0, true)).toBe(0x0001);
      // 小端字节序
      expect(memory[(1 * 4 + 1) * 2]).toBe(0xef);
      expect(memory[(1 * 4 + 1) * 2 + 1]).toBe(0xbe);
    });
  });

  it("局部脏区逐行写回；refreshFromGuest 重新同步", async () => {
    await withFrameBuffer({ width: 6, height: 4 }, (fb, bridge) => {
      fb.clear(0x1111);
      fb.flush();
      fb.fillRect(2, 1, 2, 2, 0x2222);
      expect(fb.dirtyRegion).toEqual({ x: 2, y: 1, width: 2, height: 2 });
      expect(fb.flush()).toEqual({ x: 2, y: 1, width: 2, height: 2 });
      const view = new DataView(
        bridge.cpu.readMemory(fb.baseAddress, fb.byteLength).buffer,
      );
      expect(view.getUint16((1 * 6 + 2) * 2, true)).toBe(0x2222);
      expect(view.getUint16((2 * 6 + 3) * 2, true)).toBe(0x2222);
      expect(view.getUint16((1 * 6 + 1) * 2, true)).toBe(0x1111);
      expect(view.getUint16((3 * 6 + 2) * 2, true)).toBe(0x1111);

      // Guest 直接修改显存后 refresh 读到新值并清空脏区
      fb.setPixel(0, 0, 0x9999);
      const patch = new Uint8Array([0x34, 0x12]);
      bridge.cpu.writeMemory(
        fb.baseAddress + (0 * 6 + 5) * 2,
        patch,
      );
      fb.refreshFromGuest();
      expect(fb.getPixel(5, 0)).toBe(0x1234);
      expect(fb.getPixel(0, 0)).toBe(0x1111);
      expect(fb.dirtyRegion).toBeUndefined();
    });
  });

  it("toRgba 输出 RGBA 像素供宿主上屏", async () => {
    await withFrameBuffer({ width: 2, height: 1 }, (fb) => {
      fb.clear(0);
      fb.setPixel(0, 0, 0xf800);
      fb.setPixel(1, 0, 0xffff);
      expect(Array.from(fb.toRgba())).toEqual([
        255, 0, 0, 255, 255, 255, 255, 255,
      ]);
    });
  });
});

describe("阶段 4 验收：已知图案 golden 像素", () => {
  it("240x320 RGB565 图案的整帧 CRC32 与抽样像素与 golden 一致", async () => {
    await withFrameBuffer(undefined, (fb, bridge) => {
      expect(fb.width).toBe(DEFAULT_SCREEN_WIDTH);
      expect(fb.height).toBe(DEFAULT_SCREEN_HEIGHT);
      expect(fb.byteLength).toBe(240 * 320 * 2);

      fb.clear(0x001f);
      fb.fillRect(10, 20, 50, 30, 0xf800);
      fb.drawRect(70, 20, 40, 30, 0xffff);
      fb.drawLine(0, 0, 100, 100, 0x07e0);
      fb.drawLine(200, 10, 10, 200, 0xffe0);
      fb.fillRect(-5, -5, 10, 10, 0x1234);
      fb.fillRect(230, 310, 20, 20, 0xabcd);
      fb.setPixel(239, 319, 0x7bef);
      fb.setPixel(240, 0, 0xffff);

      const bitmap = new Uint8Array(2 * 2 * 2);
      const view = new DataView(bitmap.buffer);
      [0x0001, 0x0002, 0x0003, 0x0004].forEach((value, index) => {
        view.setUint16(index * 2, value, true);
      });
      bridge.cpu.writeMemory(HEAP_START, bitmap);
      expect(fb.drawBitmap(5, 60, 2, 2, HEAP_START)).toBe(4);

      expect(fb.flush()).toEqual({ x: 0, y: 0, width: 240, height: 320 });
      expect(fb.dirtyRegion).toBeUndefined();

      expect(fb.getPixel(0, 0)).toBe(0x1234);
      expect(fb.getPixel(10, 20)).toBe(0xf800);
      expect(fb.getPixel(59, 49)).toBe(0xf800);
      expect(fb.getPixel(60, 50)).toBe(0x001f);
      expect(fb.getPixel(70, 20)).toBe(0xffff);
      expect(fb.getPixel(109, 49)).toBe(0xffff);
      expect(fb.getPixel(75, 25)).toBe(0x001f);
      expect(fb.getPixel(200, 10)).toBe(0xffe0);
      expect(fb.getPixel(239, 319)).toBe(0x7bef);
      expect(fb.getPixel(5, 60)).toBe(0x0001);
      expect(fb.getPixel(6, 60)).toBe(0x0002);
      expect(fb.getPixel(5, 61)).toBe(0x0003);
      expect(fb.getPixel(6, 61)).toBe(0x0004);
      expect(fb.getPixel(100, 100)).toBe(0x07e0);

      const bytes = fb.snapshotBytes();
      expect(bytes.length).toBe(153_600);
      expect(crc32(bytes)).toBe(GOLDEN_FRAME_CRC32);

      // Guest 显存内容与镜像一致
      const guestBytes = bridge.cpu.readMemory(fb.baseAddress, fb.byteLength);
      expect(crc32(guestBytes)).toBe(GOLDEN_FRAME_CRC32);
      const guestView = new DataView(guestBytes.buffer, guestBytes.byteOffset);
      expect(guestView.getUint16((20 * 240 + 10) * 2, true)).toBe(0xf800);
      expect(guestView.getUint16((319 * 240 + 239) * 2, true)).toBe(0x7bef);
    });
  });

  it("构造参数校验（尺寸、基址与显存容量）", async () => {
    const bridge = await AbiBridge.create();
    try {
      expect(() => new VgaFrameBuffer(bridge.cpu, { width: 0 })).toThrow(RangeError);
      expect(() => new VgaFrameBuffer(bridge.cpu, { height: -1 })).toThrow(RangeError);
      expect(() => new VgaFrameBuffer(bridge.cpu, { width: 1.5 })).toThrow(RangeError);
      // 1024x512x2 = 1,048,576 = 显存区全部容量，允许
      const max = new VgaFrameBuffer(bridge.cpu, { width: 1024, height: 512 });
      expect(max.byteLength).toBe(FRAMEBUFFER_SIZE);
      expect(() => new VgaFrameBuffer(bridge.cpu, { width: 1024, height: 513 })).toThrow(
        RangeError,
      );
      expect(
        () => new VgaFrameBuffer(bridge.cpu, { baseAddress: FRAMEBUFFER_START + 1 }),
      ).toThrow(RangeError);
      expect(() => new VgaFrameBuffer(bridge.cpu, { baseAddress: 0 })).toThrow(RangeError);
      expect(
        () => new VgaFrameBuffer(bridge.cpu, { width: 100, height: 100, baseAddress: FRAMEBUFFER_START + FRAMEBUFFER_SIZE - 100 }),
      ).toThrow(RangeError);
    } finally {
      bridge.close();
    }
  });
});

// 由图案绘制结果预先算出的整帧 golden CRC32（小端 RGB565 字节流）。
const GOLDEN_FRAME_CRC32 = 0x60d6_17fb;
