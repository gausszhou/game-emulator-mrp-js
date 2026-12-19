/**
 * MRP 模拟器 —— 主线程模拟器客户端（Worker 与本地直连两种实现）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `EmulatorClient` 是 UI 使用的统一接口：
 *   - `WorkerEmulatorClient`：通过 `WorkerLike` 与 `SessionWorkerHost` 通信，
 *     模拟器在 Web Worker 中运行，不阻塞页面主线程；帧像素以 `ArrayBuffer` 转移；
 *   - `LocalEmulatorClient`：直接调用 `MrpSession`（无 Worker 环境 / 测试 / 降级），
 *     行为与 Worker 路径一致（初始快照、仅脏帧携带像素、状态回调）。
 */

import {
  MrpSession,
  type AudioFormat,
  type AudioSink,
  type InputEvent,
  type MrpFrameResult,
  type MrpSessionOptions,
  type SessionDiagnostics,
  type SessionFault,
  type SessionState,
} from "@gausszhou/mrp";
import type {
  EmulatorCommand,
  EmulatorResponse,
  FrameInfo,
  LoadedInfo,
  LoadOptions,
  PixelsPayload,
  StateInfo,
} from "./protocol.ts";
import { createCanvasGlyphProvider } from "./glyphProvider.ts";

export interface ClientCallbacks {
  readonly onFrame?: (frame: FrameInfo) => void;
  readonly onState?: (state: StateInfo) => void;
  readonly onError?: (message: string) => void;
  readonly onAudio?: (samples: Int16Array, format: AudioFormat) => void;
  readonly onAudioStop?: () => void;
  readonly onAudioVolume?: (volume: number) => void;
}

export interface LoadResult extends LoadedInfo {
  readonly state: SessionState;
  readonly fault?: SessionFault;
}

export interface EmulatorClient {
  readonly kind: "worker" | "local";
  load(bytes: Uint8Array, options?: LoadOptions): Promise<LoadResult>;
  start(): void;
  pause(): void;
  resume(): void;
  stop(): void;
  /** 请求推进一帧（只有 running 状态会生效；Worker 路径带背压）。 */
  tick(timestamp: number): void;
  enqueueInput(events: readonly InputEvent[]): void;
  /** 宿主音频开关：关闭时丢弃后续音频并清空播放队列。 */
  setAudioEnabled(enabled: boolean): void;
  diagnostics(): Promise<SessionDiagnostics>;
  dispose(): void;
}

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
    if (session === undefined) return this.#emitError("尚未加载 MRP 样本");
    try {
      session.start();
      this.#emitSnapshot(session);
      this.#callbacks.onState?.(stateInfoOf(session));
    } catch (error) {
      this.#emitError(errorMessage(error));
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
      this.#emitError(errorMessage(error));
    }
  }

  enqueueInput(events: readonly InputEvent[]): void {
    const session = this.#session;
    if (session === undefined) return;
    try {
      session.enqueueInput(...events);
    } catch (error) {
      this.#emitError(errorMessage(error));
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
    if (session === undefined) return this.#emitError("尚未加载 MRP 样本");
    try {
      action(session);
      this.#callbacks.onState?.(stateInfoOf(session));
    } catch (error) {
      this.#emitError(errorMessage(error));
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

  #emitError(message: string): void {
    this.#callbacks.onError?.(message);
  }
}

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  terminate?(): void;
}

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
}

/** 通过 Worker（`SessionWorkerHost` 另一端）驱动模拟器的客户端。 */
export class WorkerEmulatorClient implements EmulatorClient {
  readonly kind = "worker" as const;
  readonly #worker: WorkerLike;
  readonly #callbacks: ClientCallbacks;
  #nextRequestId = 1;
  #pendingLoad:
    | (PendingRequest<LoadResult> & { readonly requestId: number })
    | undefined;
  #pendingDiagnostics = new Map<
    number,
    PendingRequest<SessionDiagnostics>
  >();
  #tickInFlight = false;
  #lastState: SessionState = "ready";
  #disposed = false;

  constructor(worker: WorkerLike, callbacks: ClientCallbacks = {}) {
    this.#worker = worker;
    this.#callbacks = callbacks;
    worker.onmessage = (event) => {
      this.#handleMessage(event.data as EmulatorResponse);
    };
  }

  get tickInFlight(): boolean {
    return this.#tickInFlight;
  }

  get lastState(): SessionState {
    return this.#lastState;
  }

  load(bytes: Uint8Array, options: LoadOptions = {}): Promise<LoadResult> {
    if (this.#disposed) return Promise.reject(new Error("客户端已释放"));
    if (this.#pendingLoad !== undefined) {
      return Promise.reject(new Error("已有加载请求进行中"));
    }
    const requestId = this.#nextRequestId++;
    const copy = new Uint8Array(bytes);
    return new Promise<LoadResult>((resolve, reject) => {
      this.#pendingLoad = { requestId, resolve, reject };
      this.#post(
        {
          type: "load",
          requestId,
          bytes: copy.buffer,
          ...(Object.keys(options).length > 0 ? { options } : {}),
        },
        [copy.buffer],
      );
    });
  }

