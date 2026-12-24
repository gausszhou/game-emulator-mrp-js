/**
 * MRP 模拟器 —— Web Audio 输出（AudioWorklet 播放队列 + 重采样 + 宿主开关）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `WebAudioSink` 实现 `@gausszhou/mrp-pal` 的 `AudioSink`：
 *   - 首次播放时懒创建 `AudioContext`（自动播放策略要求用户手势，页面「启动」
 *     按钮已产生交互）、`GainNode` 与 `AudioWorkletNode`（处理器名 `mrp-audio`）；
 *   - Guest PCM（有符号 16 位小端、1–2 声道）先转换为 Float32 声道并在主线程线性
 *     重采样到 `AudioContext.sampleRate`，再通过 MessagePort 发送到 AudioWorklet；
 *   - 处理器内的 `MrpAudioQueue` 负责上溢（超过 maxQueuedSeconds 丢弃整块并计数）
 *     与欠载（静音补齐并计数），定期向主线程回报统计；
 *   - `setEnabled()` 作为宿主音频开关：关闭时增益置 0、清空待发送队列与处理器
 *     队列，并丢弃后续到达的 PCM；`setVolume()` 映射 Guest 音量到增益；
 *   - 真实 .ext 整段声音（`playSound`/`stopSound`）与震动（`startShake`/
 *     `stopShake`）走独立的 `AudioBufferSourceNode` 通道与 `navigator.vibrate`
 *     （见 ADR-0026），不占用 PCM 流式队列；MIDI 由宿主侧 SMF 合成器渲染
 *     （见 ADR-0027），AMR 无解码器时明确失败。
 *
 * 与浏览器 API 的接触通过可注入的 `AudioHost` 抽象完成，Node 测试可用假实现。
 */

import type { AudioFormat, AudioSink } from "@gausszhou/mrp";
import {
  EXT_SOUND_MIDI,
  EXT_SOUND_PCM,
  isExtSoundPlayable,
} from "./extSound.ts";
import { parseMidiScore } from "./midi/smf.ts";
import { renderMidiScore } from "./midi/synth.ts";
import type { MrpAudioStats } from "./audio/mrp-audio-processor.js";
import processorUrl from "./audio/mrp-audio-processor.js?url";

export interface AudioParamLike {
  value: number;
}

export interface GainNodeLike {
  readonly gain: AudioParamLike;
  connect(destination: unknown): unknown;
  disconnect?(): void;
}

