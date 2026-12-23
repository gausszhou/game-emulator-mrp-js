/**
 * MRP 模拟器 —— 合成 ARM 路径的输入 / 网络事件编码约定。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import type { InputEvent } from "@gausszhou/mrp-pal";

/** 输入事件映射到 Guest 事件回调 `R0=eventCode, R1=p1, R2=p2` 的约定。 */
export const MRP_INPUT_EVENT = {
  KEY_DOWN: 1,
  KEY_UP: 2,
  POINTER_DOWN: 3,
  POINTER_UP: 4,
  POINTER_MOVE: 5,
} as const;

/**
 * 网络事件回调的事件码（合成 v1 约定）。
 *
 * 回调参数：`R0 = MRP_NETWORK_EVENT (6)`、`R1 = socketId`、
 * `R2 = NETWORK_EVENT_KIND`（1=CONNECTED、2=DATA、3=DISCONNECTED、4=ERROR）。
 * Guest 可在回调中调用 `mr_getSocketState` / `mr_getSocketError` / `mr_recv`
 * 查询状态并读取数据。
 */
export const MRP_NETWORK_EVENT = 6;

/** 把输入事件编码为 Guest 事件回调参数 `(eventCode, p1, p2)`。 */
export function encodeInputEvent(event: InputEvent): {
  readonly eventCode: number;
  readonly p1: number;
  readonly p2: number;
} {
  switch (event.kind) {
    case "keydown":
      return {
        eventCode: MRP_INPUT_EVENT.KEY_DOWN,
        p1: (event.code ?? 0) >>> 0,
        p2: 0,
      };
    case "keyup":
      return {
        eventCode: MRP_INPUT_EVENT.KEY_UP,
        p1: (event.code ?? 0) >>> 0,
        p2: 0,
      };
    case "pointerdown":
      return {
        eventCode: MRP_INPUT_EVENT.POINTER_DOWN,
        p1: (event.x ?? 0) >>> 0,
        p2: (event.y ?? 0) >>> 0,
      };
    case "pointerup":
      return {
        eventCode: MRP_INPUT_EVENT.POINTER_UP,
        p1: (event.x ?? 0) >>> 0,
        p2: (event.y ?? 0) >>> 0,
      };
    case "pointermove":
      return {
        eventCode: MRP_INPUT_EVENT.POINTER_MOVE,
        p1: (event.x ?? 0) >>> 0,
        p2: (event.y ?? 0) >>> 0,
      };
  }
}