  start(): void {
    this.#post({ type: "start" });
  }

  pause(): void {
    this.#post({ type: "pause" });
  }

  resume(): void {
    this.#post({ type: "resume" });
  }

  stop(): void {
    this.#post({ type: "stop" });
  }

  tick(timestamp: number): void {
    if (
      this.#disposed ||
      this.#tickInFlight ||
      this.#lastState !== "running"
    ) {
      return;
    }
    this.#tickInFlight = true;
    this.#post({ type: "step", timestamp });
  }

  enqueueInput(events: readonly InputEvent[]): void {
    if (this.#disposed || events.length === 0) return;
    this.#post({ type: "input", events: [...events] });
  }

  setAudioEnabled(enabled: boolean): void {
    if (this.#disposed) return;
    this.#post({ type: "audio-enabled", enabled });
  }

  diagnostics(): Promise<SessionDiagnostics> {
    if (this.#disposed) return Promise.reject(new Error("客户端已释放"));
    const requestId = this.#nextRequestId++;
    return new Promise<SessionDiagnostics>((resolve, reject) => {
      this.#pendingDiagnostics.set(requestId, { resolve, reject });
      this.#post({ type: "diagnostics", requestId });
    });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    try {
      this.#post({ type: "dispose" });
    } catch {
      // Worker 可能已不可用
    }
    for (const [, pending] of this.#pendingDiagnostics) {
      pending.reject(new Error("客户端已释放"));
    }
    this.#pendingDiagnostics.clear();
    this.#pendingLoad?.reject(new Error("客户端已释放"));
    this.#pendingLoad = undefined;
    this.#worker.onmessage = null;
    this.#worker.terminate?.();
  }

  #post(message: EmulatorCommand, transfer?: Transferable[]): void {
    if (this.#disposed) return;
    this.#worker.postMessage(message, transfer);
  }

  #handleMessage(message: EmulatorResponse): void {
    if (this.#disposed) return;
    switch (message.type) {
      case "loaded": {
        const pending = this.#pendingLoad;
        if (pending === undefined || pending.requestId !== message.requestId) {
          return;
        }
        this.#pendingLoad = undefined;
        this.#lastState = message.state;
        pending.resolve({
          width: message.info.width,
          height: message.info.height,
          mainName: message.info.mainName,
          extensions: message.info.extensions,
          state: message.state,
          ...(message.fault !== undefined ? { fault: message.fault } : {}),
        });
        this.#callbacks.onState?.({
          state: message.state,
          ...(message.fault !== undefined ? { fault: message.fault } : {}),
          ...(message.exited !== undefined ? { exited: message.exited } : {}),
          ...(message.exitCode !== undefined ? { exitCode: message.exitCode } : {}),
        });
        return;
      }
      case "frame": {
        this.#tickInFlight = false;
        const previousState = this.#lastState;
        this.#lastState = message.state;
        const { type: _type, ...frame } = message;
        void _type;
        this.#callbacks.onFrame?.(frame);
        if (message.state !== previousState) {
          this.#callbacks.onState?.({
            state: message.state,
            ...(message.fault !== undefined ? { fault: message.fault } : {}),
          });
        }
        return;
      }
      case "state": {
        this.#tickInFlight = false;
        this.#lastState = message.state;
        const { type: _type, ...state } = message;
        void _type;
        this.#callbacks.onState?.(state);
        return;
      }
      case "diagnostics": {
        const pending = this.#pendingDiagnostics.get(message.requestId);
        if (pending !== undefined) {
          this.#pendingDiagnostics.delete(message.requestId);
          pending.resolve(message.diagnostics);
        }
        return;
      }
      case "audio": {
        const samples = new Int16Array(message.samples);
        this.#callbacks.onAudio?.(samples, message.format);
        return;
      }
      case "audio-stop": {
        this.#callbacks.onAudioStop?.();
        return;
      }
      case "audio-volume": {
        this.#callbacks.onAudioVolume?.(message.volume);
        return;
      }
      case "error": {
        this.#tickInFlight = false;
        if (message.requestId !== undefined) {
          const pendingLoad = this.#pendingLoad;
          if (pendingLoad !== undefined && pendingLoad.requestId === message.requestId) {
            this.#pendingLoad = undefined;
            pendingLoad.reject(new Error(message.message));
            return;
          }
          const pendingDiagnostics = this.#pendingDiagnostics.get(message.requestId);
          if (pendingDiagnostics !== undefined) {
            this.#pendingDiagnostics.delete(message.requestId);
            pendingDiagnostics.reject(new Error(message.message));
            return;
          }
        }
        this.#callbacks.onError?.(message.message);
        return;
      }
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
