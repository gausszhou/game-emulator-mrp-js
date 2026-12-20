/**
 * MRP 模拟器 —— 合成音频样本在本地客户端与 Worker 协议中的端到端验证。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  AbiBridge,
  CODE_START,
  MrpRuntime,
  type AudioFormat,
} from "@gausszhou/mrp";
import { ArmProgramBuilder } from "../../../packages/runtime/test/armAsm.ts";
import { buildSyntheticPackage } from "../../../packages/mrp/test/pkg.ts";
import type {
  EmulatorCommand,
  EmulatorResponse,
  FrameInfo,
} from "../src/emulator/protocol.ts";
import { SessionWorkerHost } from "../src/emulator/sessionHost.ts";
import { WorkerEmulatorClient, type WorkerLike } from "../src/emulator/client.ts";
import { LocalEmulatorClient } from "../src/emulator/localClient.ts";

const MAIN_BASE = CODE_START + 4096;
const PCM_ADDR = MAIN_BASE + 0x300;
const FRAME_BUDGET = 200_000;
const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

let symbolsPromise: Promise<Record<string, number>> | undefined;

function audioSymbols(): Promise<Record<string, number>> {
  if (symbolsPromise === undefined) {
    symbolsPromise = (async () => {
      const bridge = await AbiBridge.create();
      let runtime: MrpRuntime | undefined;
      try {
        runtime = new MrpRuntime({ bridge });
        const map: Record<string, number> = {};
        for (const name of runtime.apiNames()) {
          map[name] = runtime.apiAddress(name)!;
        }
        return map;
      } finally {
        runtime?.dispose();
        if (!bridge.closed) bridge.close();
      }
    })();
  }
  return symbolsPromise;
}

/** 合成主程序：audioStart(8000,1) → audioWrite(PCM 4 字节) → audioSetVolume(50)。 */
async function buildAudioPackage(): Promise<Uint8Array> {
  const symbols = await audioSymbols();
  const program = new ArmProgramBuilder(MAIN_BASE);
  program.movReg(5, 14);
  program.callWithArgs("mr_audioStart", [8000, 1]);
  program.callWithArgs("mr_audioWrite", [PCM_ADDR, 4]);
  program.callWithArgs("mr_audioSetVolume", [50]);
  program.bx(5);
  const code = program.compile((name) => {
    const address = symbols[name];
    if (address === undefined) throw new Error(`未知符号：${name}`);
    return address;
  });
  const blob = new Uint8Array(0x304);
  blob.set(code, 0);
  // Int16 小端：[1000, -1000]
  blob.set(new Uint8Array([0xe8, 0x03, 0x18, 0xfc]), 0x300);
  return buildSyntheticPackage([{ name: "main.bin", data: blob }]);
}

describe("合成音频样本：本地客户端回调", () => {
  it("主程序启动音频并写 PCM/音量；首帧 flush 触发 onAudio 播放", async () => {
    const audio: Array<{ samples: number[]; format: AudioFormat }> = [];
    const volumes: number[] = [];
    const frames: FrameInfo[] = [];
    let stops = 0;
    const client = new LocalEmulatorClient({
      onFrame: (frame) => frames.push(frame),
      onAudio: (samples, format) =>
        audio.push({ samples: Array.from(samples), format }),
      onAudioVolume: (volume) => volumes.push(volume),
      onAudioStop: () => {
        stops += 1;
      },
    });
    try {
      const loaded = await client.load(await buildAudioPackage(), {
        frameInstructionBudget: FRAME_BUDGET,
      });
      expect(loaded.state).toBe("ready");
      client.start();
      // 主程序初始化阶段调用 mr_audioSetVolume(50) → 宿主音量 0.5
      expect(volumes).toContain(0.5);
      // 主程序只写缓冲，尚未 flush 给宿主
      expect(audio).toEqual([]);

      const base = performance.now();
      client.tick(base + 10);
      expect(audio).toHaveLength(1);
      expect(audio[0]).toEqual({
        samples: [1000, -1000],
        format: { sampleRate: 8000, channels: 1 },
      });
      expect(frames.at(-1)).toMatchObject({
        frame: 1,
        audioBytes: 4,
        state: "running",
      });

      client.setAudioEnabled(false);
      expect(stops).toBeGreaterThanOrEqual(1);
    } finally {
      client.dispose();
    }
  });
});

class BridgedWorker implements WorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  host: SessionWorkerHost | undefined;
  readonly transfers: Array<readonly ArrayBuffer[] | undefined> = [];
  postMessage(message: unknown): void {
    const command = message as EmulatorCommand;
    queueMicrotask(() => {
      void this.host?.handleMessage(command);
    });
  }
  terminate(): void {
    this.host?.dispose();
  }
  deliver(message: EmulatorResponse, transfer?: readonly ArrayBuffer[]): void {
    this.transfers.push(transfer);
    this.onmessage?.({ data: message });
  }
}

describe("合成音频样本：Worker 协议与音频消息", () => {
  it("音频块经 transfer 发送；音量 / stop / 开关消息按协议传递", async () => {
    const worker = new BridgedWorker();
    const messages: EmulatorResponse[] = [];
    worker.host = new SessionWorkerHost({
      post: (message, transfer) => {
        messages.push(message);
        worker.deliver(message, transfer);
      },
    });
    const audio: Array<{ samples: number[]; format: AudioFormat }> = [];
    const volumes: number[] = [];
    const frames: FrameInfo[] = [];
    let stops = 0;
    const client = new WorkerEmulatorClient(worker, {
      onFrame: (frame) => frames.push(frame),
      onAudio: (samples, format) =>
        audio.push({ samples: Array.from(samples), format }),
      onAudioVolume: (volume) => volumes.push(volume),
      onAudioStop: () => {
        stops += 1;
      },
    });
    try {
      await client.load(await buildAudioPackage(), {
        frameInstructionBudget: FRAME_BUDGET,
      });
      client.start();
      await flush();
      expect(volumes).toContain(0.5);
      const base = performance.now();
      client.tick(base + 10);
      await flush();

      expect(audio).toEqual([
        { samples: [1000, -1000], format: { sampleRate: 8000, channels: 1 } },
      ]);
      expect(frames.at(-1)).toMatchObject({ audioBytes: 4, state: "running" });
      const audioMessageIndex = messages.findIndex(
        (message) => message.type === "audio",
      );
      expect(audioMessageIndex).toBeGreaterThanOrEqual(0);
      const audioMessage = messages[audioMessageIndex] as Extract<
        EmulatorResponse,
        { type: "audio" }
      >;
      expect(audioMessage.format).toEqual({ sampleRate: 8000, channels: 1 });
      expect(Array.from(new Int16Array(audioMessage.samples))).toEqual([
        1000, -1000,
      ]);
      // 对应的 postMessage 调用带有 transfer list
      expect(worker.transfers[audioMessageIndex]).toEqual([
        audioMessage.samples,
      ]);

      const stopsBefore = stops;
      client.setAudioEnabled(false);
      await flush();
      expect(stops).toBeGreaterThan(stopsBefore);
      expect(messages.some((message) => message.type === "audio-stop")).toBe(
        true,
      );
    } finally {
      client.dispose();
    }
  });
});