export interface AudioBufferLike {
  readonly sampleRate: number;
  readonly length: number;
  readonly numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

export interface AudioBufferSourceNodeLike {
  buffer: AudioBufferLike | null;
  loop: boolean;
  connect(destination: unknown): unknown;
  disconnect?(): void;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface AudioWorkletPortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface AudioWorkletNodeLike {
  readonly port: AudioWorkletPortLike;
  connect(destination: unknown): unknown;
  disconnect?(): void;
}

export interface AudioContextLike {
  readonly sampleRate: number;
  readonly state?: string;
  readonly destination: unknown;
  readonly audioWorklet: { addModule(url: string): Promise<void> };
  createGain(): GainNodeLike;
  createBuffer?(numberOfChannels: number, length: number, sampleRate: number): AudioBufferLike;
  createBufferSource?(): AudioBufferSourceNodeLike;
  decodeAudioData?(data: ArrayBuffer): Promise<AudioBufferLike>;
  resume?(): Promise<void>;
  close?(): Promise<void>;
}

export interface WorkletNodeOptions {
  readonly numberOfInputs: number;
  readonly numberOfOutputs: number;
  readonly outputChannelCount: readonly number[];
  readonly processorOptions: { readonly maxQueuedFrames: number };
}

export interface AudioHost {
  createContext(): AudioContextLike;
  createWorkletNode(
    context: AudioContextLike,
    name: string,
    options: WorkletNodeOptions,
  ): AudioWorkletNodeLike;
  resolveProcessorUrl(): string;
  /** 真机震动（`navigator.vibrate`）；返回是否被接受。缺失时视为不可用。 */
  vibrate?(pattern: number): boolean;
}

export interface WebAudioSinkOptions {
  readonly host?: AudioHost;
  /** 处理器最大缓冲秒数（上溢阈值），默认 1 秒。 */
  readonly maxQueuedSeconds?: number;
  /** 初始化/播放失败时回调（只回调一次）。 */
  readonly onError?: (message: string) => void;
}

export interface WebAudioSinkStats extends MrpAudioStats {
  readonly ready: boolean;
  readonly enabled: boolean;
  readonly volume: number;
  readonly contextState: string;
  readonly pendingChunks: number;
  readonly sentChunks: number;
  readonly droppedWhenDisabled: number;
  readonly droppedOverflowChunks: number;
  readonly error: string | undefined;
  /** 整段声音（真实 .ext mr_playSound）成功启动次数。 */
  readonly clipStarted: number;
  /** 整段声音启动失败次数（解码失败 / 类型不支持 / 上下文不可用）。 */
  readonly clipFailed: number;
  /** 震动被宿主接受的次数。 */
  readonly shakeAccepted: number;
}

const DEFAULT_MAX_QUEUED_SECONDS = 1;

function defaultAudioHost(): AudioHost {
  return {
    createContext(): AudioContextLike {
      if (typeof AudioContext === "undefined") {
        throw new Error("当前环境没有 Web Audio API（AudioContext）");
      }
      return new AudioContext() as unknown as AudioContextLike;
    },
    createWorkletNode(context, name, options): AudioWorkletNodeLike {
      return new AudioWorkletNode(
        context as unknown as BaseAudioContext,
        name,
        {
          numberOfInputs: options.numberOfInputs,
          numberOfOutputs: options.numberOfOutputs,
          outputChannelCount: [...options.outputChannelCount],
          processorOptions: options.processorOptions,
        },
      ) as unknown as AudioWorkletNodeLike;
    },
    resolveProcessorUrl(): string {
      return processorUrl;
    },
    vibrate(pattern: number): boolean {
      if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") {
        return false;
      }
      try {
        return navigator.vibrate(pattern);
      } catch {
        return false;
      }
    },
  };
}

function assertChannels(channels: number): void {
  if (!Number.isInteger(channels) || channels < 1 || channels > 2) {
    throw new RangeError(`声道数非法：${String(channels)}（只支持 1 或 2）`);
  }
}

/** 有符号 16 位交错 PCM → 每声道 Float32（归一化到 [-1, 1)）。 */
export function pcmToFloatChannels(
  samples: Int16Array,
  channels: number,
): Float32Array[] {
  assertChannels(channels);
  const frames = Math.floor(samples.length / channels);
  const output = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      output[channel]![frame] = (samples[frame * channels + channel] ?? 0) / 32768;
    }
  }
  return output;
}

/** 线性插值重采样到指定帧数；空输入返回静音（或空）声道。 */
export function resampleFloatChannels(
  channels: readonly Float32Array[],
  targetFrames: number,
): Float32Array[] {
  if (!Number.isInteger(targetFrames) || targetFrames < 0) {
    throw new RangeError(`targetFrames 必须是非负整数：${String(targetFrames)}`);
  }
  if (channels.length === 0) return [];
  const source = channels[0]!;
  const sourceFrames = source.length;
  if (sourceFrames === 0) {
    return channels.map(() => new Float32Array(targetFrames));
  }
  if (targetFrames === sourceFrames) {
    return channels.map((channel) => channel.slice());
  }
  const ratio = sourceFrames / targetFrames;
  return channels.map((channel) => {
    const output = new Float32Array(targetFrames);
    for (let index = 0; index < targetFrames; index += 1) {
      const position = index * ratio;
      const lower = Math.min(sourceFrames - 1, Math.floor(position));
      const upper = Math.min(sourceFrames - 1, lower + 1);
      const fraction = position - lower;
      const a = channel[lower] ?? 0;
      const b = channel[upper] ?? a;
      output[index] = a + (b - a) * fraction;
    }
    return output;
  });
}

