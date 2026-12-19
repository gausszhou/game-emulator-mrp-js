/**
 * MRP 模拟器 —— 平台端口：输入事件与帧调度器。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 核心包不直接访问浏览器 DOM / `requestAnimationFrame`：宿主通过
 * `InputSource` 提供每帧输入、通过 `FrameScheduler` 提供帧驱动
 * （浏览器中由 `requestAnimationFrame` 实现）。
 */

export type InputEventKind =
  | "keydown"
  | "keyup"
  | "pointerdown"
  | "pointerup"
  | "pointermove";

export interface InputEvent {
  readonly kind: InputEventKind;
  /** 键盘事件为按键码；指针事件可由宿主设为按钮编号（可省略为 0）。 */
  readonly code?: number;
  /** 指针事件坐标（像素）。 */
  readonly x?: number;
  readonly y?: number;
}

/** 每帧输入采集端口；`poll()` 返回自上次调用以来到达的输入事件（按发生顺序）。 */
export interface InputSource {
  poll(): readonly InputEvent[];
}

/**
 * 帧调度端口：每次 `request()` 后在下一帧调用一次回调（毫秒时间戳）。
 *
 * 浏览器端用 `requestAnimationFrame` / `cancelAnimationFrame` 实现；
 * 无头测试可用手动触发的假调度器。
 */
export interface FrameScheduler {
  request(callback: (timestampMs: number) => void): number;
  cancel(handle: number): void;
}
