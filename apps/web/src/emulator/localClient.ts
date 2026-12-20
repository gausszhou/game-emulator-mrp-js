/**
 * MRP 模拟器 —— 主线程本地直连客户端（无 Worker 时的回退路径）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 直接调用 `MrpSession`（无 Worker 环境 / 测试 / 降级），行为与 Worker 路径
 * 一致（初始快照、仅脏帧携带像素、状态回调）。由于它会静态引入整棵
 * `@gausszhou/mrp` 与 Unicorn Wasm，主线程只在 Worker 不可用时才动态加载
 * 本模块；测试与 Node 端可以直接导入。
 */

import {
  MrpSession,
  type AudioSink,
  type InputEvent,
  type MrpFrameResult,
  type MrpSessionOptions,
  type SessionDiagnostics,
} from "@gausszhou/mrp";
import type {
  ClientCallbacks,
  EmulatorClient,
  LoadResult,
} from "./client.ts";
import type {
  FrameInfo,
  LoadOptions,
  PixelsPayload,
  StateInfo,
} from "./protocol.ts";
import { createCanvasGlyphProvider } from "./glyphProvider.ts";

function pixelsOf(session: MrpSession): PixelsPayload {
  const framebuffer = session.runtime.framebuffer;
  const rgba = framebuffer.toRgba();
  const copy = new Uint8ClampedArray(rgba.length);
  copy.set(rgba);
  return {
    width: framebuffer.width,
    height: framebuffer.height,
    rgba: copy.buffer,
  };
}

function stateInfoOf(session: MrpSession): StateInfo {
  return {
    state: session.state,
    ...(session.fault !== undefined ? { fault: session.fault } : {}),
    exited: session.exited,
    ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
  };
}

function frameInfoOf(
  session: MrpSession,
  frame: MrpFrameResult,
  pixels: PixelsPayload | undefined,
): FrameInfo {
  return {
    frame: frame.frame,
    now: frame.now,
    deltaMs: frame.deltaMs,
    timersFired: frame.timers.length,
    inputsHandled: frame.inputs.length,
    queuedEvents: frame.queuedEvents.length,
    networkEvents: frame.networkEvents.length,
    audioBytes: frame.audioBytes,
    ...(frame.dirtyRegion !== undefined
      ? { dirtyRegion: frame.dirtyRegion }
      : {}),
    budgetExceeded: frame.budgetExceeded,
    state: session.state,
    ...(frame.fault !== undefined ? { fault: frame.fault } : {}),
    ...(pixels !== undefined ? { pixels } : {}),
  };
}

/** 本地直连客户端（无 Worker 时使用，也用于 Node 端测试）。 */
export class LocalEmulatorClient implements EmulatorClient {
  readonly kind = "local" as const;
  readonly #callbacks: ClientCallbacks;
  #session: MrpSession | undefined;
  #loadCounter = 0;
  #audioEnabled = true;
  #audioSink: AudioSink | undefined;
  readonly #glyphProvider = createCanvasGlyphProvider();

  constructor(callbacks: ClientCallbacks = {}) {
    this.#callbacks = callbacks;
  }

  get session(): MrpSession | undefined {
    return this.#session;
  }