/** PCM（有符号 16 位）→ Float32 声道并重采样到目标采样率。 */
export function resamplePcmToFloatChannels(
  samples: Int16Array,
  channels: number,
  sourceRate: number,
  targetRate: number,
): Float32Array[] {
  assertChannels(channels);
  if (!Number.isFinite(sourceRate) || sourceRate <= 0) {
    throw new RangeError(`sourceRate 非法：${String(sourceRate)}`);
  }
  if (!Number.isFinite(targetRate) || targetRate <= 0) {
    throw new RangeError(`targetRate 非法：${String(targetRate)}`);
  }
  const floats = pcmToFloatChannels(samples, channels);
  if (sourceRate === targetRate) return floats;
  const frames = floats[0]?.length ?? 0;
  if (frames === 0) return floats;
  const targetFrames = Math.max(1, Math.round((frames * targetRate) / sourceRate));
  return resampleFloatChannels(floats, targetFrames);
}

const INITIAL_STATS: MrpAudioStats = {
  queuedFrames: 0,
  playedFrames: 0,
  underrunFrames: 0,
  overrunChunks: 0,
  overrunFrames: 0,
  maxFrames: 0,
};

/**
 * 把 SMF 字节解析并合成为 `AudioBuffer`（ADR-0027）。
 *
 * 解析失败（非法 / 不可信结构）、乐谱一个音符都没有（合法但静音的 SMF，例如只有
 * tempo 与 endOfTrack）或渲染出 0 帧时返回 `null`，调用方据此同步返回 `MR_FAILED`。
 * 0 音符必须判失败：否则会分配一整段全零缓冲「假装播放」，正是 ADR-0026 否决的
 * 那种把静默失败伪装成成功的做法。渲染采样率跟随宿主上下文，避免多一次重采样。
 *
 * `createBuffer` 由调用方绑定后传入：宿主上下文可能没有该方法（见 `AudioHost` 的可选
 * 声明），由 `#startClip` 统一判定一次并享受类型收窄，不在每条分支重复守卫。
 */
function renderMidiBuffer(
  context: AudioContextLike,
  createBuffer: (channels: number, length: number, sampleRate: number) => AudioBufferLike,
  data: ArrayBuffer,
): AudioBufferLike | null {
  let rendered: ReturnType<typeof renderMidiScore>;
  try {
    const score = parseMidiScore(new Uint8Array(data));
    // 先判音符数再渲染：0 音符时省掉整段分配（41 秒双声道约 14 MB）。
    if (score.notes.length === 0) return null;
    rendered = renderMidiScore(score, { sampleRate: context.sampleRate });
  } catch {
    // 非法 SMF 或内存不足：交给调用方计入 clipFailed。
    return null;
  }
  if (rendered.frames <= 0) return null;
  if (rendered.renderedNotes <= 0) return null;
  const buffer = createBuffer(
    rendered.channels.length,
    Math.max(1, rendered.frames),
    rendered.sampleRate,
  );
  for (let index = 0; index < rendered.channels.length; index += 1) {
    buffer.getChannelData(index).set(rendered.channels[index] ?? new Float32Array(0));
  }
  return buffer;
}

export class WebAudioSink implements AudioSink {
  readonly #host: AudioHost;
  readonly #maxQueuedSeconds: number;
  readonly #onError: ((message: string) => void) | undefined;
  #context: AudioContextLike | undefined;
  #gain: GainNodeLike | undefined;
  #node: AudioWorkletNodeLike | undefined;
  #initFailed = false;
  #error: string | undefined;
  #pending: Float32Array[][] = [];
  #pendingFrames = 0;
  #enabled = true;
  #volume = 1;
  #maxPendingFrames = 0;
  #sentChunks = 0;
  #droppedWhenDisabled = 0;
  #droppedOverflowChunks = 0;
  #lastStats: MrpAudioStats = INITIAL_STATS;
  #disposed = false;
  #clips = new Map<number, AudioBufferSourceNodeLike>();
  #clipStarted = 0;
  #clipFailed = 0;
  #shakeAccepted = 0;

