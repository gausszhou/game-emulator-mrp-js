/**
 * MRP 模拟器 —— Canvas 显存呈现与缩放布局（浏览器宿主）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 显存帧缓冲（RGB565）通过 `VgaFrameBuffer.toRgba()` 转为 RGBA，再以像素化
 * 缩放绘制到页面 Canvas：
 *   - `computeCanvasLayout` 计算「适应视口 × zoom × devicePixelRatio」的 CSS
 *     尺寸与 Canvas 后备像素尺寸（可选整数倍缩放）；
 *   - `CanvasPresenter` 维护一张源尺寸离屏画布（putImageData）并 drawImage 到
 *     可见 Canvas，保持 `imageSmoothingEnabled=false`（可配置滤镜）；
 *   - `captureDataUrl()` 导出当前 Canvas 像素（截图）。
 */

import type { VgaFrameBuffer } from "@gausszhou/mrp";

export interface CanvasLayoutOptions {
  /** 相对“适应视口”倍率的缩放倍数，默认 1。 */
  readonly zoom?: number;
  /** 设备像素比（通常为 `window.devicePixelRatio`），默认 1。 */
  readonly dpr?: number;
  /** 是否只允许整数 CSS 缩放倍数（≥1），默认 false。 */
  readonly integer?: boolean;
}

