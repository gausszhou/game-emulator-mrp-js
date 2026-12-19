/**
 * MRP 模拟器 —— 音频语义层（环形缓冲 + 宿主 AudioSink）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * Guest 写入的 PCM 字节（有符号 16 位小端）先进入有界环形缓冲；
 * 宿主主循环调用 `flush()` 时把缓冲数据转成 `Int16Array` 交给
 * `AudioSink.play()`（浏览器侧由 Web Audio 实现）。缓冲区满时 `write()`
 * 只接受剩余容量并返回实际写入字节数，多余部分由 Guest 重试。
 */

import type { AudioFormat, AudioSink } from "@gausszhou/mrp-pal";
import { ByteRingBuffer } from "./ringBuffer.ts";

export const DEFAULT_AUDIO_RING_CAPACITY = 64 * 1024;
export const DEFAULT_AUDIO_SAMPLE_RATE = 8000;
export const DEFAULT_AUDIO_CHANNELS = 1;
export const MIN_AUDIO_SAMPLE_RATE = 1000;
export const MAX_AUDIO_SAMPLE_RATE = 192_000;

export type AudioErrorCode = "NOT_STARTED" | "INVALID_FORMAT" | "INVALID_VOLUME";

export class AudioError extends Error {
  readonly code: AudioErrorCode;

  constructor(message: string, code: AudioErrorCode) {
    super(message);
    this.name = "AudioError";
    this.code = code;
  }
}

export interface AudioServiceOptions {
  /** 环形缓冲字节容量，默认 64 KiB。 */
  readonly ringCapacityBytes?: number;
  readonly sampleRate?: number;
  readonly channels?: number;
}

function validateFormat(sampleRate: number, channels: number): AudioFormat {
  if (
    !Number.isInteger(sampleRate) ||
    sampleRate < MIN_AUDIO_SAMPLE_RATE ||
    sampleRate > MAX_AUDIO_SAMPLE_RATE
  ) {
    throw new AudioError(
      `采样率非法：${String(sampleRate)}（允许 ${MIN_AUDIO_SAMPLE_RATE}..${MAX_AUDIO_SAMPLE_RATE}）`,
      "INVALID_FORMAT",
    );
  }
  if (!Number.isInteger(channels) || channels < 1 || channels > 2) {
    throw new AudioError(
      `声道数非法：${String(channels)}（只支持 1 或 2）`,
      "INVALID_FORMAT",
    );
  }
  return { sampleRate, channels };
}

export class AudioService {
  readonly #sink: AudioSink | undefined;
  readonly #ring: ByteRingBuffer;
  #format: AudioFormat;
  #volume = 100;
  #playing = false;

  constructor(sink?: AudioSink, options: AudioServiceOptions = {}) {
    this.#sink = sink;
    this.#ring = new ByteRingBuffer(
      options.ringCapacityBytes ?? DEFAULT_AUDIO_RING_CAPACITY,
    );
    this.#format = validateFormat(
      options.sampleRate ?? DEFAULT_AUDIO_SAMPLE_RATE,
      options.channels ?? DEFAULT_AUDIO_CHANNELS,
    );
  }

  get format(): AudioFormat {
    return { ...this.#format };
  }

  /** 音量（0..100）。 */
  get volume(): number {
    return this.#volume;
  }

  get playing(): boolean {
    return this.#playing;
  }

  get bufferedBytes(): number {
    return this.#ring.available;
  }

  get freeBytes(): number {
    return this.#ring.free;
  }

  get ringCapacity(): number {
    return this.#ring.capacity;
  }

  /** 开始播放（设置 PCM 格式并进入可写入状态）；不自动清空缓冲。 */
  start(
    sampleRate: number = DEFAULT_AUDIO_SAMPLE_RATE,
    channels: number = DEFAULT_AUDIO_CHANNELS,
  ): void {
    this.#format = validateFormat(sampleRate, channels);
    this.#playing = true;
  }

  /**
   * 写入 PCM 字节到环形缓冲；返回实际接受的字节数（可能小于 `bytes.length`）。
   *
   * 未 `start()` 时抛出 `AudioError("NOT_STARTED")`。
   */
  write(bytes: Uint8Array): number {
    if (!this.#playing) {
      throw new AudioError("音频尚未启动（请先调用 audioStart）", "NOT_STARTED");
    }
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError("AudioService.write 需要 Uint8Array");
    }
    return this.#ring.write(bytes);
  }

  /**
   * 把缓冲中的完整 16 位采样（偶数长度）交给宿主 AudioSink。
   *
   * 返回传给宿主的字节数；奇数尾字节留在缓冲中等下一次写入补齐。
   */
  flush(): number {
    if (!this.#playing || this.#sink === undefined) return 0;
    const available = this.#ring.available;
    const evenBytes = available - (available % 2);
    if (evenBytes === 0) return 0;
    const data = this.#ring.read(evenBytes);
    const sampleCount = evenBytes / 2;
    const samples = new Int16Array(sampleCount);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let index = 0; index < sampleCount; index += 1) {
      samples[index] = view.getInt16(index * 2, true);
    }
    this.#sink.play(samples, this.format);
    return evenBytes;
  }

  /** 停止播放并清空缓冲（同时通知宿主 AudioSink.stop）。 */
  stop(): void {
    this.#playing = false;
    this.#ring.clear();
    this.#sink?.stop();
  }

  /** 设置音量（0..100），并映射到宿主 `AudioSink.setVolume(0..1)`。 */
  setVolume(volume: number): void {
    if (
      typeof volume !== "number" ||
      !Number.isFinite(volume) ||
      volume < 0 ||
      volume > 100
    ) {
      throw new AudioError(
        `音量非法：${String(volume)}（允许 0..100）`,
        "INVALID_VOLUME",
      );
    }
    this.#volume = volume;
    this.#sink?.setVolume(volume / 100);
  }
}
