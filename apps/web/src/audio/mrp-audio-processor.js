/**
 * MRP 模拟器 —— AudioWorklet 处理器与宿主侧播放队列。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 该文件同时作为：
 *   1. `AudioContext.audioWorklet.addModule()` 加载的模块脚本（通过 `?url` 导入）；
 *   2. Node 测试可直接 import 的 ESM 模块（导出 `MrpAudioQueue`，仅当
 *      `registerProcessor` / `AudioWorkletProcessor` 存在时才注册处理器）。
 *
 * 播放队列行为：
 *   - 主线程把已重采样到 AudioContext 采样率的 Float32 声道块发送到处理器；
 *   - `push()` 在超过最大可缓冲帧数时丢弃整块并累计 overrun（上溢）；
 *   - `pull()` 在数据不足时用静音补齐并累计欠载帧数（underrun）；
 *   - 处理器每 24 个渲染块（约 0.5s @48kHz）主动回报一次统计，也可由主线程
 *    发送 `{ type: "stats" }` 按需查询。
 */

export class MrpAudioQueue {
  constructor(maxFrames = 48000) {
    this.maxFrames = Math.max(1, Math.floor(maxFrames));
    this.chunks = [];
    this.queuedFrames = 0;
    this.playedFrames = 0;
    this.underrunFrames = 0;
    this.overrunChunks = 0;
    this.overrunFrames = 0;
  }

  push(channels) {
    if (!Array.isArray(channels) || channels.length === 0) return false;
    const first = channels[0];
    const frames = first !== undefined && first.length !== undefined ? first.length : 0;
    if (frames <= 0) return false;
    if (this.queuedFrames + frames > this.maxFrames) {
      this.overrunChunks += 1;
      this.overrunFrames += frames;
      return false;
    }
    const normalized = channels.map((channel) =>
      channel instanceof Float32Array
        ? channel.slice()
        : Float32Array.from(channel),
    );
    this.chunks.push({ channels: normalized, offset: 0 });
    this.queuedFrames += frames;
    return true;
  }

  pull(frameCount, channelCount = 2) {
    const outputChannels = Math.max(1, channelCount);
    const out = Array.from(
      { length: outputChannels },
      () => new Float32Array(frameCount),
    );
    let filled = 0;
    while (filled < frameCount && this.chunks.length > 0) {
      const head = this.chunks[0];
      const frames = head.channels[0].length;
      const available = frames - head.offset;
      const take = Math.min(frameCount - filled, available);
      for (let channel = 0; channel < outputChannels; channel += 1) {
        const source =
          head.channels[Math.min(channel, head.channels.length - 1)] ??
          head.channels[0];
        out[channel].set(source.subarray(head.offset, head.offset + take), filled);
      }
      head.offset += take;
      filled += take;
      this.queuedFrames -= take;
      if (head.offset >= frames) this.chunks.shift();
    }
    if (filled < frameCount) this.underrunFrames += frameCount - filled;
    this.playedFrames += filled;
    return out;
  }

  clear() {
    this.chunks.length = 0;
    this.queuedFrames = 0;
  }

  stats() {
    return {
      queuedFrames: this.queuedFrames,
      playedFrames: this.playedFrames,
      underrunFrames: this.underrunFrames,
      overrunChunks: this.overrunChunks,
      overrunFrames: this.overrunFrames,
      maxFrames: this.maxFrames,
    };
  }
}

if (
  typeof registerProcessor === "function" &&
  typeof AudioWorkletProcessor !== "undefined"
) {
  class MrpAudioProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const requested =
        options && options.processorOptions
          ? options.processorOptions.maxQueuedFrames
          : undefined;
      this.queue = new MrpAudioQueue(
        typeof requested === "number" && requested > 0
          ? requested
          : Math.floor(sampleRate * 1),
      );
      this.blocks = 0;
      this.port.onmessage = (event) => {
        const message = event.data || {};
        if (message.type === "chunk" && Array.isArray(message.channels)) {
          this.queue.push(message.channels);
        } else if (message.type === "reset") {
          this.queue.clear();
        } else if (message.type === "stats") {
          this.port.postMessage({ type: "stats", ...this.queue.stats() });
        }
      };
    }

    process(_inputs, outputs) {
      const output = outputs[0];
      if (!output || output.length === 0) return true;
      const frames = output[0].length;
      const data = this.queue.pull(frames, output.length);
      for (let channel = 0; channel < output.length; channel += 1) {
        output[channel].set(data[channel]);
      }
      this.blocks += 1;
      if (this.blocks % 24 === 0) {
        this.port.postMessage({ type: "stats", ...this.queue.stats() });
      }
      return true;
    }
  }
  registerProcessor("mrp-audio", MrpAudioProcessor);
}