  async load(bytes: Uint8Array, options: LoadOptions = {}): Promise<LoadResult> {
    this.#session?.dispose();
    this.#session = undefined;
    const audioSink: AudioSink = {
      play: (samples, format) => {
        if (!this.#audioEnabled) return;
        this.#callbacks.onAudio?.(new Int16Array(samples), format);
      },
      stop: () => {
        this.#callbacks.onAudioStop?.();
      },
      setVolume: (volume) => {
        this.#callbacks.onAudioVolume?.(volume);
      },
    };
    this.#audioSink = audioSink;
    const createOptions: MrpSessionOptions = {
      packageBytes: new Uint8Array(bytes),
      audio: audioSink,
      ...(options.frameInstructionBudget !== undefined
        ? { frameInstructionBudget: options.frameInstructionBudget }
        : {}),
      ...(options.diagnosticsLimit !== undefined
        ? { diagnosticsLimit: options.diagnosticsLimit }
        : {}),
      ...(options.width !== undefined ? { width: options.width } : {}),
      ...(options.height !== undefined ? { height: options.height } : {}),
      ...(this.#glyphProvider !== undefined
        ? { extGlyphProvider: this.#glyphProvider }
        : {}),
    };
    const session = await MrpSession.create(createOptions);
    this.#session = session;
    this.#loadCounter += 1;
    const state = stateInfoOf(session);
    this.#callbacks.onState?.(state);
    return {
      width: session.runtime.framebuffer.width,
      height: session.runtime.framebuffer.height,
      mainName: session.modules.main ?? null,
      extensions: [...session.modules.extensions],
      state: state.state,
      ...(state.fault !== undefined ? { fault: state.fault } : {}),
    };
  }

  start(): void {
    const session = this.#session;
    if (session === undefined) {
      this.#emitError(new Error("尚未加载 MRP 样本"));
      return;
    }
    try {
      session.start();
      this.#emitSnapshot(session);
      this.#callbacks.onState?.(stateInfoOf(session));
    } catch (error) {
      this.#emitError(error);
    }
  }

  pause(): void {
    this.#command((session) => session.pause());
  }

  resume(): void {
    this.#command((session) => session.resume());
  }

  stop(): void {
    this.#command((session) => session.stop());
  }

  tick(timestamp: number): void {
    const session = this.#session;
    if (session === undefined || session.state !== "running") return;
    try {
      const frame = session.step(timestamp);
      const pixels =
        frame.dirtyRegion !== undefined ? pixelsOf(session) : undefined;
      const info = frameInfoOf(session, frame, pixels);
      this.#callbacks.onFrame?.(info);
      if (session.state !== "running") {
        this.#callbacks.onState?.(stateInfoOf(session));
      }
    } catch (error) {
      this.#emitError(error);
    }
  }

  enqueueInput(events: readonly InputEvent[]): void {
    const session = this.#session;
    if (session === undefined) return;
    try {
      session.enqueueInput(...events);
    } catch (error) {
      this.#emitError(error);
    }
  }

  setAudioEnabled(enabled: boolean): void {
    this.#audioEnabled = enabled;
    if (!enabled) this.#audioSink?.stop();
  }

  async diagnostics(): Promise<SessionDiagnostics> {
    const session = this.#session;
    if (session === undefined) {
      throw new Error("尚未加载 MRP 样本");
    }
    return session.diagnostics();
  }

  dispose(): void {
    this.#session?.dispose();
    this.#session = undefined;
  }

  #command(action: (session: MrpSession) => void): void {
    const session = this.#session;
    if (session === undefined) {
      this.#emitError(new Error("尚未加载 MRP 样本"));
      return;
    }
    try {
      action(session);
      this.#callbacks.onState?.(stateInfoOf(session));
    } catch (error) {
      this.#emitError(error);
    }
  }

  #emitSnapshot(session: MrpSession): void {
    const pixels = pixelsOf(session);
    const info: FrameInfo = {
      frame: session.frameCount,
      now: 0,
      deltaMs: 0,
      timersFired: 0,
      inputsHandled: 0,
      queuedEvents: 0,
      networkEvents: 0,
      audioBytes: 0,
      budgetExceeded: session.fault?.kind === "budget",
      state: session.state,
      ...(session.fault !== undefined ? { fault: session.fault } : {}),
      pixels,
    };
    this.#callbacks.onFrame?.(info);
  }

  /** 上报错误；未提供 onError 时直接抛出，避免静默吞掉异常。 */
  #emitError(error: unknown): void {
    const normalized =
      error instanceof Error ? error : new Error(String(error));
    if (this.#callbacks.onError !== undefined) {
      this.#callbacks.onError(normalized.message, normalized);
      return;
    }
    throw normalized;
  }
}