  constructor(options: WebAudioSinkOptions = {}) {
    this.#host = options.host ?? defaultAudioHost();
    this.#maxQueuedSeconds =
      options.maxQueuedSeconds ?? DEFAULT_MAX_QUEUED_SECONDS;
    if (!Number.isFinite(this.#maxQueuedSeconds) || this.#maxQueuedSeconds <= 0) {
      throw new RangeError(
        `maxQueuedSeconds 必须是正数：${String(this.#maxQueuedSeconds)}`,
      );
    }
    this.#onError = options.onError;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get volume(): number {
    return this.#volume;
  }

  get ready(): boolean {
    return this.#node !== undefined;
  }

  get contextState(): string {
    return this.#context?.state ?? "uninitialized";
  }

  setEnabled(enabled: boolean): void {
    if (this.#disposed) return;
    this.#enabled = enabled;
    this.#applyGain();
    if (!enabled) {
      this.#pending = [];
      this.#pendingFrames = 0;
      this.#postControl({ type: "reset" });
      this.#stopClips();
      this.#host.vibrate?.(0);
    }
  }

  setVolume(volume: number): void {
    if (typeof volume !== "number" || !Number.isFinite(volume)) {
      throw new RangeError(`音量必须是有限数字：${String(volume)}`);
    }
    this.#volume = Math.min(1, Math.max(0, volume));
    this.#applyGain();
  }

  play(samples: Int16Array, format: AudioFormat): void {
    if (this.#disposed || !this.#enabled) {
      this.#droppedWhenDisabled += 1;
      return;
    }
    const context = this.#ensureContext();
    if (context === null) return;
    let channels: Float32Array[];
    try {
      channels = resamplePcmToFloatChannels(
        samples,
        format.channels,
        format.sampleRate,
        context.sampleRate,
      );
    } catch (error) {
      this.#fail(error instanceof Error ? error.message : String(error));
      return;
    }
    const frames = channels[0]?.length ?? 0;
    if (frames === 0) return;
    if (this.#node !== undefined) {
      this.#sendChunk(channels);
    } else {
      this.#pending.push(channels);
      this.#pendingFrames += frames;
      while (this.#pendingFrames > this.#maxPendingFrames && this.#pending.length > 0) {
        const dropped = this.#pending.shift();
        if (dropped !== undefined) {
          this.#pendingFrames -= dropped[0]?.length ?? 0;
          this.#droppedOverflowChunks += 1;
        }
      }
    }
    if (typeof context.resume === "function") {
      try {
        void context.resume().catch(() => {
          // 自动播放策略阻止时保持静默，等待下一次用户手势
        });
      } catch {
        // 某些实现返回非 Promise
      }
    }
  }

  stop(): void {
    this.#pending = [];
    this.#pendingFrames = 0;
    this.#postControl({ type: "reset" });
    this.#stopClips();
  }

  requestStats(): void {
    this.#postControl({ type: "stats" });
  }

  getStats(): WebAudioSinkStats {
    return {
      ...this.#lastStats,
      ready: this.#node !== undefined,
      enabled: this.#enabled,
      volume: this.#volume,
      contextState: this.contextState,
      pendingChunks: this.#pending.length,
      sentChunks: this.#sentChunks,
      droppedWhenDisabled: this.#droppedWhenDisabled,
      droppedOverflowChunks: this.#droppedOverflowChunks,
      error: this.#error,
      clipStarted: this.#clipStarted,
      clipFailed: this.#clipFailed,
      shakeAccepted: this.#shakeAccepted,
    };
  }

  /**
   * 整段声音播放（真实 .ext `mr_playSound`，槽 57）：type 0=MIDI、1=WAV、
   * 2=MP3、3=AMR、4=PCM（8 kHz 16 位小端单声道）。MIDI(0) 由宿主的 SMF
   * 合成器离线渲染成缓冲（ADR-0027），WAV/MP3 经 `decodeAudioData` 异步解码，
   * PCM 按 8 kHz 单声道同步建缓冲；AMR 与未知类型没有解码器，同步返回 -1
   * （不假装播放，见 ADR-0026）。
   * 同 type 再次播放会先停掉旧声，`loop` 时循环。
   * 返回 0（MR_SUCCESS）/ -1（MR_FAILED），与参考固件一致。
   */
  playSound(type: number, data: Uint8Array, loop: boolean): number {
    if (this.#disposed || !this.#enabled) {
      this.#clipFailed += 1;
      return -1;
    }
    if (data.length === 0) {
      this.#clipFailed += 1;
      return -1;
    }
    // AMR(3) 与未知类型没有可用解码器：类型在同步阶段即可判定，直接失败，
    // 不让 Guest 误以为已播放（ADR-0026「被否决的备选」）。
    if (!isExtSoundPlayable(type)) {
      this.#clipFailed += 1;
      return -1;
    }
    const context = this.#ensureContext();
    if (context === null) {
      this.#clipFailed += 1;
      return -1;
    }
    const gain = this.#gain;
    if (gain === undefined || typeof context.createBufferSource !== "function") {
      this.#clipFailed += 1;
      return -1;
    }
    try {
      const copy = new ArrayBuffer(data.byteLength);
      new Uint8Array(copy).set(data);
      if (!this.#startClip(context, gain, type, copy, loop)) {
        this.#clipFailed += 1;
        return -1;
      }
      return 0;
    } catch {
      this.#clipFailed += 1;
      return -1;
    }
  }

  /** 停止指定类型的整段声音（`mr_stopSound`，槽 58）。 */
  stopSound(type: number): number {
    const source = this.#clips.get(type);
    if (source === undefined) return 0;
    this.#clips.delete(type);
    try {
      source.stop();
    } catch {
      // 已结束的源重复 stop 忽略
    }
    try {
      source.disconnect?.();
    } catch {
      // 忽略断开失败
    }
    return 0;
  }

  /**
   * 启动震动（`mr_startShake`，槽 55）：`ms > 0` 震动，`ms <= 0` 停止。
   * `shakeAccepted` 只统计真正启动震动的次数——`ms <= 0` 是停震，不算「接受」。
   */
  startShake(ms: number): number {
    const starting = ms > 0;
    let accepted = false;
    try {
      accepted = this.#host.vibrate?.(starting ? ms : 0) ?? false;
    } catch {
      accepted = false;
    }
    if (starting && accepted) this.#shakeAccepted += 1;
    // 无震动硬件时假装成功，避免 Guest 因返回值走失败分支（桌面端常态）。
    return 0;
  }

  /** 停止震动（`mr_stopShake`，槽 56）。 */
  stopShake(): number {
    try {
      this.#host.vibrate?.(0);
    } catch {
      // 忽略
    }
    return 0;
  }

  /**
   * 分派整段声音；返回是否已交给浏览器（同步失败返回 false，让 `playSound`
   * 同步返回 `MR_FAILED`）。WAV/MP3 的解码仍异步，解码失败只计入 `clipFailed`。
   */
  #startClip(
    context: AudioContextLike,
    gain: GainNodeLike,
    type: number,
    data: ArrayBuffer,
    loop: boolean,
  ): boolean {
    const start = (buffer: AudioBufferLike): void => {
      if (this.#disposed || !this.#enabled) {
        this.#clipFailed += 1;
        return;
      }
      this.stopSound(type);
      const source = context.createBufferSource!();
      source.buffer = buffer;
      source.loop = loop;
      source.connect(gain);
      source.start();
      this.#clips.set(type, source);
      this.#clipStarted += 1;
      this.#resumeContext(context);
    };
    // PCM / MIDI 都同步建 `AudioBuffer`，缺 `createBuffer` 时统一在这里失败，
    // 不必每个分支各判一次。绑定一次同时把可选方法收窄成可调用签名。
    const createBuffer = context.createBuffer?.bind(context);
    if (type === EXT_SOUND_PCM) {
      // MR_SOUND_PCM：8 kHz 16 位小端单声道，按整段解码（短片段循环用）。
      if (createBuffer === undefined) return false;
      const samples = new Int16Array(
        data,
        0,
        Math.floor(data.byteLength / 2),
      );
      const frames = samples.length;
      const buffer = createBuffer(1, Math.max(1, frames), 8000);
      const channel = buffer.getChannelData(0);
      for (let index = 0; index < frames; index += 1) {
        channel[index] = (samples[index] ?? 0) / 32768;
      }
      start(buffer);
      return true;
    }
    if (type === EXT_SOUND_MIDI) {
      // SMF：浏览器没有通用 MIDI 合成器，宿主自行渲染成两条 Float32 声道
      // （ADR-0027）。渲染是同步 CPU 计算，真实样本最长约 60 秒 ≈ 270 ms；
      // 解析失败 / 无可播放音符都算失败，让 Guest 看到 -1 而不是假装播放。
      if (createBuffer === undefined) return false;
      const buffer = renderMidiBuffer(context, createBuffer, data);
      if (buffer === null) return false;
      start(buffer);
      return true;
    }
    // 调用方已把类型收窄到 WAV/MP3（其余类型同步失败，见 `playSound`）。
    if (typeof context.decodeAudioData !== "function") return false;
    void context.decodeAudioData(data).then(
      (buffer) => start(buffer),
      () => {
        this.#clipFailed += 1;
      },
    );
    return true;
  }

  #resumeContext(context: AudioContextLike): void {
    if (typeof context.resume !== "function") return;
    try {
      void context.resume().catch(() => {
        // 自动播放策略阻止时保持静默，等待下一次播放尝试
      });
    } catch {
      this.#clipFailed += 1;
    }
  }

