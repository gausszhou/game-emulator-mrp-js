/**
 * MRP 模拟器 —— 平台端口接口（PAL）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本包只包含宿主必须实现的端口接口，零运行时依赖，后续阶段逐步补齐
 * Surface / AudioSink / Clock / InputSource / NetworkSink 等契约。
 */

export type { AudioFormat, AudioSink } from "./audio.ts";
export type { Clock } from "./clock.ts";
export type {
  FrameScheduler,
  InputEvent,
  InputEventKind,
  InputSource,
} from "./input.ts";
export type { SandboxStorage } from "./storage.ts";
