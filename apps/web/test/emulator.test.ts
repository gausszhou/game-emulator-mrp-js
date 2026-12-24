/**
 * MRP 模拟器 —— 主线程客户端与 Worker 协议测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  MrpSessionOptions,
  NetworkDriver,
  NetworkHost,
} from "@gausszhou/mrp";
import type {
  EmulatorCommand,
  EmulatorResponse,
  FrameInfo,
  PixelsPayload,
  StateInfo,
} from "../src/emulator/protocol.ts";
import { SessionWorkerHost } from "../src/emulator/sessionHost.ts";
import {
  WorkerEmulatorClient,
  type WorkerErrorEventLike,
  type WorkerLike,
} from "../src/emulator/client.ts";
import {
  LocalEmulatorClient,
  createLocalExtAudioPort,
} from "../src/emulator/localClient.ts";

const demoPath = join(
  import.meta.dirname,
  "..",
  "public",
  "samples",
  "hello.mrp",
);
const demoBytes = new Uint8Array(readFileSync(demoPath));

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

function rgbaPixel(
  pixels: PixelsPayload,
  x: number,
  y: number,
): [number, number, number, number] {
  const data = new Uint8ClampedArray(pixels.rgba);
  const offset = (y * pixels.width + x) * 4;
  return [data[offset]!, data[offset + 1]!, data[offset + 2]!, data[offset + 3]!];
}

describe("LocalEmulatorClient（本地直连会话）", () => {
  it("加载演示样本：初始快照、按键绘制、Escape 退出与诊断", async () => {
    const frames: FrameInfo[] = [];
    const states: StateInfo[] = [];
    const errors: string[] = [];
    const client = new LocalEmulatorClient({
      onFrame: (frame) => frames.push(frame),
      onState: (state) => states.push(state),
      onError: (message) => errors.push(message),
    });
    const loaded = await client.load(demoBytes, {
      frameInstructionBudget: 200_000,
    });
    expect(loaded).toMatchObject({
      width: 240,
      height: 320,
      mainName: "main.bin",
      extensions: [],
      state: "ready",
    });
    expect(errors).toEqual([]);

    client.start();
    expect(frames).toHaveLength(1);
    const snapshot = frames[0]!;
    expect(snapshot.state).toBe("running");
    expect(snapshot.pixels?.width).toBe(240);
    expect(snapshot.pixels?.rgba.byteLength).toBe(240 * 320 * 4);
    expect(rgbaPixel(snapshot.pixels!, 25, 25)).toEqual([255, 0, 0, 255]);
    expect(rgbaPixel(snapshot.pixels!, 135, 25)).toEqual([0, 255, 0, 255]);
    expect(states.at(-1)?.state).toBe("running");

    const base = performance.now();
    client.enqueueInput([{ kind: "keydown", code: 13 }]);
    client.tick(base + 10);
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({
      frame: 1,
      now: base + 10,
      inputsHandled: 1,
      dirtyRegion: { x: 20, y: 140, width: 80, height: 20 },
      state: "running",
    });
    expect(frames[1]!.deltaMs).toBeGreaterThanOrEqual(10);
    expect(frames[1]!.deltaMs).toBeLessThan(1000);
    expect(rgbaPixel(frames[1]!.pixels!, 25, 145)).toEqual([255, 255, 0, 255]);

    client.tick(base + 16);
    expect(frames).toHaveLength(3);
    expect(frames[2]!.pixels).toBeUndefined();
    expect(frames[2]!.dirtyRegion).toBeUndefined();
    expect(frames[2]!.deltaMs).toBeCloseTo(6, 5);

    client.enqueueInput([{ kind: "keydown", code: 27 }]);
    client.tick(base + 20);
    expect(frames).toHaveLength(4);
    expect(frames[3]!.state).toBe("stopped");
    expect(frames[3]!.fault).toBeUndefined();
    expect(frames[3]!.dirtyRegion).toEqual({ x: 20, y: 140, width: 80, height: 20 });
    expect(states.at(-1)).toMatchObject({
      state: "stopped",
      exited: true,
      exitCode: 0,
    });

    const diagnostics = await client.diagnostics();
    expect(diagnostics.state).toBe("stopped");
    expect(diagnostics.exitCode).toBe(0);
    expect(diagnostics.recentCalls.at(-1)?.name).toBe("mr_exit");
    expect(errors).toEqual([]);
    client.dispose();
  });

  it("报告加载失败与命令错误", async () => {
    const errors: string[] = [];
    const client = new LocalEmulatorClient({
      onError: (message) => errors.push(message),
    });
    await expect(client.load(new Uint8Array([1, 2, 3]))).rejects.toThrow();
    await expect(client.diagnostics()).rejects.toThrow(/尚未加载/);
    client.start();
    expect(errors).toContain("尚未加载 MRP 样本");
    client.dispose();
  });

  it("未提供 onError 时直接抛出错误，不静默吞掉", () => {
    const client = new LocalEmulatorClient();
    expect(() => client.start()).toThrow(/尚未加载/);
    expect(() => client.pause()).toThrow(/尚未加载/);
    client.dispose();
  });

  it("Local 路径把宿主音频回调的 MR_FAILED 原样透传给 Guest", () => {
    const sounds: Array<{ kind: string; type: number; loop: boolean }> = [];
    const shakes: string[] = [];
    let enabled = true;
    const port = createLocalExtAudioPort(
      {
        onExtSound: (kind, type, _data, loop) => {
          sounds.push({ kind, type, loop });
          // 宿主无 MIDI 解码器：同步返回 MR_FAILED。
          return type === 0 ? -1 : 0;
        },
        onExtShake: (kind) => {
          shakes.push(kind);
        },
      },
      () => enabled,
    );

    expect(port.playSound?.(4, new Uint8Array([0, 1]), true)).toBe(0);
    expect(port.playSound?.(0, new Uint8Array([1]), false)).toBe(-1);
    expect(port.startShake?.(250)).toBe(0);
    expect(port.stopShake?.()).toBe(0);
    expect(sounds).toEqual([
      { kind: "play", type: 4, loop: true },
      { kind: "play", type: 0, loop: false },
    ]);
    expect(shakes).toEqual(["start", "stop"]);

    // 宿主音频关闭后播放 / 震动返回 -1，停声 / 停震仍转发。
    enabled = false;
    expect(port.playSound?.(4, new Uint8Array([0, 1]), false)).toBe(-1);
    expect(port.startShake?.(250)).toBe(-1);
    expect(port.stopSound?.(4)).toBe(0);
    expect(port.stopShake?.()).toBe(0);
  });

  it("回调省略返回值时端口按 MR_SUCCESS 处理", () => {
    const port = createLocalExtAudioPort({}, () => true);
    expect(port.playSound?.(4, new Uint8Array([0, 1]), false)).toBe(0);
    expect(port.startShake?.(100)).toBe(0);
    expect(port.stopShake?.()).toBe(0);
    expect(port.stopSound?.(1)).toBe(0);
  });
});

describe("SessionWorkerHost 协议", () => {
  it("加载会话时创建并绑定注入的网络驱动", async () => {
    let boundHost: NetworkHost | undefined;
    const driver: NetworkDriver = {
      connect() {},
      send() {},
      close() {},
      bind(host) {
        boundHost = host;
      },
    };
    const messages: EmulatorResponse[] = [];
    const host = new SessionWorkerHost({
      post: (message) => messages.push(message),
      createNetworkDriver: () => driver,
    });
    await host.handleMessage({
      type: "load",
      requestId: 1,
      bytes: new Uint8Array(demoBytes).buffer,
      options: { frameInstructionBudget: 200_000 },
    });
    expect(messages.at(-1)).toMatchObject({ type: "loaded", requestId: 1 });
    expect(boundHost).toBeDefined();
    host.dispose();
  });

  it("按 load → start → step → input → diagnostics → dispose 输出消息与转移像素", async () => {
    const messages: EmulatorResponse[] = [];
    const transfers: Array<readonly ArrayBuffer[] | undefined> = [];
    const host = new SessionWorkerHost({
      post: (message, transfer) => {
        messages.push(message);
        transfers.push(transfer);
      },
    });

    await host.handleMessage({
      type: "pause",
    } as EmulatorCommand);
    expect(messages.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("尚未加载"),
    });
    messages.length = 0;

    const buffer = new Uint8Array(demoBytes).buffer;
    await host.handleMessage({
      type: "load",
      requestId: 5,
      bytes: buffer,
      options: { frameInstructionBudget: 200_000 },
    });
    expect(messages.at(-1)).toMatchObject({
      type: "loaded",
      requestId: 5,
      state: "ready",
      info: {
        width: 240,
        height: 320,
        mainName: "main.bin",
        extensions: [],
      },
    });
    expect(host.hasSession).toBe(true);

    await host.handleMessage({ type: "start" });
    const snapshot = messages.at(-1) as Extract<EmulatorResponse, { type: "frame" }>;
    expect(snapshot.type).toBe("frame");
    expect(snapshot.state).toBe("running");
    expect(snapshot.pixels).toBeDefined();
    expect(transfers.at(-1)).toEqual([snapshot.pixels!.rgba]);
    expect(rgbaPixel(snapshot.pixels!, 25, 25)).toEqual([255, 0, 0, 255]);

    const base = performance.now();
    await host.handleMessage({ type: "step", timestamp: base + 10 });
    const idleFrame = messages.at(-1) as Extract<EmulatorResponse, { type: "frame" }>;
    expect(idleFrame).toMatchObject({
      type: "frame",
      frame: 1,
      now: base + 10,
      state: "running",
    });
    expect(idleFrame.deltaMs).toBeGreaterThanOrEqual(10);
    expect(idleFrame.pixels).toBeUndefined();
    expect(idleFrame.dirtyRegion).toBeUndefined();

    await host.handleMessage({
      type: "input",
      events: [{ kind: "keydown", code: 13 }],
    });
    await host.handleMessage({ type: "step", timestamp: base + 16 });
    const drawFrame = messages.at(-1) as Extract<EmulatorResponse, { type: "frame" }>;
    expect(drawFrame.dirtyRegion).toEqual({ x: 20, y: 140, width: 80, height: 20 });
    expect(drawFrame.inputsHandled).toBe(1);
    expect(drawFrame.deltaMs).toBeCloseTo(6, 5);
    expect(drawFrame.pixels).toBeDefined();
    expect(rgbaPixel(drawFrame.pixels!, 25, 145)).toEqual([255, 255, 0, 255]);
    expect(transfers.at(-1)).toEqual([drawFrame.pixels!.rgba]);

    await host.handleMessage({ type: "diagnostics", requestId: 6 });
    expect(messages.at(-1)).toMatchObject({
      type: "diagnostics",
      requestId: 6,
      diagnostics: { state: "running", frameCount: 2 },
    });

    await host.handleMessage({
      type: "input",
      events: [{ kind: "keydown", code: 27 }],
    });
    await host.handleMessage({ type: "step", timestamp: base + 20 });
    // step 结束后状态变化还会追加一条 state 消息（此时位于最后）
    const exitState = messages.at(-1) as Extract<EmulatorResponse, { type: "state" }>;
    const exitFrame = messages.at(-2) as Extract<EmulatorResponse, { type: "frame" }>;
    expect(exitState).toMatchObject({
      type: "state",
      state: "stopped",
      exited: true,
      exitCode: 0,
    });
    expect(exitFrame.type).toBe("frame");
    expect(exitFrame.state).toBe("stopped");
    expect(exitFrame.fault).toBeUndefined();

    await host.handleMessage({ type: "dispose" });
    expect(messages.at(-1)).toMatchObject({ type: "state", state: "stopped" });
    expect(host.hasSession).toBe(false);
  });

  it("把宿主字形提供者传给 MrpSession.create", async () => {
    let received: { readonly extGlyphProvider?: unknown } | undefined;
    const glyphProvider = (): undefined => undefined;
    const messages: EmulatorResponse[] = [];
    const host = new SessionWorkerHost({
      post: (message) => messages.push(message),
      glyphProvider,
      createSession: async (options) => {
        received = options;
        throw new Error("停止创建");
      },
    });
    await host.handleMessage({
      type: "load",
      requestId: 9,
      bytes: new Uint8Array([1]).buffer,
      options: {},
    });
    expect(received?.extGlyphProvider).toBe(glyphProvider);
    expect(messages.at(-1)).toMatchObject({
      type: "error",
      requestId: 9,
      message: "停止创建",
      stack: expect.stringContaining("停止创建"),
    });
  });

  it("真实 .ext 音频端口在 Worker 侧按类型同步判定可播放性", async () => {
    let received: MrpSessionOptions | undefined;
    const messages: EmulatorResponse[] = [];
    const host = new SessionWorkerHost({
      post: (message) => messages.push(message),
      createSession: async (options) => {
        received = options;
        throw new Error("停止创建");
      },
    });
    await host.handleMessage({
      type: "load",
      requestId: 11,
      bytes: new Uint8Array([1]).buffer,
      options: {},
    });
    const port = received?.extAudio;
    expect(port?.playSound).toBeDefined();

    // PCM(4) / WAV(1) / MP3(2) / MIDI(0) 受理并回 0；AMR(3) / 未知同步失败。
    // MIDI 的 SMF 渲染在主线程完成，Worker 侧只能按类型判定（ADR-0027）。
    expect(port?.playSound?.(4, new Uint8Array([0, 1]), false)).toBe(0);
    expect(port?.playSound?.(1, new Uint8Array([1]), false)).toBe(0);
    expect(port?.playSound?.(2, new Uint8Array([1]), false)).toBe(0);
    expect(port?.playSound?.(0, new Uint8Array([1]), false)).toBe(0);
    expect(
      messages.some(
        (message) =>
          message.type === "ext-sound" &&
          (message as { soundType?: number }).soundType === 0,
      ),
    ).toBe(true);
    expect(port?.playSound?.(3, new Uint8Array([1]), false)).toBe(-1);
    expect(port?.playSound?.(9, new Uint8Array([1]), false)).toBe(-1);

    // 关闭宿主音频后播放 / 震动返回 -1，停声停震仍幂等转发。
    await host.handleMessage({ type: "audio-enabled", enabled: false });
    expect(port?.playSound?.(4, new Uint8Array([0, 1]), false)).toBe(-1);
    expect(port?.startShake?.(250)).toBe(-1);
    expect(port?.stopShake?.()).toBe(0);
    expect(port?.stopSound?.(4)).toBe(0);
    expect(messages.some((message) => message.type === "ext-shake")).toBe(true);
    host.dispose();
  });
});

describe("WorkerEmulatorClient 与 SessionWorkerHost 端到端", () => {
  class BridgedWorker implements WorkerLike {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    readonly posted: EmulatorCommand[] = [];
    terminated = false;
    host: SessionWorkerHost | undefined;
    postMessage(message: unknown): void {
      const command = message as EmulatorCommand;
      this.posted.push(command);
      queueMicrotask(() => {
        void this.host?.handleMessage(command);
      });
    }
    terminate(): void {
      this.terminated = true;
      this.host?.dispose();
    }
    deliver(message: EmulatorResponse): void {
      this.onmessage?.({ data: message });
    }
  }

  it("加载 / 启动 / 带背压的 tick / 输入 / 诊断 / 退出", async () => {
    const worker = new BridgedWorker();
    worker.host = new SessionWorkerHost({
      post: (message) => worker.deliver(message),
    });
    const frames: FrameInfo[] = [];
    const states: StateInfo[] = [];
    const errors: string[] = [];
    const client = new WorkerEmulatorClient(worker, {
      onFrame: (frame) => frames.push(frame),
      onState: (state) => states.push(state),
      onError: (message) => errors.push(message),
    });
    expect(client.kind).toBe("worker");

    const loaded = await client.load(demoBytes, {
      frameInstructionBudget: 200_000,
    });
    expect(loaded).toMatchObject({
      width: 240,
      height: 320,
      mainName: "main.bin",
      state: "ready",
    });
    expect(worker.posted[0]).toMatchObject({ type: "load", requestId: 1 });

    client.start();
    await flush();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.state).toBe("running");
    expect(frames[0]!.pixels?.width).toBe(240);
    expect(client.lastState).toBe("running");
    expect(client.tickInFlight).toBe(false);

    client.tick(10);
    expect(client.tickInFlight).toBe(true);
    client.tick(11); // 背压：上一 tick 未返回前不再发送
    const stepMessages = worker.posted.filter((command) => command.type === "step");
    expect(stepMessages).toHaveLength(1);
    await flush();
    expect(client.tickInFlight).toBe(false);
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({ frame: 1, now: 10 });

    client.enqueueInput([{ kind: "keydown", code: 13 }]);
    client.tick(16);
    await flush();
    expect(frames.at(-1)?.dirtyRegion).toEqual({
      x: 20,
      y: 140,
      width: 80,
      height: 20,
    });
    expect(rgbaPixel(frames.at(-1)!.pixels!, 25, 145)).toEqual([
      255, 255, 0, 255,
    ]);

    const diagnosticsPromise = client.diagnostics();
    await flush();
    const diagnostics = await diagnosticsPromise;
    expect(diagnostics.state).toBe("running");
    expect(diagnostics.frameCount).toBe(2);

    client.enqueueInput([{ kind: "keydown", code: 27 }]);
    client.tick(20);
    await flush();
    expect(frames.at(-1)?.state).toBe("stopped");
    expect(client.lastState).toBe("stopped");
    expect(states.at(-1)).toMatchObject({
      state: "stopped",
      exited: true,
      exitCode: 0,
    });

    // 普通错误通过 onError 上报；加载错误通过 Promise 拒绝
    client.enqueueInput([{ kind: "keydown", code: -1 }]);
    await flush();
    expect(errors.length).toBeGreaterThan(0);

    const client2 = new WorkerEmulatorClient(worker, {});
    // 复用同一 worker 会覆盖 onmessage；这里只验证失败加载拒绝
    void client2;
    client.dispose();
    expect(worker.terminated).toBe(true);
  });

  it("加载错误使 load Promise 拒绝", async () => {
    const worker = new BridgedWorker();
    worker.host = new SessionWorkerHost({
      post: (message) => worker.deliver(message),
    });
    const client = new WorkerEmulatorClient(worker, {});
    await expect(client.load(new Uint8Array([1, 2, 3]))).rejects.toThrow();
    client.dispose();
  });

  class FailingWorker implements WorkerLike {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: WorkerErrorEventLike) => void) | null = null;
    onmessageerror: ((event: { data?: unknown }) => void) | null = null;
    readonly posted: EmulatorCommand[] = [];
    failPost = false;
    terminated = false;
    postMessage(message: unknown): void {
      if (this.failPost) throw new Error("Worker postMessage 失败");
      this.posted.push(message as EmulatorCommand);
    }
    terminate(): void {
      this.terminated = true;
    }
  }

  it("Worker 未捕获异常拒绝挂起的 load 并上报错误详情", async () => {
    const worker = new FailingWorker();
    const errors: Array<{ message: string; error?: unknown }> = [];
    const client = new WorkerEmulatorClient(worker, {
      onError: (message, error) => errors.push({ message, error }),
    });
    const loading = client.load(new Uint8Array([1, 2, 3]));
    const original = new Error("未捕获的运行时异常");
    worker.onerror?.({
      message: "Uncaught 未捕获的运行时异常",
      filename: "session.worker.js",
      lineno: 12,
      colno: 34,
      error: original,
    });
    await expect(loading).rejects.toThrow(
      /模拟器 Worker 运行时错误.*未捕获的运行时异常.*session\.worker\.js:12:34/,
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("session.worker.js:12:34");
    expect(errors[0]!.error).toBeInstanceOf(Error);
    client.dispose();
    expect(worker.terminated).toBe(true);
  });

  it("Worker 运行时错误与 messageerror 上报到 onError", () => {
    const worker = new FailingWorker();
    const errors: string[] = [];
    const client = new WorkerEmulatorClient(worker, {
      onError: (message) => errors.push(message),
    });
    worker.onerror?.({ message: "worker crashed" });
    worker.onmessageerror?.({});
    expect(errors.some((message) => message.includes("worker crashed"))).toBe(
      true,
    );
    expect(errors.some((message) => message.includes("messageerror"))).toBe(
      true,
    );
    client.dispose();
  });

  it("postMessage 同步抛错时 load / diagnostics 拒绝而不悬挂", async () => {
    const worker = new FailingWorker();
    worker.failPost = true;
    const client = new WorkerEmulatorClient(worker, {});
    await expect(client.load(new Uint8Array([1]))).rejects.toThrow(
      "Worker postMessage 失败",
    );
    await expect(client.diagnostics()).rejects.toThrow(
      "Worker postMessage 失败",
    );
    client.dispose();
  });
});