  #stopClips(): void {
    for (const source of this.#clips.values()) {
      try {
        source.stop();
      } catch {
        // 忽略
      }
      try {
        source.disconnect?.();
      } catch {
        // 忽略
      }
    }
    this.#clips.clear();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#pending = [];
    this.#pendingFrames = 0;
    this.#stopClips();
    try {
      this.#node?.disconnect?.();
      this.#gain?.disconnect?.();
    } catch {
      // 节点可能已断开
    }
    const context = this.#context;
    this.#context = undefined;
    this.#gain = undefined;
    this.#node = undefined;
    if (context !== undefined && typeof context.close === "function") {
      try {
        void context.close().catch(() => {
          // 忽略关闭错误
        });
      } catch {
        // 忽略同步关闭错误
      }
    }
  }

  #ensureContext(): AudioContextLike | null {
    if (this.#initFailed) return null;
    if (this.#context !== undefined) return this.#context;
    try {
      const context = this.#host.createContext();
      const gain = context.createGain();
      this.#context = context;
      this.#gain = gain;
      this.#maxPendingFrames = Math.max(
        1,
        Math.floor(context.sampleRate * this.#maxQueuedSeconds),
      );
      this.#applyGain();
      gain.connect(context.destination);
      void this.#initializeWorklet(context, gain);
      return context;
    } catch (error) {
      this.#fail(error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  async #initializeWorklet(
    context: AudioContextLike,
    gain: GainNodeLike,
  ): Promise<void> {
    try {
      await context.audioWorklet.addModule(this.#host.resolveProcessorUrl());
      if (this.#disposed) return;
      const node = this.#host.createWorkletNode(context, "mrp-audio", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          maxQueuedFrames: Math.max(
            1,
            Math.floor(context.sampleRate * this.#maxQueuedSeconds),
          ),
        },
      });
      node.port.onmessage = (event) => {
        const data = event.data as
          | ({ type?: string } & Partial<MrpAudioStats>)
          | undefined;
        if (data?.type !== "stats") return;
        this.#lastStats = {
          queuedFrames: data.queuedFrames ?? 0,
          playedFrames: data.playedFrames ?? 0,
          underrunFrames: data.underrunFrames ?? 0,
          overrunChunks: data.overrunChunks ?? 0,
          overrunFrames: data.overrunFrames ?? 0,
          maxFrames: data.maxFrames ?? 0,
        };
      };
      node.connect(gain);
      this.#node = node;
      const pending = this.#pending;
      this.#pending = [];
      this.#pendingFrames = 0;
      for (const channels of pending) this.#sendChunk(channels);
    } catch (error) {
      this.#fail(error instanceof Error ? error.message : String(error));
    }
  }

  #sendChunk(channels: Float32Array[]): void {
    const node = this.#node;
    if (node === undefined) return;
    const transfers = channels.map((channel) => channel.buffer as ArrayBuffer);
    node.port.postMessage({ type: "chunk", channels }, transfers);
    this.#sentChunks += 1;
  }

  #postControl(message: { readonly type: "reset" | "stats" }): void {
    this.#node?.port.postMessage(message);
  }

  #applyGain(): void {
    if (this.#gain !== undefined) {
      this.#gain.gain.value = this.#enabled ? this.#volume : 0;
    }
  }

  #fail(message: string): void {
    if (this.#initFailed) return;
    this.#initFailed = true;
    this.#error = message;
    this.#pending = [];
    this.#pendingFrames = 0;
    this.#onError?.(message);
  }
}
