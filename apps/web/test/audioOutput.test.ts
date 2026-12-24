/**
 * MRP 模拟器 —— Web Audio 输出、重采样与 AudioWorklet 播放队列测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 覆盖流式 PCM 通道（ADR-0008）与真实 `.ext` 整段声音 / 震动通道（ADR-0026）。
 */

import { describe, expect, it } from "vitest";
import { MrpAudioQueue } from "../src/audio/mrp-audio-processor.js";
import {
  pcmToFloatChannels,
  resampleFloatChannels,
  resamplePcmToFloatChannels,
  WebAudioSink,
  type AudioBufferLike,
  type AudioBufferSourceNodeLike,
  type AudioContextLike,
  type AudioHost,
  type AudioWorkletNodeLike,
  type GainNodeLike,
  type WorkletNodeOptions,
} from "../src/audioOutput.ts";

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

describe("AudioWorklet 播放队列（MrpAudioQueue）", () => {
  it("按帧消费多声道块，欠载用静音补齐并计数", () => {
    const queue = new MrpAudioQueue(4);
    expect(queue.push([new Float32Array([1, 2])])).toBe(true);
    expect(
      queue.push([new Float32Array([3, 4]), new Float32Array([5, 6])]),
    ).toBe(true);
    expect(queue.queuedFrames).toBe(4);
    expect(queue.push([new Float32Array([7])])).toBe(false);
    expect(queue.queuedFrames).toBe(4);
    expect(queue.overrunChunks).toBe(1);
    expect(queue.overrunFrames).toBe(1);
    expect(queue.push([])).toBe(false);
    expect(queue.push([new Float32Array(0)])).toBe(false);

    const first = queue.pull(3, 2);
    expect(Array.from(first[0]!)).toEqual([1, 2, 3]);
    expect(Array.from(first[1]!)).toEqual([1, 2, 5]);
    expect(queue.queuedFrames).toBe(1);
    expect(queue.underrunFrames).toBe(0);

    const second = queue.pull(2, 2);
    expect(Array.from(second[0]!)).toEqual([4, 0]);
    expect(Array.from(second[1]!)).toEqual([6, 0]);
    expect(queue.queuedFrames).toBe(0);
    expect(queue.underrunFrames).toBe(1);
    expect(queue.playedFrames).toBe(4);
    expect(queue.stats()).toEqual({
      queuedFrames: 0,
      playedFrames: 4,
      underrunFrames: 1,
      overrunChunks: 1,
      overrunFrames: 1,
      maxFrames: 4,
    });

    // 完整欠载块
    const silent = queue.pull(4, 2);
    expect(Array.from(silent[0]!)).toEqual([0, 0, 0, 0]);
    expect(queue.underrunFrames).toBe(5);
    queue.push([new Float32Array([9])]);
    queue.clear();
    expect(queue.queuedFrames).toBe(0);
    expect(queue.pull(1, 1)[0]![0]).toBe(0);
    expect(queue.underrunFrames).toBe(6);
  });
});

describe("PCM → Float32 与重采样", () => {
  it("转换单 / 双声道有符号 16 位样本并线性重采样", () => {
    const stereo = pcmToFloatChannels(
      Int16Array.from([0, 32767, -32768, 16384]),
      2,
    );
    expect(Array.from(stereo[0]!)).toEqual([0, -1]);
    expect(stereo[1]![0]).toBeCloseTo(32767 / 32768, 6);
    expect(stereo[1]![1]).toBeCloseTo(0.5, 6);
    expect(() => pcmToFloatChannels(Int16Array.from([1]), 0)).toThrow(RangeError);
    expect(() => pcmToFloatChannels(Int16Array.from([1]), 3)).toThrow(RangeError);

    const doubled = resamplePcmToFloatChannels(
      Int16Array.from([0, 16384]),
      1,
      8000,
      16000,
    );
    expect(doubled).toHaveLength(1);
    expect(Array.from(doubled[0]!)).toEqual([0, 0.25, 0.5, 0.5]);
    expect(resamplePcmToFloatChannels(Int16Array.from([0, 16384]), 1, 8000, 8000)[0]!.length).toBe(
      2,
    );
    expect(resampleFloatChannels([new Float32Array(0)], 3)[0]!.length).toBe(3);
    expect(() =>
      resamplePcmToFloatChannels(Int16Array.from([0]), 1, 0, 8000),
    ).toThrow(RangeError);
    expect(() =>
      resamplePcmToFloatChannels(Int16Array.from([0]), 1, 8000, -1),
    ).toThrow(RangeError);
    expect(() => resampleFloatChannels([], -1)).toThrow(RangeError);
  });
});

