/**
 * MRP 模拟器 —— HLE 运行时：字体 / 音频 / 网络 API 与生命周期测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { AbiBridge, CODE_START, readUint32 } from "@gausszhou/mrp-core";
import type { AudioFormat, AudioSink } from "@gausszhou/mrp-pal";
import {
  BitmapFont,
  MrpRuntime,
  NET_ERROR,
  SOCKET_STATE,
  type GlyphBitmap,
  type MrpRuntimeOptions,
  type NetworkDriver,
} from "../src/index.ts";
import {
  ArmProgramBuilder,
  installProgram,
  writeGuestString,
} from "./armAsm.ts";

const SCRATCH = CODE_START + 0x40000;
const AUX = CODE_START + 0x2000;
const MINUS_ONE = 0xffff_ffff;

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

class FakeDriver implements NetworkDriver {
  connects: Array<[number, number, number, number]> = [];
  sends: Array<[number, number[]]> = [];
  closes: number[] = [];
  connect(id: number, ip: number, port: number, type: number): void {
    this.connects.push([id, ip, port, type]);
  }
  send(id: number, data: Uint8Array): void {
    this.sends.push([id, Array.from(data)]);
  }
  close(id: number): void {
    this.closes.push(id);
  }
}

async function withRuntime<T>(
  options: Partial<Omit<MrpRuntimeOptions, "bridge">>,
  fn: (bridge: AbiBridge, runtime: MrpRuntime) => Promise<T> | T,
): Promise<T> {
  const bridge = await AbiBridge.create();
  let runtime: MrpRuntime | undefined;
  try {
    runtime = new MrpRuntime({ bridge, ...options });
    return await fn(bridge, runtime);
  } finally {
    runtime?.dispose();
    if (!bridge.closed) bridge.close();
  }
}

const GLYPH_A: GlyphBitmap = {
  width: 3,
  height: 5,
  advance: 4,
  rows: [0b010, 0b101, 0b111, 0b101, 0b101],
};

describe("HLE 运行时：字体 API", () => {
  it("配置 BitmapFont 时 Guest 文本绘制落到帧缓冲；未配置字体时返回 -1", async () => {
    const font = new BitmapFont({ glyphs: { 65: GLYPH_A }, lineHeight: 6 });
    await withRuntime({ font, width: 8, height: 8 }, (bridge, runtime) => {
      writeGuestString(bridge, SCRATCH, "A");
      const program = new ArmProgramBuilder(CODE_START);
      program.callWithArgs("mr_clearScreen", [0]);
      program.callWithArgs("mr_drawText", [1, 1, SCRATCH, 0xf800]);
      const main = installProgram(bridge, program);
      expect(main.run().reason).toBe("until");
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "mr_drawText",
        result: 0,
      });
      expect(runtime.framebuffer.getPixel(2, 1)).toBe(0xf800);
      expect(runtime.framebuffer.getPixel(1, 2)).toBe(0xf800);
      expect(runtime.framebuffer.getPixel(0, 0)).toBe(0);

      // 非法文本地址返回 -1
      const bad = new ArmProgramBuilder(AUX);
      bad.callWithArgs("mr_drawText", [0, 0, 0, 0xffff]);
      const badProgram = installProgram(bridge, bad);
      expect(badProgram.run().reason).toBe("until");
      expect(bridge.recentCalls.at(-1)?.result).toBe(MINUS_ONE);
    });

    await withRuntime({ font: (codePoint) => (codePoint === 65 ? GLYPH_A : undefined), width: 8, height: 8 }, (bridge, runtime) => {
      writeGuestString(bridge, SCRATCH, "A");
      const program = new ArmProgramBuilder(CODE_START);
      program.callWithArgs("mr_drawText", [0, 0, SCRATCH, 0x07e0]);
      const main = installProgram(bridge, program);
      expect(main.run().reason).toBe("until");
      expect(bridge.recentCalls.at(-1)?.result).toBe(0);
      expect(runtime.framebuffer.getPixel(1, 0)).toBe(0x07e0);
    });

    await withRuntime({ width: 8, height: 8 }, (bridge) => {
      writeGuestString(bridge, SCRATCH, "A");
      const program = new ArmProgramBuilder(CODE_START);
      program.callWithArgs("mr_drawText", [0, 0, SCRATCH, 0x07e0]);
      const main = installProgram(bridge, program);
      expect(main.run().reason).toBe("until");
      expect(bridge.recentCalls.at(-1)?.result).toBe(MINUS_ONE);
    });
  });
});

describe("HLE 运行时：音频 API", () => {
  it("Guest 启动音频、写入 PCM、设置音量；宿主 flushAudio 交给 AudioSink", async () => {
    const sink = new FakeSink();
    await withRuntime({ audio: sink, audioRingCapacityBytes: 4 }, (bridge, runtime) => {
      const pcm = SCRATCH + 0x100;
      // 小端 16 位样本：100, -2
      bridge.cpu.writeMemory(pcm, new Uint8Array([0x64, 0x00, 0xfe, 0xff]));
      const program = new ArmProgramBuilder(CODE_START);
      program.callWithArgs("mr_audioWrite", [pcm, 4]); // 未 start → -1
      program.callWithArgs("mr_audioStart", [16000, 1]);
      program.callWithArgs("mr_audioWrite", [pcm, 4]);
      program.callWithArgs("mr_audioWrite", [pcm, 2]); // 缓冲已满 → 0
      program.callWithArgs("mr_audioSetVolume", [50]);
      program.callWithArgs("mr_audioSetVolume", [101]); // 越界 → -1
      const main = installProgram(bridge, program);
      expect(main.run().reason).toBe("until");
      expect(bridge.recentCalls.slice(-6).map((call) => call.result)).toEqual([
        MINUS_ONE,
        0,
        4,
        0,
        0,
        MINUS_ONE,
      ]);
      expect(runtime.audio.playing).toBe(true);
      expect(runtime.audio.bufferedBytes).toBe(4);
      expect(sink.volumes).toEqual([0.5]);

      expect(runtime.flushAudio()).toBe(4);
      expect(sink.plays).toHaveLength(1);
      expect(sink.plays[0]!.format).toEqual({ sampleRate: 16000, channels: 1 });
      expect(Array.from(sink.plays[0]!.samples)).toEqual([100, -2]);
      expect(runtime.audio.bufferedBytes).toBe(0);
      expect(runtime.flushAudio()).toBe(0);

      const stop = new ArmProgramBuilder(AUX);
      stop.callWithArgs("mr_audioStop", []);
      stop.callWithArgs("mr_audioWrite", [pcm, 4]); // 停止后 → -1
      stop.callWithArgs("mr_audioStart", [0, 1]); // 非法采样率 → -1
      stop.callWithArgs("mr_audioStart", [8000, 3]); // 非法声道 → -1
      const stopProgram = installProgram(bridge, stop);
      expect(stopProgram.run().reason).toBe("until");
      expect(bridge.recentCalls.slice(-4).map((call) => call.result)).toEqual([
        0,
        MINUS_ONE,
        MINUS_ONE,
        MINUS_ONE,
      ]);
      expect(sink.stops).toBe(1);
    });
  });
});

describe("HLE 运行时：网络 API", () => {
  it("Guest 创建 / 连接 Socket，宿主完成连接并喂数据，Guest 收发与关闭", async () => {
    const driver = new FakeDriver();
    await withRuntime({ networkDriver: driver }, (bridge, runtime) => {
      const program = new ArmProgramBuilder(CODE_START);
      program.callWithArgs("mr_socket", [1, 6]);
      program.callWithArgs("mr_connect", [1, 0xc0a8_0101, 8080, 2]);
      program.callWithArgs("mr_getSocketState", [1]);
      const main = installProgram(bridge, program);
      expect(main.run().reason).toBe("until");
      expect(bridge.recentCalls.slice(-3).map((call) => call.result)).toEqual([
        1, 0, SOCKET_STATE.CONNECTING,
      ]);
      expect(driver.connects).toEqual([[1, 0xc0a8_0101, 8080, 2]]);

      // 宿主侧完成连接并喂入 "hello"
      expect(runtime.network.completeConnect(1, true)).toBe(true);
      expect(
        runtime.network.receive(1, new TextEncoder().encode("hello")),
      ).toBe(5);

      const receiveBuffer = SCRATCH + 0x100;
      const receiveBuffer2 = SCRATCH + 0x120;
      const sendBuffer = SCRATCH + 0x200;
      bridge.cpu.writeMemory(sendBuffer, new TextEncoder().encode("ping"));
      const second = new ArmProgramBuilder(AUX);
      second.callWithArgs("mr_getSocketState", [1]);
      second.callWithArgs("mr_recv", [1, receiveBuffer, 2]);
      second.callWithArgs("mr_recv", [1, receiveBuffer2, 10]);
      second.callWithArgs("mr_send", [1, sendBuffer, 4]);
      second.callWithArgs("mr_recv", [1, receiveBuffer, 4]); // 无数据 → 0
      second.callWithArgs("mr_getSocketState", [99]);
      second.callWithArgs("mr_recv", [99, receiveBuffer, 4]);
      second.callWithArgs("mr_send", [1, 0, 1]); // 未映射读取 → INVALID_ARGUMENT
      second.callWithArgs("mr_closeSocket", [1]);
      second.callWithArgs("mr_closeSocket", [1]);
      const run = installProgram(bridge, second);
      expect(run.run().reason).toBe("until");
      expect(bridge.recentCalls.slice(-10).map((call) => call.result)).toEqual([
        SOCKET_STATE.CONNECTED,
        2,
        3,
        4,
        0,
        NET_ERROR.INVALID_SOCKET >>> 0,
        NET_ERROR.INVALID_SOCKET >>> 0,
        NET_ERROR.INVALID_ARGUMENT >>> 0,
        0,
        NET_ERROR.INVALID_SOCKET >>> 0,
      ]);
      const decode = (address: number, length: number): string =>
        new TextDecoder().decode(bridge.cpu.readMemory(address, length));
      expect(decode(receiveBuffer, 2)).toBe("he");
      expect(decode(receiveBuffer2, 3)).toBe("llo");
      expect(driver.sends).toEqual([[1, [112, 105, 110, 103]]]);
      expect(driver.closes).toEqual([1]);
      expect(runtime.network.socketCount).toBe(0);
      expect(readUint32(bridge.cpu, receiveBuffer) & 0xffff).toBe(
        "h".charCodeAt(0) | ("e".charCodeAt(0) << 8),
      );
    });
  });

  it("mr_getSocketError 返回连接错误码，未知 Socket 返回 INVALID_SOCKET", async () => {
    await withRuntime({}, (bridge, runtime) => {
      const program = new ArmProgramBuilder(CODE_START);
      program.callWithArgs("mr_socket", [1, 6]);
      program.callWithArgs("mr_connect", [1, 0xc0a8_0101, 8080, 0]);
      program.callWithArgs("mr_getSocketError", [1]); // 尚未失败 → 0
      program.callWithArgs("mr_getSocketError", [99]); // 未知 Socket
      const main = installProgram(bridge, program);
      expect(main.run().reason).toBe("until");
      expect(bridge.recentCalls.slice(-4).map((call) => call.result)).toEqual([
        1,
        0,
        0,
        NET_ERROR.INVALID_SOCKET >>> 0,
      ]);
      expect(runtime.network.completeConnect(1, false, NET_ERROR.TIMEOUT)).toBe(
        true,
      );
      const second = new ArmProgramBuilder(AUX);
      second.callWithArgs("mr_getSocketError", [1]);
      const run = installProgram(bridge, second);
      expect(run.run().reason).toBe("until");
      expect(bridge.recentCalls.at(-1)?.result).toBe(
        NET_ERROR.TIMEOUT >>> 0,
      );
    });
  });
});

describe("HLE 运行时：构造函数与 dispose", () => {
  it("拒绝非法 / 已关闭的桥接器；dispose 清理定时器、音频与 Socket", async () => {
    const bridge = await AbiBridge.create();
    expect(() => new MrpRuntime({ bridge: {} as never })).toThrow(TypeError);
    const sink = new FakeSink();
    const runtime = new MrpRuntime({ bridge, audio: sink });
    expect(() => new MrpRuntime({ bridge })).toThrow(); // 重复注册同名 API

    const program = new ArmProgramBuilder(CODE_START);
    program.callWithArgs("mr_timerAdd", [100, 0, CODE_START]);
    const socket = new ArmProgramBuilder(AUX);
    socket.callWithArgs("mr_socket", [1, 6]);
    socket.callWithArgs("mr_connect", [1, 1, 2, 0]);
    const p1 = installProgram(bridge, program);
    expect(p1.run().reason).toBe("until");
    const p2 = installProgram(bridge, socket);
    expect(p2.run().reason).toBe("until");
    expect(runtime.timers.size).toBe(1);
    expect(runtime.network.socketCount).toBe(1);

    runtime.dispose();
    runtime.dispose();
    expect(runtime.timers.size).toBe(0);
    expect(runtime.network.socketCount).toBe(0);
    expect(sink.stops).toBe(1);
    expect(runtime.dispatchEvent(1)).toBeNull();
    expect(runtime.exited).toBe(false);

    bridge.close();
    expect(() => new MrpRuntime({ bridge })).toThrow(/已关闭/);
  });
});
