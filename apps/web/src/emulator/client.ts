/**
 * MRP 模拟器 —— 主线程模拟器客户端（Worker 路径）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `EmulatorClient` 是 UI 使用的统一接口：
 *   - `WorkerEmulatorClient`：通过 `WorkerLike` 与 `SessionWorkerHost` 通信，
 *     模拟器在 Web Worker 中运行，不阻塞页面主线程；帧像素以 `ArrayBuffer` 转移；
 *   - `LocalEmulatorClient`（见 `localClient.ts`）：无 Worker 时的本地直连回退，
 *     由主线程按需动态加载，避免把模拟器 / Unicorn 核心打进首屏主包。
 */

import type {
  AudioFormat,
  InputEvent,
  SessionDiagnostics,
  SessionFault,
  SessionState,
} from "@gausszhou/mrp";
import type {
  EmulatorCommand,
  EmulatorResponse,
  FrameInfo,
  LoadedInfo,
  LoadOptions,
  StateInfo,
} from "./protocol.ts";

export interface ClientCallbacks {
  readonly onFrame?: (frame: FrameInfo) => void;
  readonly onState?: (state: StateInfo) => void;
  readonly onError?: (message: string, error?: unknown) => void;
  readonly onAudio?: (samples: Int16Array, format: AudioFormat) => void;
  readonly onAudioStop?: () => void;
  readonly onAudioVolume?: (volume: number) => void;
  /**
   * 真实 .ext 整段声音（槽 57/58）；data 为本消息所有权字节。
   * 返回 `MR_SUCCESS(0)` / `MR_FAILED(-1)` 会原样回给 Guest；省略返回值视为 0。
   */
  readonly onExtSound?: (
    kind: "play" | "stop",
    soundType: number,
    data: Uint8Array | undefined,
    loop: boolean,
  ) => number | void;
  /**
   * 真实 .ext 震动（槽 55/56）。返回值同样回给 Guest，省略视为 0。
   */
  readonly onExtShake?: (
    kind: "start" | "stop",
    ms: number | undefined,
  ) => number | void;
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

export interface WorkerErrorEventLike {
  readonly message?: string;
  readonly filename?: string;
  readonly lineno?: number;
  readonly colno?: number;
  readonly error?: unknown;
}

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror?: ((event: WorkerErrorEventLike) => void) | null;
  onmessageerror?: ((event: { data?: unknown }) => void) | null;
  terminate?(): void;
}

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorWithStack(message: string, stack?: string): Error {
  const error = new Error(message);
  if (stack !== undefined) error.stack = stack;
  return error;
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
    worker.onerror = (event) => {
      if (this.#disposed) return;
      const original = event.error instanceof Error ? event.error : undefined;
      const detail = original?.message || event.message || "未知错误";
      const location =
        event.filename !== undefined
          ? `（${event.filename}:${event.lineno ?? 0}:${event.colno ?? 0}）`
          : "";
      const error = errorWithStack(
        `模拟器 Worker 运行时错误：${detail}${location}`,
        original?.stack,
      );
      if (original !== undefined && original.cause !== undefined) {
        error.cause = original.cause;
      }
      this.#fail(error);
    };
    worker.onmessageerror = () => {
      if (this.#disposed) return;
      this.#fail(new Error("模拟器 Worker 消息反序列化失败（messageerror）"));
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
      try {
        this.#post(
          {
            type: "load",
            requestId,
            bytes: copy.buffer,
            ...(Object.keys(options).length > 0 ? { options } : {}),
          },
          [copy.buffer],
        );
      } catch (error) {
        this.#pendingLoad = undefined;
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  start(): void {
    this.#postCommand({ type: "start" });
  }

  pause(): void {
    this.#postCommand({ type: "pause" });
  }

  resume(): void {
    this.#postCommand({ type: "resume" });
  }

  stop(): void {
    this.#postCommand({ type: "stop" });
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
    try {
      this.#post({ type: "step", timestamp });
    } catch (error) {
      this.#tickInFlight = false;
      this.#reportError(error);
    }
  }

  enqueueInput(events: readonly InputEvent[]): void {
    if (this.#disposed || events.length === 0) return;
    this.#postCommand({ type: "input", events: [...events] });
  }

  setAudioEnabled(enabled: boolean): void {
    if (this.#disposed) return;
    this.#postCommand({ type: "audio-enabled", enabled });
  }

  diagnostics(): Promise<SessionDiagnostics> {
    if (this.#disposed) return Promise.reject(new Error("客户端已释放"));
    const requestId = this.#nextRequestId++;
    return new Promise<SessionDiagnostics>((resolve, reject) => {
      this.#pendingDiagnostics.set(requestId, { resolve, reject });
      try {
        this.#post({ type: "diagnostics", requestId });
      } catch (error) {
        this.#pendingDiagnostics.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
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
    this.#worker.onerror = null;
    this.#worker.onmessageerror = null;
    this.#worker.terminate?.();
  }

  #post(message: EmulatorCommand, transfer?: Transferable[]): void {
    if (this.#disposed) return;
    this.#worker.postMessage(message, transfer);
  }

  #postCommand(message: EmulatorCommand): void {
    try {
      this.#post(message);
    } catch (error) {
      this.#reportError(error);
    }
  }

  /** Worker 侧未捕获异常 / 通信失败：拒绝挂起请求并上报给宿主。 */
  #fail(error: Error): void {
    this.#tickInFlight = false;
    const pendingLoad = this.#pendingLoad;
    this.#pendingLoad = undefined;
    pendingLoad?.reject(error);
    for (const [requestId, pending] of this.#pendingDiagnostics) {
      this.#pendingDiagnostics.delete(requestId);
      pending.reject(error);
    }
    this.#reportError(error);
  }

  #reportError(error: unknown): void {
    const normalized =
      error instanceof Error ? error : new Error(errorMessageOf(error));
    if (this.#callbacks.onError !== undefined) {
      this.#callbacks.onError(normalized.message, normalized);
      return;
    }
    throw normalized;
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
      case "ext-sound": {
        const data =
          message.data !== undefined ? new Uint8Array(message.data) : undefined;
        this.#callbacks.onExtSound?.(
          message.kind,
          message.soundType,
          data,
          message.loop ?? false,
        );
        return;
      }
      case "ext-shake": {
        this.#callbacks.onExtShake?.(message.kind, message.ms);
        return;
      }
      case "error": {
        this.#tickInFlight = false;
        const error = errorWithStack(message.message, message.stack);
        if (message.requestId !== undefined) {
          const pendingLoad = this.#pendingLoad;
          if (pendingLoad !== undefined && pendingLoad.requestId === message.requestId) {
            this.#pendingLoad = undefined;
            pendingLoad.reject(error);
            return;
          }
          const pendingDiagnostics = this.#pendingDiagnostics.get(message.requestId);
          if (pendingDiagnostics !== undefined) {
            this.#pendingDiagnostics.delete(message.requestId);
            pendingDiagnostics.reject(error);
            return;
          }
        }
        this.#reportError(error);
        return;
      }
    }
  }
}
