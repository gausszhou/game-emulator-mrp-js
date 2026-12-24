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
  type RealExtAudioPort,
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
import {
  createPersistentSessionVfs,
  type OpenSandboxStorageOptions,
  type SessionVfsHandle,
} from "../sandboxStorage.ts";

function pixelsOf(session: MrpSession): PixelsPayload {
  const framebuffer = session.framebuffer;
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

export interface LocalEmulatorClientOptions {
  /** 按包字节预加载存档并注入会话 VFS（默认打开浏览器持久化沙盒存储）。 */
  readonly createSessionVfs?: (
    packageBytes: Uint8Array,
  ) => Promise<SessionVfsHandle>;
  /** 沙盒存储后端偏好与错误回调（未注入工厂时透传适配器）。 */
  readonly sandboxStorage?: OpenSandboxStorageOptions;
}

/**
 * 构造 Local（同线程）路径的真实 `.ext` 音频端口。
 *
 * 与 Worker 路径的关键差异：Local 与宿主回调同线程，`onExtSound` 的返回值
 * （例如 `WebAudioSink` 对 AMR 或非法 SMF 返回的 `MR_FAILED`）可以**同步**回给
 * Guest；Worker 路径跨线程拿不到解码 / 渲染结果，只能按类型判定可播放性
 * （`isExtSoundPlayable`）。返回值省略时按 `MR_SUCCESS(0)` 处理。
 */
export function createLocalExtAudioPort(
  callbacks: ClientCallbacks,
  audioEnabled: () => boolean,
): RealExtAudioPort {
  return {
    playSound: (type, data, loop) => {
      if (!audioEnabled()) return -1;
      return callbacks.onExtSound?.("play", type, new Uint8Array(data), loop) ?? 0;
    },
    stopSound: (type) =>
      callbacks.onExtSound?.("stop", type, undefined, false) ?? 0,
    startShake: (ms) => {
      if (!audioEnabled()) return -1;
      return callbacks.onExtShake?.("start", ms) ?? 0;
    },
    stopShake: () => callbacks.onExtShake?.("stop", undefined) ?? 0,
  };
}

/** 本地直连客户端（无 Worker 时使用，也用于 Node 端测试）。 */
export class LocalEmulatorClient implements EmulatorClient {
  readonly kind = "local" as const;
  readonly #callbacks: ClientCallbacks;
  readonly #createSessionVfs: (
    packageBytes: Uint8Array,
  ) => Promise<SessionVfsHandle>;
  #session: MrpSession | undefined;
  #sessionVfs: SessionVfsHandle | undefined;
  #loadCounter = 0;
  #audioEnabled = true;
  #audioSink: AudioSink | undefined;
  readonly #glyphProvider = createCanvasGlyphProvider();

  constructor(
    callbacks: ClientCallbacks = {},
    options: LocalEmulatorClientOptions = {},
  ) {
    this.#callbacks = callbacks;
    // 运行期自动落盘失败经适配器 onError 上报（flush 失败时适配器已调 onError，
    // 显式 flush 处不再重复上报，避免一次失败报两次）。
    const reportStorageError = (error: unknown): void => {
      const message = `存档落盘失败：${error instanceof Error ? error.message : String(error)}`;
      if (this.#callbacks.onError !== undefined) {
        this.#callbacks.onError(message, error);
      } else {
        // eslint-disable-next-line no-console
        console.error(message, error);
      }
    };
    this.#createSessionVfs =
      options.createSessionVfs ??
      ((packageBytes) =>
        createPersistentSessionVfs(packageBytes, {
          ...(options.sandboxStorage ?? {}),
          onError: options.sandboxStorage?.onError ?? reportStorageError,
        }));
  }

  get session(): MrpSession | undefined {
    return this.#session;
  }

  get sessionVfs(): SessionVfsHandle | undefined {
    return this.#sessionVfs;
  }

  async load(bytes: Uint8Array, options: LoadOptions = {}): Promise<LoadResult> {
    await this.#disposeCurrentSession();
    const sessionVfs = await this.#createSessionVfs(new Uint8Array(bytes));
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
    const extAudio = createLocalExtAudioPort(this.#callbacks, () =>
      this.#audioEnabled,
    );
    const createOptions: MrpSessionOptions = {
      packageBytes: new Uint8Array(bytes),
      vfs: sessionVfs.vfs,
      audio: audioSink,
      extAudio,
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
    let session: MrpSession;
    try {
      session = await MrpSession.create(createOptions);
    } catch (error) {
      await sessionVfs.flush().catch(() => undefined);
      throw error;
    }
    this.#session = session;
    this.#sessionVfs = sessionVfs;
    this.#loadCounter += 1;
    const state = stateInfoOf(session);
    this.#callbacks.onState?.(state);
    return {
      width: session.framebuffer.width,
      height: session.framebuffer.height,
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
    if (!enabled) {
      this.#audioSink?.stop();
      this.#callbacks.onExtShake?.("stop", undefined);
    }
  }

  async diagnostics(): Promise<SessionDiagnostics> {
    const session = this.#session;
    if (session === undefined) {
      throw new Error("尚未加载 MRP 样本");
    }
    return session.diagnostics();
  }

  dispose(): void {
    void this.#disposeCurrentSession();
  }

  async #disposeCurrentSession(): Promise<void> {
    const sessionVfs = this.#sessionVfs;
    this.#session?.dispose();
    this.#session = undefined;
    this.#sessionVfs = undefined;
    if (sessionVfs !== undefined) {
      // 落盘失败时适配器已通过 onError 上报一次，这里只吞掉 flush 的拒绝，
      // 避免与适配器回调双重上报。
      await sessionVfs.flush().catch(() => undefined);
    }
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
