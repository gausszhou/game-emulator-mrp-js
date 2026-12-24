/**
 * MRP 模拟器 —— Worker 侧的会话协议处理（纯逻辑，可在 Node 测试）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `SessionWorkerHost` 不依赖 `self` / `postMessage` 全局对象：通过构造参数注入
 * `post` 回调，由 `session.worker.ts` 在真实 Worker 中接入，测试中用假 `post`
 * 直接驱动同一协议。
 */

import {
  MrpSession,
  type AudioFormat,
  type AudioSink,
  type MrpFrameResult,
  type NetworkDriver,
  type MrpSessionOptions,
  type RealExtAudioPort,
  type RealExtGlyphProvider,
} from "@gausszhou/mrp";
import { BrowserNetworkDriver } from "./networkDriver.ts";
import {
  createPersistentSessionVfs,
  type OpenSandboxStorageOptions,
  type SessionVfsHandle,
} from "../sandboxStorage.ts";
import { isExtSoundPlayable } from "../extSound.ts";
import type {
  EmulatorCommand,
  EmulatorResponse,
  FrameInfo,
  LoadedInfo,
  LoadOptions,
  PixelsPayload,
  StateInfo,
} from "./protocol.ts";

export type WorkerPost = (
  message: EmulatorResponse,
  transfer?: readonly ArrayBuffer[],
) => void;

export interface SessionWorkerHostOptions {
  readonly post: WorkerPost;
  /** 测试可注入会话工厂；默认使用 `MrpSession.create`。 */
  readonly createSession?: (
    options: MrpSessionOptions,
  ) => Promise<MrpSession>;
  /** 测试 / 扩展可注入网络驱动工厂；默认浏览器 WebSocket 驱动。 */
  readonly createNetworkDriver?: () => NetworkDriver;
  /** 真实 ABI 的可选字形提供者；Worker 中由 OffscreenCanvas 生成。 */
  readonly glyphProvider?: RealExtGlyphProvider;
  /** 按包字节预加载存档并注入会话 VFS（默认打开浏览器持久化沙盒存储）。 */
  readonly createSessionVfs?: (
    packageBytes: Uint8Array,
  ) => Promise<SessionVfsHandle>;
  /** 沙盒存储后端偏好与错误回调（未注入工厂时透传适配器）。 */
  readonly sandboxStorage?: OpenSandboxStorageOptions;
}

