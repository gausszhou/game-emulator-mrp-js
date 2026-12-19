/**
 * MRP 模拟器 —— 浏览器 WebSocket 异步网络驱动测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  NET_ERROR,
  NETWORK_EVENT_KIND,
  NetworkStateMachine,
  SOCKET_STATE,
} from "@gausszhou/mrp";
import {
  BrowserNetworkDriver,
  defaultWebSocketUrl,
  formatIpv4,
  type WebSocketLike,
} from "../src/emulator/networkDriver.ts";

class FakeWebSocket implements WebSocketLike {
  binaryType = "";
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  readonly sent: Array<ArrayBuffer | Uint8Array> = [];
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: ArrayBuffer | Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  simulateMessage(data: unknown): void {
    this.onmessage?.({ data });
  }
  simulateError(): void {
    this.onerror?.({});
  }
  simulateClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

interface FakeTimer {
  readonly id: number;
  readonly callback: () => void;
  readonly ms: number;
}

function createTimerHarness(): {
  timers: FakeTimer[];
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  runAll: () => void;
} {
  let nextId = 1;
  const timers: FakeTimer[] = [];
  return {
    timers,
    setTimer(callback, ms) {
      const id = nextId++;
      timers.push({ id, callback, ms });
      return id;
    },
    clearTimer(handle) {
      const index = timers.findIndex((timer) => timer.id === handle);
      if (index >= 0) timers.splice(index, 1);
    },
    runAll() {
      for (const timer of [...timers]) {
        timers.splice(timers.indexOf(timer), 1);
        timer.callback();
      }
    },
  };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (text: string): Uint8Array => encoder.encode(text);

describe("WebSocket URL 与 IP 格式", () => {
  it("把 32 位 IP 与端口格式化为 ws / wss URL", () => {
    expect(formatIpv4(0x0a00_0001)).toBe("10.0.0.1");
    expect(formatIpv4(0xc0a8_0101)).toBe("192.168.1.1");
    expect(defaultWebSocketUrl(0x7f00_0001, 9000, 0)).toBe("ws://127.0.0.1:9000/");
    expect(defaultWebSocketUrl(0x0a00_0001, 443, 1)).toBe("wss://10.0.0.1:443/");
    expect(defaultWebSocketUrl(0, 9000, 0)).toBe("ws://127.0.0.1:9000/");
  });
});

describe("BrowserNetworkDriver 异步连接与数据回调", () => {
  it("open 完成连接；消息写入接收缓冲并产生 DATA 事件；发送转为二进制；远端关闭", () => {
    const sockets: FakeWebSocket[] = [];
    const timers = createTimerHarness();
    const driver = new BrowserNetworkDriver({
      createWebSocket: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      connectTimeoutMs: 5000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    const network = new NetworkStateMachine({
      driver,
      rxCapacityBytes: 1024,
      txCapacityBytes: 1024,
    });
    const id = network.socket(1, 6);
    expect(network.connect(id, 0x0a00_0001, 9000, 0)).toBe(0);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe("ws://10.0.0.1:9000/");
    expect(sockets[0]!.binaryType).toBe("arraybuffer");
    expect(network.getState(id)).toBe(SOCKET_STATE.CONNECTING);
    expect(timers.timers).toHaveLength(1);
    expect(timers.timers[0]!.ms).toBe(5000);

    sockets[0]!.simulateOpen();
    expect(network.getState(id)).toBe(SOCKET_STATE.CONNECTED);
    expect(timers.timers).toHaveLength(0);
    expect(network.takeEvents()).toEqual([
      {
        kind: NETWORK_EVENT_KIND.CONNECTED,
        socketId: id,
        errorCode: 0,
        bytes: 0,
      },
    ]);

    // 二进制消息（ArrayBuffer / TypedArray / 文本 / Blob）→ 接收缓冲
    sockets[0]!.simulateMessage(bytes("hello").buffer);
    sockets[0]!.simulateMessage(bytes(" world"));
    sockets[0]!.simulateMessage("!");
    expect(decoder.decode(network.recv(id, 64))).toBe("hello world!");
    expect(network.takeEvents()).toEqual([
      {
        kind: NETWORK_EVENT_KIND.DATA,
        socketId: id,
        errorCode: 0,
        bytes: 12,
      },
    ]);

    // 发送：ArrayBuffer 交给 WebSocket
    expect(network.send(id, bytes("ping"))).toBe(4);
    expect(sockets[0]!.sent).toHaveLength(1);
    expect(decoder.decode(new Uint8Array(sockets[0]!.sent[0] as ArrayBuffer))).toBe(
      "ping",
    );

    // 远端关闭 → DISCONNECTED / ERROR
    sockets[0]!.simulateClose(1006);
    expect(network.getState(id)).toBe(SOCKET_STATE.ERROR);
    expect(network.getLastError(id)).toBe(NET_ERROR.CONNECTION_CLOSED);
    expect(network.takeEvents()).toEqual([
      {
        kind: NETWORK_EVENT_KIND.DISCONNECTED,
        socketId: id,
        errorCode: NET_ERROR.CONNECTION_CLOSED,
        bytes: 0,
      },
    ]);
    expect(driver.activeSockets).toBe(0);
  });

  it("连接超时报告 TIMEOUT 并关闭 WebSocket；后续事件被忽略", () => {
    const sockets: FakeWebSocket[] = [];
    const timers = createTimerHarness();
    const driver = new BrowserNetworkDriver({
      createWebSocket: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      connectTimeoutMs: 2000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    const network = new NetworkStateMachine({ driver });
    const id = network.socket(1, 6);
    network.connect(id, 0x7f00_0001, 9000, 0);
    timers.runAll();
    expect(network.getState(id)).toBe(SOCKET_STATE.ERROR);
    expect(network.getLastError(id)).toBe(NET_ERROR.TIMEOUT);
    expect(sockets[0]!.closed).toBe(true);
    expect(driver.activeSockets).toBe(0);
    expect(network.takeEvents()).toEqual([
      {
        kind: NETWORK_EVENT_KIND.ERROR,
        socketId: id,
        errorCode: NET_ERROR.TIMEOUT,
        bytes: 0,
      },
    ]);
    // 超时后的 open / error / close 不重复通知
    sockets[0]!.simulateOpen();
    sockets[0]!.simulateError();
    sockets[0]!.simulateClose();
    expect(network.takeEvents()).toEqual([]);
    expect(network.getState(id)).toBe(SOCKET_STATE.ERROR);
  });

  it("打开前 error / close 报告 CONNECTION_FAILED；离线环境报告 HOST_UNAVAILABLE", () => {
    const sockets: FakeWebSocket[] = [];
    const driver = new BrowserNetworkDriver({
      createWebSocket: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      connectTimeoutMs: 0,
    });
    const network = new NetworkStateMachine({ driver });
    const first = network.socket(1, 6);
    network.connect(first, 0x0a00_0001, 80, 0);
    sockets[0]!.simulateError();
    expect(network.getState(first)).toBe(SOCKET_STATE.ERROR);
    expect(network.getLastError(first)).toBe(NET_ERROR.CONNECTION_FAILED);
    expect(network.takeEvents()).toEqual([
      {
        kind: NETWORK_EVENT_KIND.ERROR,
        socketId: first,
        errorCode: NET_ERROR.CONNECTION_FAILED,
        bytes: 0,
      },
    ]);

    const second = network.socket(1, 6);
    network.connect(second, 0x0a00_0001, 80, 0);
    sockets[1]!.simulateClose(1006);
    expect(network.getLastError(second)).toBe(NET_ERROR.CONNECTION_FAILED);
    expect(network.takeEvents().at(-1)).toMatchObject({
      kind: NETWORK_EVENT_KIND.ERROR,
      errorCode: NET_ERROR.CONNECTION_FAILED,
    });

    // 离线：不创建 WebSocket，立即报告 HOST_UNAVAILABLE
    let created = 0;
    const offlineDriver = new BrowserNetworkDriver({
      createWebSocket: () => {
        created += 1;
        return new FakeWebSocket("ws://offline/");
      },
      isOffline: () => true,
    });
    const offlineNetwork = new NetworkStateMachine({ driver: offlineDriver });
    const offlineId = offlineNetwork.socket(1, 6);
    offlineNetwork.connect(offlineId, 1, 80, 0);
    expect(created).toBe(0);
    expect(offlineNetwork.getState(offlineId)).toBe(SOCKET_STATE.ERROR);
    expect(offlineNetwork.getLastError(offlineId)).toBe(
      NET_ERROR.HOST_UNAVAILABLE,
    );

    // 工厂同步抛错 → CONNECTION_FAILED（非离线）
    const brokenDriver = new BrowserNetworkDriver({
      createWebSocket: () => {
        throw new Error("constructor failed");
      },
      isOffline: () => false,
    });
    const brokenNetwork = new NetworkStateMachine({ driver: brokenDriver });
    const brokenId = brokenNetwork.socket(1, 6);
    expect(brokenNetwork.connect(brokenId, 1, 80, 0)).toBe(0);
    expect(brokenNetwork.getLastError(brokenId)).toBe(
      NET_ERROR.CONNECTION_FAILED,
    );
  });

  it("打开后出错派发 ERROR；Guest 主动关闭不派发远端断开；发送异常转为 ERROR", () => {
    const sockets: FakeWebSocket[] = [];
    const driver = new BrowserNetworkDriver({
      createWebSocket: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      connectTimeoutMs: 0,
    });
    const network = new NetworkStateMachine({ driver });
    const id = network.socket(1, 6);
    network.connect(id, 0x0a00_0002, 9000, 0);
    sockets[0]!.simulateOpen();
    network.takeEvents();
    sockets[0]!.simulateError();
    expect(network.getState(id)).toBe(SOCKET_STATE.ERROR);
    expect(network.getLastError(id)).toBe(NET_ERROR.CONNECTION_FAILED);
    expect(network.takeEvents()).toEqual([
      {
        kind: NETWORK_EVENT_KIND.ERROR,
        socketId: id,
        errorCode: NET_ERROR.CONNECTION_FAILED,
        bytes: 0,
      },
    ]);
    expect(sockets[0]!.closed).toBe(true);
    expect(driver.activeSockets).toBe(0);

    // 主动关闭：只关闭底层，不产生事件 / 状态变化
    const second = network.socket(1, 6);
    network.connect(second, 0x0a00_0002, 9000, 0);
    sockets[1]!.simulateOpen();
    network.takeEvents();
    expect(network.close(second)).toBe(true);
    expect(sockets[1]!.closed).toBe(true);
    expect(network.takeEvents()).toEqual([]);
    expect(driver.activeSockets).toBe(0);

    // WebSocket.send 抛错 → 连接进入 ERROR
    const third = network.socket(1, 6);
    network.connect(third, 0x0a00_0002, 9000, 0);
    sockets[2]!.simulateOpen();
    network.takeEvents();
    sockets[2]!.send = () => {
      throw new Error("send failed");
    };
    expect(network.send(third, bytes("x"))).toBe(1);
    expect(network.getState(third)).toBe(SOCKET_STATE.ERROR);
    expect(network.getLastError(third)).toBe(NET_ERROR.CONNECTION_FAILED);
    expect(network.takeEvents().at(-1)).toMatchObject({
      kind: NETWORK_EVENT_KIND.ERROR,
      socketId: third,
    });
  });

  it("Blob 消息异步读取后写入接收缓冲", async () => {
    const sockets: FakeWebSocket[] = [];
    const driver = new BrowserNetworkDriver({
      createWebSocket: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      connectTimeoutMs: 0,
    });
    const network = new NetworkStateMachine({ driver });
    const id = network.socket(1, 6);
    network.connect(id, 0x0a00_0003, 9000, 0);
    sockets[0]!.simulateOpen();
    network.takeEvents();
    sockets[0]!.simulateMessage(new Blob(["blob-data"]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(decoder.decode(network.recv(id, 64))).toBe("blob-data");
    expect(network.takeEvents().at(-1)).toMatchObject({
      kind: NETWORK_EVENT_KIND.DATA,
      bytes: 9,
    });
  });
});
