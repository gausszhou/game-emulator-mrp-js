/**
 * MRP 模拟器 —— Web Audio 输出、重采样与 AudioWorklet 播放队列测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { MrpAudioQueue } from "../src/audio/mrp-audio-processor.js";
import {
  pcmToFloatChannels,
  resampleFloatChannels,
  resamplePcmToFloatChannels,
  WebAudioSink,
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

class FakeContext implements AudioContextLike {
  readonly sampleRate = 16000;
  state = "suspended";
  readonly destination = { name: "destination" };
  readonly addedModules: string[] = [];
  readonly gains: FakeGain[] = [];
  resumeCalls = 0;
  closeCalls = 0;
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
});