function pixelsOf(session: MrpSession): PixelsPayload {
  const framebuffer = session.framebuffer;
  const rgba = framebuffer.toRgba();
  // 复制到独立 ArrayBuffer 以便 transfer（不占用/脱离原帧数据）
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

function frameInfoOf(session: MrpSession, includePixels: boolean): FrameInfo {
  const pixels = includePixels ? pixelsOf(session) : undefined;
  return {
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
    ...(pixels !== undefined ? { pixels } : {}),
  };
}

export class SessionWorkerHost {
  readonly #post: WorkerPost;
  readonly #createSession: (
    options: MrpSessionOptions,
  ) => Promise<MrpSession>;
  readonly #createNetworkDriver: () => NetworkDriver;
  readonly #glyphProvider: RealExtGlyphProvider | undefined;
  readonly #createSessionVfs: (
    packageBytes: Uint8Array,
  ) => Promise<SessionVfsHandle>;
  #session: MrpSession | undefined;
  #sessionVfs: SessionVfsHandle | undefined;
  #disposed = false;
  #audioEnabled = true;
  readonly #audioSink: AudioSink;
  readonly #extAudio: RealExtAudioPort;

  constructor(options: SessionWorkerHostOptions) {
    this.#post = options.post;
    this.#createSession = options.createSession ?? MrpSession.create;
    this.#createNetworkDriver =
      options.createNetworkDriver ?? (() => new BrowserNetworkDriver());
    this.#glyphProvider = options.glyphProvider;
    // 运行期自动落盘失败经适配器 onError 转为 error 协议上报（显式 flush 处
    // 不再重复上报，避免一次失败报两次；#runFlush 已调 onError）。
    const reportStorageError = (error: unknown): void => {
      this.#postError(
        `存档落盘失败：${error instanceof Error ? error.message : String(error)}`,
        undefined,
      );
    };
    this.#createSessionVfs =
      options.createSessionVfs ??
      ((packageBytes) =>
        createPersistentSessionVfs(packageBytes, {
          ...(options.sandboxStorage ?? {}),
          onError: options.sandboxStorage?.onError ?? reportStorageError,
        }));
    this.#audioSink = {
      play: (samples, format: AudioFormat) => {
        if (!this.#audioEnabled) return;
        const copy = new Int16Array(samples);
        this.#post(
          { type: "audio", samples: copy.buffer as ArrayBuffer, format },
          [copy.buffer as ArrayBuffer],
        );
      },
      stop: () => {
        this.#post({ type: "audio-stop" });
      },
      setVolume: (volume) => {
        this.#post({ type: "audio-volume", volume });
      },
    };
    this.#extAudio = {
      playSound: (type, data, loop) => {
        if (!this.#audioEnabled) return -1;
        // Worker 无法同步拿到主线程解码结果，但类型不可播放在这里就能判定：
        // 与 WebAudioSink 共用 isExtSoundPlayable，避免 Worker 假成功。
        if (!isExtSoundPlayable(type)) return -1;
        const copy = new Uint8Array(data);
        this.#post(
          {
            type: "ext-sound",
            kind: "play",
            soundType: type,
            loop,
            data: copy.buffer as ArrayBuffer,
          },
          [copy.buffer as ArrayBuffer],
        );
        return 0;
      },
      stopSound: (type) => {
        this.#post({ type: "ext-sound", kind: "stop", soundType: type });
        return 0;
      },
      startShake: (ms) => {
        if (!this.#audioEnabled) return -1;
        this.#post({ type: "ext-shake", kind: "start", ms });
        return 0;
      },
      stopShake: () => {
        this.#post({ type: "ext-shake", kind: "stop" });
        return 0;
      },
    };
  }

  get hasSession(): boolean {
    return this.#session !== undefined && !this.#session.disposed;
  }

  /** 处理一条主线程命令（Worker `onmessage` 中调用；异步完成后返回）。 */
  async handleMessage(command: EmulatorCommand): Promise<void> {
    if (this.#disposed) {
      this.#postError("模拟器 Worker 已释放", "requestId" in command ? command.requestId : undefined);
      return;
    }
    try {
      switch (command.type) {
        case "load":
          await this.#load(command.bytes, command.options, command.requestId);
          return;
        case "start":
          this.#requireSession().start();
          this.#emitSnapshot();
          return;
        case "pause":
          this.#requireSession().pause();
          this.#emitState();
          return;
        case "resume":
          this.#requireSession().resume();
          this.#emitState();
          return;
        case "stop": {
          const session = this.#requireSession();
          session.stop();
          this.#emitState();
          return;
        }
        case "input":
          this.#requireSession().enqueueInput(...command.events);
          return;
        case "step": {
          const session = this.#requireSession();
          if (session.state !== "running") {
            this.#emitState();
            return;
          }
          const frame = session.step(command.timestamp);
          const includePixels = frame.dirtyRegion !== undefined;
          const pixels = includePixels ? pixelsOf(session) : undefined;
          this.#emitFrame(frame, pixels);
          if (session.state !== "running") {
            this.#emitState();
          }
          return;
        }
        case "diagnostics": {
          const session = this.#requireSession();
          this.#post({
            type: "diagnostics",
            requestId: command.requestId,
            diagnostics: session.diagnostics(),
          });
          return;
        }
        case "audio-enabled": {
          this.#audioEnabled = command.enabled;
          if (!command.enabled) {
            this.#post({ type: "audio-stop" });
            this.#post({ type: "ext-shake", kind: "stop" });
          }
          return;
        }
        case "dispose": {
          await this.#disposeCurrentSession();
          this.#post({ type: "state", state: "stopped" });
          return;
        }
      }
    } catch (error) {
      const details = errorDetails(error);
      this.#postError(
        details.message,
        "requestId" in command ? command.requestId : undefined,
        details.stack,
      );
    }
  }

  /** 立即释放当前会话（Worker 卸载 / 终止前调用）；落盘异步继续。 */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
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

  async #load(
    bytes: ArrayBuffer,
    options: LoadOptions | undefined,
    requestId: number,
  ): Promise<void> {
    if (bytes.byteLength === 0) {
      this.#postError("MRP 样本为空", requestId);
      return;
    }
    await this.#disposeCurrentSession();
    const packageBytes = new Uint8Array(bytes);
    const sessionVfs = await this.#createSessionVfs(packageBytes);
    let session: MrpSession;
    try {
      session = await this.#createSession({
      packageBytes,
      ...(options?.frameInstructionBudget !== undefined
        ? { frameInstructionBudget: options.frameInstructionBudget }
        : {}),
      ...(options?.diagnosticsLimit !== undefined
        ? { diagnosticsLimit: options.diagnosticsLimit }
        : {}),
      ...(options?.width !== undefined ? { width: options.width } : {}),
      ...(options?.height !== undefined ? { height: options.height } : {}),
      networkDriver: this.#createNetworkDriver(),
      audio: this.#audioSink,
      extAudio: this.#extAudio,
      ...(this.#glyphProvider !== undefined
        ? { extGlyphProvider: this.#glyphProvider }
        : {}),
      vfs: sessionVfs.vfs,
      });
    } catch (error) {
      await sessionVfs.flush().catch(() => undefined);
      throw error;
    }
    this.#session = session;
    this.#sessionVfs = sessionVfs;
    const info: LoadedInfo = {
      width: session.framebuffer.width,
      height: session.framebuffer.height,
      mainName: session.modules.main ?? null,
      extensions: [...session.modules.extensions],
    };
    this.#post({
      type: "loaded",
      requestId,
      info,
      ...stateInfoOf(session),
    });
  }

  #requireSession(): MrpSession {
    if (this.#session === undefined || this.#session.disposed) {
      throw new Error("尚未加载 MRP 样本");
    }
    return this.#session;
  }

  #emitState(): void {
    const session = this.#requireSession();
    this.#post({ type: "state", ...stateInfoOf(session) });
  }

  #emitSnapshot(): void {
    const session = this.#requireSession();
    const frame = frameInfoOf(session, true);
    this.#post({ type: "frame", ...frame }, frame.pixels !== undefined ? [frame.pixels.rgba] : []);
  }

  #emitFrame(
    frame: MrpFrameResult,
    pixels: PixelsPayload | undefined,
  ): void {
    const info: FrameInfo = {
      frame: frame.frame,
      now: frame.now,
      deltaMs: frame.deltaMs,
      timersFired: frame.timers.length,
      inputsHandled: frame.inputs.length,
      queuedEvents: frame.queuedEvents.length,
      networkEvents: frame.networkEvents.length,
      audioBytes: frame.audioBytes,
      budgetExceeded: frame.budgetExceeded,
      state: this.#requireSession().state,
      ...(frame.dirtyRegion !== undefined ? { dirtyRegion: frame.dirtyRegion } : {}),
      ...(frame.fault !== undefined ? { fault: frame.fault } : {}),
      ...(pixels !== undefined ? { pixels } : {}),
    };
    this.#post(
      { type: "frame", ...info },
      pixels !== undefined ? [pixels.rgba] : [],
    );
  }

  #postError(
    message: string,
    requestId: number | undefined,
    stack?: string,
  ): void {
    this.#post({
      type: "error",
      message,
      ...(requestId !== undefined ? { requestId } : {}),
      ...(stack !== undefined ? { stack } : {}),
    });
  }
}

function errorDetails(error: unknown): {
  readonly message: string;
  readonly stack?: string;
} {
  if (error instanceof Error) {
    return {
      message: error.message || error.name,
      ...(error.stack !== undefined ? { stack: error.stack } : {}),
    };
  }
  return { message: String(error) };
}
