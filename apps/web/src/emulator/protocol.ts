/**
 * MRP 模拟器 —— 主线程与模拟器 Worker 之间的消息协议。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 模拟器（`MrpSession`）在 Web Worker 内运行，主线程只负责渲染、输入与 UI：
 *   - 主线程 → Worker：`EmulatorCommand`（load / start / pause / resume / stop /
 *     input / step(timestamp) / diagnostics / dispose）；
 *   - Worker → 主线程：`loaded` / `frame` / `state` / `diagnostics` / `error`；
 *   - 帧像素以 RGBA `ArrayBuffer` 形式随 `frame` 消息**转移**（transfer），主线程
 *     收到后可直接交给 `CanvasPresenter` 生成 `ImageData`，避免结构化克隆拷贝。
 */

import type {
  AudioFormat,
  DirtyRegion,
  InputEvent,
  SessionDiagnostics,
  SessionFault,
  SessionState,
} from "@gausszhou/mrp";

export interface LoadOptions {
  readonly frameInstructionBudget?: number;
  readonly diagnosticsLimit?: number;
  readonly width?: number;
  readonly height?: number;
}

export type EmulatorCommand =
  | {
      readonly type: "load";
      readonly requestId: number;
      readonly bytes: ArrayBuffer;
      readonly options?: LoadOptions;
    }
  | { readonly type: "start" }
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "stop" }
  | { readonly type: "input"; readonly events: readonly InputEvent[] }
  | { readonly type: "step"; readonly timestamp: number }
  | { readonly type: "diagnostics"; readonly requestId: number }
  | { readonly type: "audio-enabled"; readonly enabled: boolean }
  | { readonly type: "dispose" };

export interface PixelsPayload {
  readonly width: number;
  readonly height: number;
  /** RGBA 像素（每像素 4 字节，行优先）；随消息转移所有权。 */
  readonly rgba: ArrayBuffer;
}

export interface FrameInfo {
  readonly frame: number;
  readonly now: number;
  readonly deltaMs: number;
  readonly timersFired: number;
  readonly inputsHandled: number;
  readonly queuedEvents: number;
  readonly networkEvents: number;
  readonly audioBytes: number;
  readonly dirtyRegion?: DirtyRegion;
  readonly budgetExceeded: boolean;
  readonly state: SessionState;
  readonly fault?: SessionFault;
  /** 仅当本帧有绘制提交或为初始快照时携带。 */
  readonly pixels?: PixelsPayload;
}

export interface StateInfo {
  readonly state: SessionState;
  readonly fault?: SessionFault;
  readonly exited?: boolean;
  readonly exitCode?: number;
}

export interface LoadedInfo {
  readonly width: number;
  readonly height: number;
  readonly mainName: string | null;
  readonly extensions: readonly string[];
}

export type EmulatorResponse =
  | ({
      readonly type: "loaded";
      readonly requestId: number;
      readonly info: LoadedInfo;
    } & StateInfo)
  | ({ readonly type: "frame" } & FrameInfo)
  | ({ readonly type: "state" } & StateInfo)
  | {
      readonly type: "diagnostics";
      readonly requestId: number;
      readonly diagnostics: SessionDiagnostics;
    }
  | {
      readonly type: "audio";
      readonly samples: ArrayBuffer;
      readonly format: AudioFormat;
    }
  | { readonly type: "audio-stop" }
  | { readonly type: "audio-volume"; readonly volume: number }
  | {
      /** 真实 .ext 整段声音（槽 57/58）；`play` 时 data 随消息转移。 */
      readonly type: "ext-sound";
      readonly kind: "play" | "stop";
      readonly soundType: number;
      readonly loop?: boolean;
      readonly data?: ArrayBuffer;
    }
  | {
      /** 真实 .ext 震动（槽 55/56）；`stop` 时 ms 省略。 */
      readonly type: "ext-shake";
      readonly kind: "start" | "stop";
      readonly ms?: number;
    }
  | {
      readonly type: "error";
      readonly message: string;
      readonly requestId?: number;
      /** Worker 侧原始异常的 stack（若存在），供主线程日志保留排查线索。 */
      readonly stack?: string;
    };

export type EmulatorCommandType = EmulatorCommand["type"];
export type EmulatorResponseType = EmulatorResponse["type"];