export interface CanvasLayout {
  /** 逻辑屏幕尺寸（RGB565 像素）。 */
  readonly screenWidth: number;
  readonly screenHeight: number;
  /** 视口可用区域（CSS 像素）。 */
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly zoom: number;
  readonly dpr: number;
  /** 每逻辑像素对应的 CSS 像素数。 */
  readonly scale: number;
  readonly cssWidth: number;
  readonly cssHeight: number;
  /** Canvas 后备像素尺寸（包含 dpr）。 */
  readonly canvasWidth: number;
  readonly canvasHeight: number;
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} 必须是正整数：${String(value)}`);
  }
}

function assertPositiveFinite(
  value: number,
  label: string,
  allowZero = false,
): void {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (allowZero ? value < 0 : value <= 0)
  ) {
    throw new RangeError(
      `${label} 必须是${allowZero ? "非负" : "正"}有限数字：${String(value)}`,
    );
  }
}

/**
 * 计算 Canvas 显示布局。
 *
 * `fit = min(viewportWidth / screenWidth, viewportHeight / screenHeight)`（视口为 0
 * 时取 1）；`scale = fit * zoom`（`integer` 时向下取整且至少为 1）。
 */
export function computeCanvasLayout(
  screenWidth: number,
  screenHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  options: CanvasLayoutOptions = {},
): CanvasLayout {
  assertPositiveInteger(screenWidth, "screenWidth");
  assertPositiveInteger(screenHeight, "screenHeight");
  assertPositiveFinite(viewportWidth, "viewportWidth", true);
  assertPositiveFinite(viewportHeight, "viewportHeight", true);
  const zoom = options.zoom ?? 1;
  const dpr = options.dpr ?? 1;
  assertPositiveFinite(zoom, "zoom");
  assertPositiveFinite(dpr, "dpr");

  const fit =
    viewportWidth > 0 && viewportHeight > 0
      ? Math.min(viewportWidth / screenWidth, viewportHeight / screenHeight)
      : 1;
  let scale = fit * zoom;
  if (options.integer === true) {
    scale = Math.max(1, Math.floor(scale));
  } else {
    scale = Math.max(0.05, scale);
  }
  const cssWidth = screenWidth * scale;
  const cssHeight = screenHeight * scale;
  return {
    screenWidth,
    screenHeight,
    viewportWidth,
    viewportHeight,
    zoom,
    dpr,
    scale,
    cssWidth,
    cssHeight,
    canvasWidth: Math.max(1, Math.round(cssWidth * dpr)),
    canvasHeight: Math.max(1, Math.round(cssHeight * dpr)),
  };
}

export interface Canvas2DLike {
  putImageData(image: ImageData, dx: number, dy: number): void;
  drawImage(
    image: CanvasImageSource,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  imageSmoothingEnabled: boolean;
}

export interface SourceCanvasLike {
  width: number;
  height: number;
  getContext(type: "2d"): Canvas2DLike | null;
}

export interface VisibleCanvasLike {
  width: number;
  height: number;
  style: { width: string; height: string };
  getContext(type: "2d"): Canvas2DLike | null;
  toDataURL?(type?: string): string;
}

export interface CanvasPresenterOptions {
  /** 是否启用平滑缩放（默认 false，保持像素风锐利）。 */
  readonly smoothing?: boolean;
  /** 离屏源画布工厂；缺省用 `document.createElement("canvas")`。 */
  readonly createSourceCanvas?: () => SourceCanvasLike;
  /** ImageData 工厂；缺省用全局 `ImageData`。 */
  readonly createImageData?: (
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
  ) => ImageData;
}

function defaultSourceCanvas(): SourceCanvasLike {
  if (typeof document === "undefined") {
    throw new Error("当前环境没有 document，无法创建离屏 Canvas");
  }
  return document.createElement("canvas");
}

function defaultImageData(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): ImageData {
  if (typeof ImageData === "undefined") {
    throw new Error("当前环境没有 ImageData，无法创建帧图像");
  }
  // toRgba() 返回的缓冲归当前调用独占，转为 DOM lib 要求的 ArrayBuffer 支撑视图
  return new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, width, height);
}

/**
 * 把 `VgaFrameBuffer` 的 RGBA 帧绘制到页面 Canvas。
 *
 * 可见 Canvas 与离屏源画布都复用已有上下文 / 缓冲区，避免逐帧重建。
 */
export class CanvasPresenter {
  readonly canvas: VisibleCanvasLike;

  readonly #createSourceCanvas: () => SourceCanvasLike;
  readonly #createImageData: (
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
  ) => ImageData;
  #smoothing: boolean;
  #visibleContext: Canvas2DLike | undefined;
  #sourceCanvas: SourceCanvasLike | undefined;
  #sourceContext: Canvas2DLike | undefined;
  #presented = 0;
  #lastLayout: CanvasLayout | undefined;

  constructor(
    canvas: VisibleCanvasLike,
    options: CanvasPresenterOptions = {},
  ) {
    this.canvas = canvas;
    this.#smoothing = options.smoothing === true;
    this.#createSourceCanvas = options.createSourceCanvas ?? defaultSourceCanvas;
    this.#createImageData = options.createImageData ?? defaultImageData;
  }

  get presentedFrames(): number {
    return this.#presented;
  }

  get lastLayout(): CanvasLayout | undefined {
    return this.#lastLayout;
  }

  get smoothing(): boolean {
    return this.#smoothing;
  }

  setSmoothing(smoothing: boolean): void {
    this.#smoothing = smoothing;
  }

  /** 应用布局：设置 Canvas 后备像素尺寸与 CSS 显示尺寸。 */
  applyLayout(layout: CanvasLayout): void {
    const cssWidth = `${layout.cssWidth}px`;
    const cssHeight = `${layout.cssHeight}px`;
    const unchanged =
      this.canvas.width === layout.canvasWidth &&
      this.canvas.height === layout.canvasHeight &&
      this.canvas.style.width === cssWidth &&
      this.canvas.style.height === cssHeight;
    this.#lastLayout = layout;
    if (unchanged) return;
    this.canvas.width = layout.canvasWidth;
    this.canvas.height = layout.canvasHeight;
    this.canvas.style.width = cssWidth;
    this.canvas.style.height = cssHeight;
    // 修改 canvas.width / height 会重置上下文状态；下一帧 present 会重新取上下文。
    this.#visibleContext = undefined;
  }

  /**
   * 呈现一帧：把帧缓冲转为 RGBA 写入离屏画布，再缩放到可见 Canvas。
   *
   * 给出 `layout` 时先应用布局（应在窗口尺寸 / 缩放 / dpr 变化时调用）。
   */
  present(framebuffer: VgaFrameBuffer, layout?: CanvasLayout): void {
    this.presentRgba(
      framebuffer.toRgba(),
      framebuffer.width,
      framebuffer.height,
      layout,
    );
  }

  /**
   * 直接呈现 RGBA 像素（Worker / 本地客户端传来的帧数据，无需持有帧缓冲对象）。
   */
  presentRgba(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    layout?: CanvasLayout,
  ): void {
    if (layout !== undefined) this.applyLayout(layout);
    const source = this.presentToSource(rgba, width, height);
    const context = this.#ensureVisibleContext();
    context.imageSmoothingEnabled = this.#smoothing;
    context.drawImage(
      source as unknown as CanvasImageSource,
      0,
      0,
      this.canvas.width,
      this.canvas.height,
    );
  }

  /**
   * 只把 RGBA 写入源尺寸离屏画布并返回它（ADR-0024 单 Canvas 呈现）。
   *
   * zrender 应用场景以本画布为 `Image` 源，逻辑尺寸与源尺寸恒等，故浏览器
   * 默认平滑不会在同尺寸贴图时产生可见差异；平滑开关联动由宿主 UI 保留，
   * 同尺寸贴图下不改变像素值。截图仍走宿主可见 Canvas。
   */
  presentToSource(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
  ): SourceCanvasLike {
    const source = this.#ensureSource(width, height);
    const sourceContext = this.#sourceContext!;
    sourceContext.putImageData(
      this.#createImageData(rgba, width, height),
      0,
      0,
    );
    this.#presented += 1;
    return source;
  }

  /** 当前源离屏画布（尚未呈现像素时为 `null`）。 */
  get sourceCanvas(): SourceCanvasLike | null {
    return this.#sourceCanvas ?? null;
  }

  /** 导出当前 Canvas 为 data URL（截图，默认 PNG）。 */
  captureDataUrl(type = "image/png"): string {
    if (typeof this.canvas.toDataURL !== "function") {
      throw new Error("当前 Canvas 不支持 toDataURL 截图");
    }
    return this.canvas.toDataURL(type);
  }

  #ensureSource(width: number, height: number): SourceCanvasLike {
    if (this.#sourceCanvas === undefined) {
      this.#sourceCanvas = this.#createSourceCanvas();
    }
    const source = this.#sourceCanvas;
    if (source.width !== width || source.height !== height) {
      source.width = width;
      source.height = height;
      this.#sourceContext = undefined;
    }
    if (this.#sourceContext === undefined) {
      const context = source.getContext("2d");
      if (context === null) {
        throw new Error("无法获取离屏 Canvas 2D 上下文");
      }
      this.#sourceContext = context;
    }
    return source;
  }

  #ensureVisibleContext(): Canvas2DLike {
    if (this.#visibleContext === undefined) {
      const context = this.canvas.getContext("2d");
      if (context === null) {
        throw new Error("无法获取可见 Canvas 2D 上下文");
      }
      this.#visibleContext = context;
    }
    return this.#visibleContext;
  }
}
