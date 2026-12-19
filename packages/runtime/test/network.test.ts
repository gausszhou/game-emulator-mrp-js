/**
 * MRP 模拟器 —— 异步网络状态机测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  NET_ERROR,
  NETWORK_EVENT_KIND,
  NetworkError,
  NetworkStateMachine,
  SOCKET_STATE,
  type NetworkDriver,
  type NetworkHost,
} from "../src/index.ts";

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

const textBytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("网络状态机：连接生命周期", () => {
  it("创建 Socket 并经过 CONNECTING → CONNECTED；驱动收到连接参数", () => {
    const driver = new FakeDriver();
    const network = new NetworkStateMachine({ driver });
    const id = network.socket(1, 6);
    expect(id).toBe(1);
    expect(network.getState(id)).toBe(SOCKET_STATE.CLOSED);
    expect(network.socketCount).toBe(1);
    expect(network.listSockets()).toEqual([
      {
        id: 1,
        type: 1,
        protocol: 6,
        state: SOCKET_STATE.CLOSED,
        remoteIp: 0,
        remotePort: 0,
        connectType: 0,
        rxAvailable: 0,
        txAvailable: 0,
        rxDroppedBytes: 0,
        lastError: 0,
      },
    ]);

    expect(network.connect(id, 0xc0a8_0101, 8080, 2)).toBe(0);
    expect(network.getState(id)).toBe(SOCKET_STATE.CONNECTING);
    expect(driver.connects).toEqual([[id, 0xc0a8_0101, 8080, 2]]);
    expect(network.snapshot(id)).toMatchObject({
      state: SOCKET_STATE.CONNECTING,
      remoteIp: 0xc0a8_0101,
      remotePort: 8080,
      connectType: 2,
    });
    expect(() => network.connect(id, 1, 2, 0)).toThrow(
      expect.objectContaining({ code: NET_ERROR.ALREADY_CONNECTED }),
    );

    expect(network.completeConnect(id, true)).toBe(true);
    expect(network.completeConnect(id, true)).toBe(false);
    expect(network.getState(id)).toBe(SOCKET_STATE.CONNECTED);
    expect(network.close(id)).toBe(true);
    expect(network.close(id)).toBe(false);
    expect(driver.closes).toEqual([id]);
    expect(network.socketCount).toBe(0);
    expect(() => network.getState(id)).toThrow(
      expect.objectContaining({ code: NET_ERROR.INVALID_SOCKET }),
    );
    expect(() => network.snapshot(id)).toThrow(NetworkError);
  });

  it("连接失败进入 ERROR，接收 / 发送被拒绝，可重新连接", () => {
    const driver = new FakeDriver();
    const network = new NetworkStateMachine({ driver });
    const id = network.socket(1, 6);
    network.connect(id, 0x0a00_0001, 80, 1);
    expect(network.completeConnect(id, false)).toBe(true);
    expect(network.getState(id)).toBe(SOCKET_STATE.ERROR);
    expect(driver.closes).toEqual([]);
    for (const action of [
      () => network.receive(id, textBytes("x")),
      () => network.recv(id, 4),
      () => network.send(id, textBytes("x")),
    ]) {
      expect(action).toThrow(
        expect.objectContaining({ code: NET_ERROR.NOT_CONNECTED }),
      );
    }
    expect(network.completeConnect(id, true)).toBe(false);
    expect(network.connect(id, 0x0a00_0002, 443, 2)).toBe(0);
    expect(network.getState(id)).toBe(SOCKET_STATE.CONNECTING);
    expect(driver.connects).toHaveLength(2);
    network.completeConnect(id, true);
    expect(network.getState(id)).toBe(SOCKET_STATE.CONNECTED);
  });

  it("Socket 数量上限、参数校验与驱动关闭条件", () => {
    const driver = new FakeDriver();
    const network = new NetworkStateMachine({ driver, maxSockets: 2 });
    const first = network.socket(1, 6);
    const second = network.socket(1, 6);
    expect(first).toBe(1);
    expect(second).toBe(2);
    expect(() => network.socket(1, 6)).toThrow(
      expect.objectContaining({ code: NET_ERROR.MAX_SOCKETS }),
    );
    // 关闭未连接的 Socket 不通知驱动；释放名额后可再创建
    expect(network.close(first)).toBe(true);
    expect(driver.closes).toEqual([]);
    const third = network.socket(1, 6);
    expect(third).toBe(3);

    expect(() => network.socket(1.5, 6)).toThrow(
      expect.objectContaining({ code: NET_ERROR.INVALID_ARGUMENT }),
    );
    expect(() => network.connect(third, -1, 1, 0)).toThrow(
      expect.objectContaining({ code: NET_ERROR.INVALID_ARGUMENT }),
    );
    expect(() => network.connect(third, 0, 70_000, 0)).toThrow(
      expect.objectContaining({ code: NET_ERROR.INVALID_ARGUMENT }),
    );
    expect(() => network.connect(999, 0, 1, 0)).toThrow(
      expect.objectContaining({ code: NET_ERROR.INVALID_SOCKET }),
    );
    expect(() => network.completeConnect(999, true)).toThrow(
      expect.objectContaining({ code: NET_ERROR.INVALID_SOCKET }),
    );
    expect(() => network.getState(1.5)).toThrow(
      expect.objectContaining({ code: NET_ERROR.INVALID_ARGUMENT }),
    );
    expect(
      () => new NetworkStateMachine({ rxCapacityBytes: 0 }),
    ).toThrow(NetworkError);
  });
});

describe("网络状态机：环形缓冲收发", () => {
  it("宿主写入到达数据，Guest 分批读取；超出容量部分丢弃并计数", () => {
    const network = new NetworkStateMachine({ rxCapacityBytes: 5 });
    const id = network.socket(1, 6);
    network.connect(id, 1, 2, 0);
    network.completeConnect(id, true);
    expect(network.receive(id, textBytes("hello"))).toBe(5);
    expect(network.receive(id, textBytes("world"))).toBe(0);
    expect(network.snapshot(id)).toMatchObject({
      rxAvailable: 5,
      rxDroppedBytes: 5,
    });
    expect(new TextDecoder().decode(network.recv(id, 2))).toBe("he");
    expect(new TextDecoder().decode(network.recv(id, 10))).toBe("llo");
    expect(network.recv(id, 10)).toHaveLength(0);
    // 读取后容量恢复
    expect(network.receive(id, textBytes("ab"))).toBe(2);
    expect(new TextDecoder().decode(network.recv(id, 2))).toBe("ab");

    expect(() => network.receive(id, [1, 2] as never)).toThrow(TypeError);
    expect(() => network.recv(id, -1)).toThrow(
      expect.objectContaining({ code: NET_ERROR.INVALID_ARGUMENT }),
    );
  });

  it("send 写入发送缓冲并通知驱动；缓冲满时部分接受", () => {
    const driver = new FakeDriver();
    const network = new NetworkStateMachine({ driver, txCapacityBytes: 4 });
    const id = network.socket(1, 6);
    network.connect(id, 1, 2, 0);
    expect(() => network.send(id, textBytes("x"))).toThrow(
      expect.objectContaining({ code: NET_ERROR.NOT_CONNECTED }),
    );
    network.completeConnect(id, true);
    expect(network.send(id, textBytes("abcdef"))).toBe(4);
    expect(driver.sends).toEqual([[id, [97, 98, 99, 100]]]);
    expect(network.send(id, textBytes("ef"))).toBe(0);
    expect(driver.sends).toHaveLength(1);
    expect(network.snapshot(id)).toMatchObject({ txAvailable: 4 });
    expect(() => network.send(id, "x" as never)).toThrow(TypeError);

    // 无驱动时只缓冲
    const offline = new NetworkStateMachine({ txCapacityBytes: 8 });
    const other = offline.socket(1, 6);
    offline.connect(other, 1, 2, 0);
    offline.completeConnect(other, true);
    expect(offline.send(other, textBytes("hi"))).toBe(2);
    expect(offline.snapshot(other).txAvailable).toBe(2);
  });

  it("连接失败时清空收 / 发缓冲", () => {
    const network = new NetworkStateMachine({ rxCapacityBytes: 8, txCapacityBytes: 8 });
    const id = network.socket(1, 6);
    network.connect(id, 1, 2, 0);
    expect(network.completeConnect(id, true)).toBe(true);
    network.receive(id, textBytes("abc"));
    network.send(id, textBytes("def"));
    expect(network.snapshot(id)).toMatchObject({ rxAvailable: 3, txAvailable: 3 });
    network.close(id);
    const next = network.socket(1, 6);
    network.connect(next, 1, 2, 0);
    network.completeConnect(next, false);
    expect(network.snapshot(next)).toMatchObject({
      state: SOCKET_STATE.ERROR,
      rxAvailable: 0,
      txAvailable: 0,
    });
  });
});

describe("网络状态机：事件、错误码与异步驱动", () => {
  it("bind 注入回调宿主；连接 / 数据 / 错误 / 断开事件入队并可聚合", () => {
    let boundHost: NetworkHost | undefined;
    const driver: NetworkDriver = {
      connect() {},
      send() {},
      close() {},
      bind(host) {
        boundHost = host;
      },
    };
    const network = new NetworkStateMachine({ driver });
    expect(boundHost).toBeDefined();
    const id = network.socket(1, 6);
    network.connect(id, 0x7f00_0001, 9000, 0);
    expect(boundHost!.completeConnect(id, true)).toBe(true);
    expect(boundHost!.completeConnect(id, true)).toBe(false); // 非 CONNECTING 状态被忽略
    expect(network.getLastError(id)).toBe(0);
    expect(boundHost!.receive(id, textBytes("abc"))).toBe(3);
    expect(boundHost!.receive(id, textBytes("def"))).toBe(3);
    expect(network.snapshot(id)).toMatchObject({
      rxAvailable: 6,
      lastError: 0,
    });
    // 错误清空缓冲并记录错误码
    expect(boundHost!.fail(id, NET_ERROR.TIMEOUT)).toBe(true);
    expect(network.getState(id)).toBe(SOCKET_STATE.ERROR);
    expect(network.getLastError(id)).toBe(NET_ERROR.TIMEOUT);
    expect(network.snapshot(id)).toMatchObject({
      state: SOCKET_STATE.ERROR,
      rxAvailable: 0,
      txAvailable: 0,
      lastError: NET_ERROR.TIMEOUT,
    });
    expect(network.takeEvents()).toEqual([
      {
        kind: NETWORK_EVENT_KIND.CONNECTED,
        socketId: id,
        errorCode: 0,
        bytes: 0,
      },
      // 连续两段 DATA 聚合为一个事件，字节数为接受总数
      {
        kind: NETWORK_EVENT_KIND.DATA,
        socketId: id,
        errorCode: 0,
        bytes: 6,
      },
      {
        kind: NETWORK_EVENT_KIND.ERROR,
        socketId: id,
        errorCode: NET_ERROR.TIMEOUT,
        bytes: 0,
      },
    ]);
    expect(network.pendingEvents).toBe(0);
    expect(network.takeEvents()).toEqual([]);

    // ERROR 状态可重新连接，lastError 归零
    expect(network.connect(id, 0x7f00_0002, 443, 1)).toBe(0);
    expect(network.getLastError(id)).toBe(0);
    expect(network.completeConnect(id, false, NET_ERROR.CONNECTION_FAILED)).toBe(
      true,
    );
    expect(network.getLastError(id)).toBe(NET_ERROR.CONNECTION_FAILED);
    expect(network.takeEvents()).toEqual([
      {
        kind: NETWORK_EVENT_KIND.ERROR,
        socketId: id,
        errorCode: NET_ERROR.CONNECTION_FAILED,
        bytes: 0,
      },
    ]);
    expect(() => network.getLastError(999)).toThrow(
      expect.objectContaining({ code: NET_ERROR.INVALID_SOCKET }),
    );
  });

  it("remoteClose 派发 DISCONNECTED；事件队列溢出丢最旧；驱动同步抛错转 ERROR", () => {
    const network = new NetworkStateMachine({ maxEvents: 2 });
    const id = network.socket(1, 6);
    network.connect(id, 1, 2, 0);
    network.completeConnect(id, true);
    network.receive(id, textBytes("a"));
    network.fail(id, NET_ERROR.CONNECTION_FAILED);
    expect(network.droppedEvents).toBe(1);
    expect(network.takeEvents().map((event) => event.kind)).toEqual([
      NETWORK_EVENT_KIND.DATA,
      NETWORK_EVENT_KIND.ERROR,
    ]);

    const other = network.socket(1, 6);
    network.connect(other, 1, 2, 0);
    network.completeConnect(other, true);
    expect(network.remoteClose(other)).toBe(true);
    expect(network.getState(other)).toBe(SOCKET_STATE.ERROR);
    expect(network.getLastError(other)).toBe(NET_ERROR.CONNECTION_CLOSED);
    expect(network.takeEvents()).toEqual([
      {
        kind: NETWORK_EVENT_KIND.CONNECTED,
        socketId: other,
        errorCode: 0,
        bytes: 0,
      },
      {
        kind: NETWORK_EVENT_KIND.DISCONNECTED,
        socketId: other,
        errorCode: NET_ERROR.CONNECTION_CLOSED,
        bytes: 0,
      },
    ]);

    let closedNotified = false;
    const throwing: NetworkDriver = {
      connect() {
        throw new Error("WebSocket 构造失败");
      },
      send() {},
      close() {
        closedNotified = true;
      },
    };
    const broken = new NetworkStateMachine({ driver: throwing });
    const brokenId = broken.socket(1, 6);
    expect(broken.connect(brokenId, 1, 2, 0)).toBe(0);
    expect(broken.getState(brokenId)).toBe(SOCKET_STATE.ERROR);
    expect(broken.getLastError(brokenId)).toBe(NET_ERROR.CONNECTION_FAILED);
    // ERROR 状态 close 不通知驱动
    expect(broken.close(brokenId)).toBe(true);
    expect(closedNotified).toBe(false);
  });
});
