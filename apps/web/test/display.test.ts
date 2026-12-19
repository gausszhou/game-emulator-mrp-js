/**
 * MRP 模拟器 —— Canvas 布局与帧呈现测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { AbiBridge, VgaFrameBuffer } from "@gausszhou/mrp";
import {
  CanvasPresenter,
  computeCanvasLayout,
  type Canvas2DLike,
  type SourceCanvasLike,
  type VisibleCanvasLike,
} from "../src/display.ts";

class FakeContext implements Canvas2DLike {
  imageSmoothingEnabled = false;
  readonly putImageCalls: Array<{ width: number; height: number; pixel: number }> = [];
  readonly drawCalls: Array<{ source: unknown; dw: number; dh: number }> = [];
  putImageData(image: ImageData, dx: number, dy: number): void {
    void dx;
    void dy;
    this.putImageCalls.push({
      width: image.width,
      height: image.height,
      pixel: image.data[0] ?? 0,
    });
  }
  drawImage(source: CanvasImageSource, _dx: number, _dy: number, dw: number, dh: number): void {
    this.drawCalls.push({ source, dw, dh });
  }
}

class FakeCanvas implements SourceCanvasLike, VisibleCanvasLike {
  width = 0;
  height = 0;
  style = { width: "", height: "" };
  readonly context = new FakeContext();
  contextAvailable = true;
  getContext(): Canvas2DLike | null {
    return this.contextAvailable ? this.context : null;
  }
  toDataURL(type = "image/png"): string {
    return `data:${type};base64,fake`;
  }
}

async function withFrameBuffer<T>(
  fn: (fb: VgaFrameBuffer, bridge: AbiBridge) => T,
): Promise<T> {
  const bridge = await AbiBridge.create();
  try {
    return fn(new VgaFrameBuffer(bridge.cpu, { width: 4, height: 3 }), bridge);
  } finally {
    bridge.close();
  }
}

describe("Canvas 布局计算", () => {
  it("适应视口、zoom、DPR 与整数倍缩放", () => {
    const fit = computeCanvasLayout(240, 320, 480, 640);
    expect(fit.scale).toBe(2);
    expect(fit.cssWidth).toBe(480);
    expect(fit.cssHeight).toBe(640);
    expect(fit.canvasWidth).toBe(480);
    expect(fit.canvasHeight).toBe(640);

    const hidpi = computeCanvasLayout(240, 320, 480, 640, { dpr: 1.5 });
    expect(hidpi.canvasWidth).toBe(720);
    expect(hidpi.canvasHeight).toBe(960);
    expect(hidpi.cssWidth).toBe(480);

    const zoomed = computeCanvasLayout(240, 320, 480, 640, { zoom: 0.5, dpr: 2 });
    expect(zoomed.scale).toBe(1);
    expect(zoomed.cssWidth).toBe(240);
    expect(zoomed.canvasWidth).toBe(480);

    // 宽受限视口按较紧的一边适配
    const wide = computeCanvasLayout(240, 320, 600, 480);
    expect(wide.scale).toBe(1.5);
    expect(wide.cssWidth).toBe(360);
    expect(wide.cssHeight).toBe(480);

    const integer = computeCanvasLayout(240, 320, 600, 640, { integer: true, zoom: 1 });
    expect(integer.scale).toBe(2); // fit = 1.875 → floor 1? 600/240=2.5, 640/320=2 → 2
    expect(integer.cssWidth).toBe(480);
    const integerSmall = computeCanvasLayout(240, 320, 100, 100, { integer: true });
    expect(integerSmall.scale).toBe(1);
    expect(integerSmall.cssWidth).toBe(240);

    // 视口为 0 时取基础倍率 1
    const zero = computeCanvasLayout(240, 320, 0, 0);
    expect(zero.scale).toBe(1);
  });

  it("拒绝非法尺寸 / 倍率", () => {
    expect(() => computeCanvasLayout(0, 320, 100, 100)).toThrow(RangeError);
    expect(() => computeCanvasLayout(240, -1, 100, 100)).toThrow(RangeError);
    expect(() => computeCanvasLayout(240, 320, -1, 100)).toThrow(RangeError);
    expect(() => computeCanvasLayout(240, 320, 100, 100, { zoom: 0 })).toThrow(RangeError);
    expect(() => computeCanvasLayout(240, 320, 100, 100, { dpr: Number.NaN })).toThrow(
      RangeError,
    );
  });
});

describe("CanvasPresenter 呈现与截图", () => {
  it("RGB565 帧转 RGBA 写入离屏画布并绘制到可见 Canvas", async () => {
    await withFrameBuffer((fb) => {
      fb.clear(0x001f);
      fb.setPixel(1, 1, 0xf800);
      const visible = new FakeCanvas();
      const source = new FakeCanvas();
      const presenter = new CanvasPresenter(visible as unknown as HTMLCanvasElement, {
        createSourceCanvas: () => source,
        createImageData: (rgba, width, height) =>
          ({ data: rgba, width, height }) as ImageData,
      });
      const layout = computeCanvasLayout(4, 3, 8, 6, { dpr: 2 });
      presenter.present(fb, layout);
      expect(visible.width).toBe(16);
      expect(visible.height).toBe(12);
      expect(visible.style.width).toBe("8px");
      expect(visible.style.height).toBe("6px");
      expect(presenter.lastLayout).toEqual(layout);
      expect(source.width).toBe(4);
      expect(source.height).toBe(3);
      expect(source.context.putImageCalls).toHaveLength(1);
      expect(source.context.putImageCalls[0]).toEqual({
        width: 4,
        height: 3,
        pixel: 0, // (0,0) 蓝色：R=0
      });
      expect(visible.context.drawCalls).toHaveLength(1);
      expect(visible.context.drawCalls[0]).toMatchObject({
        source,
        dw: 16,
        dh: 12,
      });
      expect(visible.context.imageSmoothingEnabled).toBe(false);
      expect(presenter.presentedFrames).toBe(1);

      // 第二帧复用离屏画布与上下文，可切换平滑滤镜
      presenter.setSmoothing(true);
      fb.setPixel(0, 0, 0xffff);
      presenter.present(fb);
      expect(presenter.presentedFrames).toBe(2);
      expect(visible.context.drawCalls).toHaveLength(2);
      expect(visible.context.imageSmoothingEnabled).toBe(true);
      expect(source.context.putImageCalls).toHaveLength(2);
      expect(source.context.putImageCalls[1]!.pixel).toBe(255);

      expect(presenter.captureDataUrl()).toBe("data:image/png;base64,fake");
      expect(presenter.captureDataUrl("image/jpeg")).toBe("data:image/jpeg;base64,fake");
    });
  });

  it("上下文获取失败时报告错误", () => {
    const visible = new FakeCanvas();
    const bad = new FakeCanvas();
    bad.contextAvailable = false;
    const presenter = new CanvasPresenter(visible as unknown as HTMLCanvasElement, {
      createSourceCanvas: () => bad,
      createImageData: (rgba, width, height) =>
        ({ data: rgba, width, height }) as ImageData,
    });
    expect(() =>
      presenter.presentRgba(new Uint8ClampedArray(4 * 3 * 4), 4, 3),
    ).toThrow(/离屏/);
  });
});