class FakeGain implements GainNodeLike {
  readonly gain = { value: 1 };
  readonly connected: unknown[] = [];
  connect(destination: unknown): unknown {
    this.connected.push(destination);
    return destination;
  }
  disconnect(): void {}
}

class FakeWorkletNode implements AudioWorkletNodeLike {
  readonly port: {
    postMessage(message: unknown, transfer?: Transferable[]): void;
    onmessage: ((event: { data: unknown }) => void) | null;
  } = {
    postMessage: (message, transfer) => {
      this.messages.push({ message, transfer });
    },
    onmessage: null,
  };
  readonly messages: Array<{ message: unknown; transfer?: Transferable[] }> = [];
  readonly connected: unknown[] = [];
  connect(destination: unknown): unknown {
    this.connected.push(destination);
    return destination;
  }
  disconnect(): void {}
  emitStats(stats: Record<string, number>): void {
    this.port.onmessage?.({ data: { type: "stats", ...stats } });
  }
}

class FakeBuffer implements AudioBufferLike {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly channels: Float32Array[];

  constructor(numberOfChannels: number, length: number, sampleRate: number) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.channels = Array.from({ length: numberOfChannels }, () =>
      new Float32Array(length),
    );
  }

  getChannelData(channel: number): Float32Array {
    return this.channels[channel]!;
  }
}

class FakeBufferSource implements AudioBufferSourceNodeLike {
  buffer: AudioBufferLike | null = null;
  loop = false;
  readonly connected: unknown[] = [];
  startCalls = 0;
  stopCalls = 0;
  disconnectCalls = 0;

  connect(destination: unknown): unknown {
    this.connected.push(destination);
    return destination;
  }

  disconnect(): void {
    this.disconnectCalls += 1;
  }

  start(): void {
    this.startCalls += 1;
  }

  stop(): void {
    this.stopCalls += 1;
  }
}

class FakeContext implements AudioContextLike {
  readonly sampleRate = 16000;
  state = "suspended";
  readonly destination = { name: "destination" };
  readonly addedModules: string[] = [];
  readonly gains: FakeGain[] = [];
  resumeCalls = 0;
  closeCalls = 0;
  readonly buffers: FakeBuffer[] = [];
  readonly sources: FakeBufferSource[] = [];
  readonly decoded: ArrayBuffer[] = [];
  decodeError: Error | undefined;
  addModuleError: Error | undefined;
  moduleDeferred: { resolve: () => void; reject: (error: Error) => void } | undefined;
  readonly audioWorklet = {
    addModule: async (url: string): Promise<void> => {
      this.addedModules.push(url);
      if (this.moduleDeferred !== undefined) {
        await new Promise<void>((resolve, reject) => {
          this.moduleDeferred!.resolve = resolve;
          this.moduleDeferred!.reject = reject;
        });
      }
      if (this.addModuleError !== undefined) throw this.addModuleError;
    },
  };
  createGain(): GainNodeLike {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }
  createBuffer(
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ): AudioBufferLike {
    const buffer = new FakeBuffer(numberOfChannels, length, sampleRate);
    this.buffers.push(buffer);
    return buffer;
  }
  createBufferSource(): AudioBufferSourceNodeLike {
    const source = new FakeBufferSource();
    this.sources.push(source);
    return source;
  }
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike> {
    this.decoded.push(data);
    if (this.decodeError !== undefined) {
      return Promise.reject(this.decodeError);
    }
    return Promise.resolve(new FakeBuffer(1, 2, this.sampleRate));
  }
  resume(): Promise<void> {
    this.resumeCalls += 1;
    this.state = "running";
    return Promise.resolve();
  }
  close(): Promise<void> {
    this.closeCalls += 1;
    this.state = "closed";
    return Promise.resolve();
  }
}

