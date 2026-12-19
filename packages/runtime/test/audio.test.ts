/**
 * MRP 模拟器 —— 环形缓冲与音频语义层测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import type { AudioFormat, AudioSink } from "@gausszhou/mrp-pal";
import {
  AudioError,
  AudioService,
  ByteRingBuffer,
  DEFAULT_AUDIO_RING_CAPACITY,
} from "../src/index.ts";

class FakeSink implements AudioSink {
  readonly plays: Array<{ samples: Int16Array; format: AudioFormat }> = [];
  readonly volumes: number[] = [];
  stops = 0;

  play(samples: Int16Array, format: AudioFormat): void {
    this.plays.push({ samples: new Int16Array(samples), format: { ...format } });
  }
  stop(): void {
    this.stops += 1;
  }
  setVolume(volume: number): void {
    this.volumes.push(volume);
  }
}

function bytes(values: readonly number[]): Uint8Array {
  return new Uint8Array(values);
}

describe("字节环形缓冲", () => {
  it("有界读写、回绕与部分写入", () => {
    expect(() => new ByteRingBuffer(0)).toThrow(RangeError);
    expect(() => new ByteRingBuffer(1.5)).toThrow(RangeError);
    const ring = new ByteRingBuffer(5);
    expect(ring.capacity).toBe(5);
    expect(ring.available).toBe(0);
    expect(ring.free).toBe(5);

    expect(ring.write(bytes([1, 2, 3, 4]))).toBe(4);
    expect(ring.available).toBe(4);
    expect(Array.from(ring.read(2))).toEqual([1, 2]);
    expect(ring.available).toBe(2);
    // 回绕写入：剩余 3 字节容量
    expect(ring.write(bytes([5, 6, 7, 8]))).toBe(3);
    expect(ring.available).toBe(5);
    expect(ring.free).toBe(0);
    expect(ring.write(bytes([9]))).toBe(0);
    expect(Array.from(ring.read(10))).toEqual([3, 4, 5, 6, 7]);
    expect(ring.available).toBe(0);
    expect(Array.from(ring.read(1))).toEqual([]);

    ring.write(bytes([1, 2]));
    ring.clear();
    expect(ring.available).toBe(0);
    expect(ring.free).toBe(5);
    expect(() => ring.write([1] as never)).toThrow(TypeError);
    expect(() => ring.read(-1)).toThrow(RangeError);
    expect(() => ring.read(1.5)).toThrow(RangeError);
  });
});

describe("音频语义层", () => {
  it("默认格式、启动校验与写入前状态检查", () => {
    const sink = new FakeSink();
    const audio = new AudioService(sink);
    expect(audio.format).toEqual({ sampleRate: 8000, channels: 1 });
    expect(audio.volume).toBe(100);
    expect(audio.playing).toBe(false);
    expect(audio.ringCapacity).toBe(DEFAULT_AUDIO_RING_CAPACITY);
    expect(audio.flush()).toBe(0);
    try {
      audio.write(bytes([1, 2]));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AudioError);
      expect((error as AudioError).code).toBe("NOT_STARTED");
    }
    for (const [rate, channels] of [
      [0, 1],
      [999, 1],
      [192_001, 1],
      [8000, 0],
      [8000, 3],
      [8000.5, 1],
      [8000, 1.5],
    ]) {
      expect(() => audio.start(rate!, channels!)).toThrow(
        expect.objectContaining({ code: "INVALID_FORMAT" }),
      );
    }
    expect(audio.format).toEqual({ sampleRate: 8000, channels: 1 });
    audio.start(16000, 2);
    expect(audio.format).toEqual({ sampleRate: 16000, channels: 2 });
    expect(audio.playing).toBe(true);
    expect(() => new AudioService(undefined, { ringCapacityBytes: 0 })).toThrow(
      RangeError,
    );
  });

  it("flush 把小端 16 位 PCM 转为 Int16Array 交给 AudioSink，奇数尾字节保留", () => {
    const sink = new FakeSink();
    const audio = new AudioService(sink, { ringCapacityBytes: 4 });
    audio.start(16000, 2);
    // 样本：100, -2, 32767（小端）
    expect(audio.write(bytes([0x64, 0x00, 0xfe, 0xff]))).toBe(4);
    expect(audio.bufferedBytes).toBe(4);
    expect(audio.freeBytes).toBe(0);
    // 缓冲满时只接受剩余容量
    expect(audio.write(bytes([0x01, 0x02]))).toBe(0);
    expect(audio.flush()).toBe(4);
    expect(audio.bufferedBytes).toBe(0);
    expect(sink.plays).toHaveLength(1);
    expect(sink.plays[0]!.format).toEqual({ sampleRate: 16000, channels: 2 });
    expect(Array.from(sink.plays[0]!.samples)).toEqual([100, -2]);

    // 奇数长度：最后一个字节留在缓冲，补齐后再发送
    expect(audio.write(bytes([0x01]))).toBe(1);
    expect(audio.flush()).toBe(0);
    expect(audio.bufferedBytes).toBe(1);
    expect(audio.write(bytes([0x02, 0x03, 0x04]))).toBe(3);
    // 缓冲区容量 4，但只有 4 字节可读；0x0201=513, 0x0403=1027
    expect(audio.flush()).toBe(4);
    expect(Array.from(sink.plays[1]!.samples)).toEqual([513, 1027]);
    expect(audio.flush()).toBe(0);
  });

  it("音量映射到 0..1、停止清空缓冲并通知宿主", () => {
    const sink = new FakeSink();
    const audio = new AudioService(sink);
    audio.start();
    audio.setVolume(50);
    expect(audio.volume).toBe(50);
    audio.setVolume(33.5);
    expect(sink.volumes).toEqual([0.5, 0.335]);
    audio.setVolume(0);
    audio.setVolume(100);
    expect(sink.volumes).toEqual([0.5, 0.335, 0, 1]);
    for (const invalid of [-1, 101, Number.NaN, Infinity, "50" as never]) {
      expect(() => audio.setVolume(invalid)).toThrow(
        expect.objectContaining({ code: "INVALID_VOLUME" }),
      );
    }
    expect(audio.volume).toBe(100);

    audio.write(bytes([1, 2, 3, 4]));
    expect(audio.bufferedBytes).toBe(4);
    audio.stop();
    expect(audio.playing).toBe(false);
    expect(audio.bufferedBytes).toBe(0);
    expect(sink.stops).toBe(1);
    expect(() => audio.write(bytes([1, 2]))).toThrow(
      expect.objectContaining({ code: "NOT_STARTED" }),
    );
    expect(audio.flush()).toBe(0);
  });

  it("没有宿主 AudioSink 时仅缓冲，flush 不取走数据", () => {
    const audio = new AudioService();
    audio.start(11025, 1);
    expect(audio.write(bytes([1, 2, 3, 4]))).toBe(4);
    expect(audio.flush()).toBe(0);
    expect(audio.bufferedBytes).toBe(4);
    audio.stop();
    expect(audio.bufferedBytes).toBe(0);
  });
});