class FakeHost implements AudioHost {
  readonly context = new FakeContext();
  readonly nodes: FakeWorkletNode[] = [];
  readonly options: WorkletNodeOptions[] = [];
  readonly vibrateCalls: number[] = [];
  vibrateResult = true;
  createContextError: Error | undefined;
  createContext(): AudioContextLike {
    if (this.createContextError !== undefined) throw this.createContextError;
    return this.context;
  }
  createWorkletNode(
    _context: AudioContextLike,
    name: string,
    options: WorkletNodeOptions,
  ): AudioWorkletNodeLike {
    expect(name).toBe("mrp-audio");
    this.options.push(options);
    const node = new FakeWorkletNode();
    this.nodes.push(node);
    return node;
  }
  resolveProcessorUrl(): string {
    return "worklet-url.js";
  }
  vibrate(pattern: number): boolean {
    this.vibrateCalls.push(pattern);
    return this.vibrateResult;
  }
}

describe("WebAudioSink", () => {
  it("首次播放懒创建 AudioContext / Gain / AudioWorkletNode，重采样并转移声道缓冲", async () => {
    const host = new FakeHost();
    const sink = new WebAudioSink({ host });
    expect(sink.ready).toBe(false);
    expect(sink.getStats()).toMatchObject({
      ready: false,
      enabled: true,
      volume: 1,
      sentChunks: 0,
    });
    sink.play(Int16Array.from([0, 16384]), { sampleRate: 8000, channels: 1 });
    expect(host.context.addedModules).toEqual(["worklet-url.js"]);
    expect(host.nodes).toHaveLength(0); // worklet 正在异步加载，先进入 pending
    await flush();
    expect(host.nodes).toHaveLength(1);
    const node = host.nodes[0]!;
    expect(host.options[0]).toEqual({
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      processorOptions: { maxQueuedFrames: 16000 },
    });
    expect(node.connected[0]).toBe(host.context.gains[0]);
    expect(host.context.gains[0]!.connected[0]).toBe(host.context.destination);
    expect(host.context.resumeCalls).toBeGreaterThan(0);
    expect(sink.ready).toBe(true);
    expect(sink.contextState).toBe("running");
    const chunk = node.messages.find(
      (entry) =>
        (entry.message as { type?: string }).type === "chunk",
    );
    expect(chunk).toBeDefined();
    const channels = (chunk!.message as { channels: Float32Array[] }).channels;
    expect(channels).toHaveLength(1); // 源为单声道；处理器负责补齐到双声道输出
    expect(channels[0]!.length).toBe(4); // 8k → 16k 重采样
    expect(Array.from(channels[0]!)).toEqual([0, 0.25, 0.5, 0.5]);
    expect(chunk!.transfer).toEqual(
      channels.map((channel) => channel.buffer),
    );
    expect(sink.getStats()).toMatchObject({
      ready: true,
      sentChunks: 1,
      pendingChunks: 0,
      droppedWhenDisabled: 0,
    });
  });

  it("宿主开关 / 音量 / 停止 / 统计消息与处理器统计回报", async () => {
    const host = new FakeHost();
    const sink = new WebAudioSink({ host });
    sink.play(Int16Array.from([1, 2, 3, 4]), { sampleRate: 16000, channels: 1 });
    await flush();
    const node = host.nodes[0]!;
    const gain = host.context.gains[0]!;
    expect(gain.gain.value).toBe(1);
    const chunkCount = (): number =>
      node.messages.filter((entry) => (entry.message as { type?: string }).type === "chunk")
        .length;
    expect(chunkCount()).toBe(1);

    sink.setVolume(0.25);
    expect(gain.gain.value).toBe(0.25);
    sink.setVolume(2);
    expect(sink.volume).toBe(1);
    sink.setVolume(-1);
    expect(sink.volume).toBe(0);
    expect(() => sink.setVolume(Number.NaN)).toThrow(RangeError);
    sink.setVolume(0.75);

    sink.setEnabled(false);
    expect(gain.gain.value).toBe(0);
    expect(
      node.messages.some((entry) => (entry.message as { type?: string }).type === "reset"),
    ).toBe(true);
    sink.play(Int16Array.from([5]), { sampleRate: 16000, channels: 1 });
    expect(chunkCount()).toBe(1);
    expect(sink.getStats().droppedWhenDisabled).toBe(1);
    sink.setEnabled(true);
    expect(gain.gain.value).toBe(0.75);
    sink.play(Int16Array.from([6, 7]), { sampleRate: 16000, channels: 1 });
    expect(chunkCount()).toBe(2);

    sink.stop();
    expect(sink.getStats().pendingChunks).toBe(0);
    sink.requestStats();
    expect(
      node.messages.filter((entry) => (entry.message as { type?: string }).type === "stats"),
    ).toHaveLength(1);
    node.emitStats({
      queuedFrames: 5,
      playedFrames: 20,
      underrunFrames: 2,
      overrunChunks: 1,
      overrunFrames: 4,
      maxFrames: 100,
    });
    expect(sink.getStats()).toMatchObject({
      queuedFrames: 5,
      playedFrames: 20,
      underrunFrames: 2,
      overrunChunks: 1,
      overrunFrames: 4,
      maxFrames: 100,
    });
    sink.dispose();
    expect(host.context.closeCalls).toBe(1);
    sink.play(Int16Array.from([8]), { sampleRate: 16000, channels: 1 });
    expect(chunkCount()).toBe(2); // dispose 后不再播放
  });

  it("worklet 加载失败与缺少 Web Audio 时降级并回调错误", async () => {
    const host = new FakeHost();
    host.context.addModuleError = new Error("worklet load failed");
    const errors: string[] = [];
    const sink = new WebAudioSink({ host, onError: (message) => errors.push(message) });
    sink.play(Int16Array.from([1, 2]), { sampleRate: 16000, channels: 1 });
    await flush();
    expect(errors).toEqual(["worklet load failed"]);
    expect(sink.getStats()).toMatchObject({
      ready: false,
      error: "worklet load failed",
    });
    sink.play(Int16Array.from([3, 4]), { sampleRate: 16000, channels: 1 });
    expect(errors).toHaveLength(1);
    expect(sink.getStats().sentChunks).toBe(0);

    let errorCount = 0;
    const missingHost = new FakeHost();
    missingHost.createContextError = new Error("no AudioContext");
    const missing = new WebAudioSink({
      host: missingHost,
      onError: () => {
        errorCount += 1;
      },
    });
    expect(() =>
      missing.play(Int16Array.from([1]), { sampleRate: 16000, channels: 1 }),
    ).not.toThrow();
    expect(errorCount).toBe(1);
    expect(missing.getStats().error).toBe("no AudioContext");
  });

  it("整段 PCM 声音同步播放、循环、停止与重播替换", async () => {
    const host = new FakeHost();
    const sink = new WebAudioSink({ host });
    const pcm = new Uint8Array(new Int16Array([0, 16384, -32768]).buffer);
    expect(sink.playSound(4, pcm, true)).toBe(0);
    await flush();
    expect(host.context.buffers).toHaveLength(1);
    expect(host.context.buffers[0]).toMatchObject({
      numberOfChannels: 1,
      length: 3,
      sampleRate: 8000,
    });
    expect(Array.from(host.context.buffers[0]!.getChannelData(0))).toEqual([
      0, 0.5, -1,
    ]);
    const first = host.context.sources[0]!;
    expect(first.loop).toBe(true);
    expect(first.startCalls).toBe(1);
    expect(sink.getStats()).toMatchObject({ clipStarted: 1, clipFailed: 0 });

    // 同 type 重播先停旧声
    expect(sink.playSound(4, pcm, false)).toBe(0);
    expect(first.stopCalls).toBe(1);
    expect(host.context.sources).toHaveLength(2);
    expect(host.context.sources[1]!.loop).toBe(false);

    expect(sink.stopSound(4)).toBe(0);
    expect(host.context.sources[1]!.stopCalls).toBe(1);
    expect(sink.stopSound(4)).toBe(0); // 无活动声时幂等成功
    expect(sink.getStats().clipStarted).toBe(2);
  });

  it("整段 MIDI（SMF）由宿主侧合成后送入整段通道，非法 SMF 同步失败", async () => {
    const host = new FakeHost();
    const sink = new WebAudioSink({ host });
    // 单轨：C4 一个音符，96 PPQ，时长 1 拍 = 0.5 秒。
    const smf = Uint8Array.from([
      0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0, 96, // MThd
      0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 12, // MTrk，长度 12
      0x00, 0x90, 60, 100, // noteOn C4
      0x60, 0x80, 60, 0, // noteOff C4（96 tick）
      0x00, 0xff, 0x2f, 0x00, // endOfTrack
      0x00, 0x00, // 补齐到 12 字节（解析器不会读到）
    ]);
    expect(sink.playSound(0, smf, true)).toBe(0);
    expect(host.context.buffers).toHaveLength(1);
    const buffer = host.context.buffers[0]!;
    expect(buffer).toMatchObject({
      numberOfChannels: 2,
      sampleRate: host.context.sampleRate,
    });
    // 0.5 秒 @16 kHz = 8000 帧。
    expect(buffer.length).toBe(8000);
    const left = buffer.getChannelData(0);
    expect(left.some((sample) => Math.abs(sample) > 0.01)).toBe(true);
    expect(host.context.sources[0]!.loop).toBe(true);
    expect(sink.getStats()).toMatchObject({ clipStarted: 1, clipFailed: 0 });

    // 非法 SMF（魔数不对）同步返回 MR_FAILED，不假装播放。
    const broken = new Uint8Array(smf);
    broken[0] = 0x00;
    expect(sink.playSound(0, broken, false)).toBe(-1);
    expect(host.context.sources).toHaveLength(1);
    expect(sink.getStats().clipFailed).toBe(1);

    // 合法但 0 音符的 SMF（只有 tempo + endOfTrack）：必须同步失败，
    // 否则会分配一整段全零缓冲"假装播放"（ADR-0027 决策 4）。
    const silent = Uint8Array.from([
      0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0, 96, // MThd
      0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 11, // MTrk，长度 11
      0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20, // tempo 500000us
      0x83, 0x60, 0xff, 0x2f, 0x00, // 4 拍后 endOfTrack
    ]);
    expect(sink.playSound(0, silent, false)).toBe(-1);
    expect(host.context.buffers).toHaveLength(1);
    expect(sink.getStats().clipFailed).toBe(2);
  });

  it("WAV/MP3 经 decodeAudioData 进入整段通道，AMR/空数据/未启用明确失败", async () => {
    const host = new FakeHost();
    const sink = new WebAudioSink({ host });
    const wav = new TextEncoder().encode("RIFF....WAVE");
    expect(sink.playSound(1, wav, false)).toBe(0);
    await flush();
    expect(host.context.decoded).toHaveLength(1);
    expect(new Uint8Array(host.context.decoded[0]!)).toEqual(wav);
    expect(host.context.sources).toHaveLength(1);
    expect(sink.getStats().clipStarted).toBe(1);

    // AMR / 未知类型没有可用解码器，同步返回 MR_FAILED（ADR-0026）。
    expect(sink.playSound(3, wav, false)).toBe(-1);
    expect(sink.playSound(9, wav, false)).toBe(-1);
    await flush();
    expect(sink.getStats().clipFailed).toBe(2);

    expect(sink.playSound(1, new Uint8Array(0), false)).toBe(-1);
    sink.setEnabled(false);
    expect(sink.playSound(4, wav, false)).toBe(-1);
    expect(sink.getStats().clipFailed).toBe(4);
    sink.dispose();
    expect(sink.playSound(4, wav, false)).toBe(-1);
  });

  it("解码失败计入 clipFailed 且不抛错中断", async () => {
    const host = new FakeHost();
    host.context.decodeError = new Error("bad wav");
    const sink = new WebAudioSink({ host });
    expect(sink.playSound(2, new Uint8Array([1, 2, 3]), false)).toBe(0);
    await flush();
    expect(host.context.sources).toHaveLength(0);
    expect(sink.getStats()).toMatchObject({ clipStarted: 0, clipFailed: 1 });
  });

  it("震动转发 startShake/stopShake，关闭音频时停震", async () => {
    const host = new FakeHost();
    const sink = new WebAudioSink({ host });
    expect(sink.startShake(250)).toBe(0);
    expect(host.vibrateCalls).toEqual([250]);
    expect(sink.getStats().shakeAccepted).toBe(1);
    expect(sink.startShake(0)).toBe(0);
    expect(host.vibrateCalls).toEqual([250, 0]);
    // ms<=0 是停震，不计入「震动被接受」。
    expect(sink.getStats().shakeAccepted).toBe(1);
    expect(sink.stopShake()).toBe(0);
    expect(host.vibrateCalls).toEqual([250, 0, 0]);

    // 无震动硬件的宿主仍假装成功（不计入接受）
    host.vibrateResult = false;
    expect(sink.startShake(100)).toBe(0);
    expect(sink.getStats().shakeAccepted).toBe(1);

    sink.setEnabled(false);
    expect(host.vibrateCalls).toEqual([250, 0, 0, 100, 0]);
  });
});
