/**
 * MRP 模拟器 —— 异步网络状态机（Socket 状态 + 收 / 发环形缓冲）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 语义层只维护每个 Socket 的状态机与有界环形缓冲，不直接发起网络请求：
 *   - `socket()` 创建 Socket（状态 CLOSED，尚未连接）；
 *   - `connect()` 进入 CONNECTING 并通知可选 `NetworkDriver.connect`；
 *     宿主驱动完成后调用 `completeConnect(id, ok)` 进入 CONNECTED / ERROR；
 *   - `receive()` 由宿主在数据到达时写入接收环形缓冲（满则丢弃并计数）；
 *   - `recv()` 供 Guest 从接收环形缓冲读取；`send()` 写入发送环形缓冲并通知
 *     驱动的 `send(socketId, data)`；
 *   - `close()` 通知驱动并移除 Socket。
 *
 * 浏览器宿主在阶段 7 用 Web Worker / 异步 I/O 实现 `NetworkDriver`；本包保持
 * DOM-free，可在 Node 测试中通过同步假驱动与手动 `receive()` 驱动状态机。
 */

import { ByteRingBuffer } from "./ringBuffer.ts";

export const SOCKET_STATE = {
  CLOSED: 0,
  CONNECTING: 1,
  CONNECTED: 2,
  ERROR: 3,
} as const;

export type SocketState = (typeof SOCKET_STATE)[keyof typeof SOCKET_STATE];

/** 网络操作错误码（负数，供 Guest API 直接返回）。 */
export const NET_ERROR = {
  INVALID_SOCKET: -1,
  NOT_CONNECTED: -2,
  BUFFER_FULL: -3,
  ALREADY_CONNECTED: -4,
  MAX_SOCKETS: -5,
  INVALID_ARGUMENT: -6,
  INVALID_STATE: -7,
} as const;

export class NetworkError extends Error {
  /** 负数错误码，对应 `NET_ERROR`。 */
  readonly code: number;

  constructor(message: string, code: number) {
    super(message);
    this.name = "NetworkError";
    this.code = code;
  }
}

/** 宿主网络驱动接口；方法不得阻塞，回调通过状态机实例的方法回到运行时。 */
export interface NetworkDriver {
  connect(socketId: number, ip: number, port: number, type: number): void;
  /** 接收 `send()` 已写入发送缓冲的字节（已复制，驱动可异步处理）。 */
  send(socketId: number, data: Uint8Array): void;
  close(socketId: number): void;
}

export const DEFAULT_SOCKET_RX_CAPACITY = 64 * 1024;
export const DEFAULT_SOCKET_TX_CAPACITY = 64 * 1024;
export const DEFAULT_MAX_SOCKETS = 64;

export interface NetworkStateMachineOptions {
  readonly driver?: NetworkDriver;
  readonly rxCapacityBytes?: number;
  readonly txCapacityBytes?: number;
  readonly maxSockets?: number;
}

export interface SocketSnapshot {
  readonly id: number;
  readonly type: number;
  readonly protocol: number;
  readonly state: SocketState;
  readonly remoteIp: number;
  readonly remotePort: number;
  /** 最近一次 connect 传入的 type 参数。 */
  readonly connectType: number;
  readonly rxAvailable: number;
  readonly txAvailable: number;
  readonly rxDroppedBytes: number;
}

interface SocketRecord {
  readonly id: number;
  readonly type: number;
  readonly protocol: number;
  state: SocketState;
  remoteIp: number;
  remotePort: number;
  connectType: number;
  readonly rx: ByteRingBuffer;
  readonly tx: ByteRingBuffer;
  rxDroppedBytes: number;
}

function requireInteger(value: number, label: string): void {
  if (!Number.isInteger(value)) {
    throw new NetworkError(
      `${label} 必须是整数：${String(value)}`,
      NET_ERROR.INVALID_ARGUMENT,
    );
  }
}

function validateCapacity(value: number, label: string): number {
  requireInteger(value, label);
  if (value <= 0) {
    throw new NetworkError(
      `${label} 必须是正整数：${String(value)}`,
      NET_ERROR.INVALID_ARGUMENT,
    );
  }
  return value;
}

export class NetworkStateMachine {
  readonly #driver: NetworkDriver | undefined;
  readonly #rxCapacity: number;
  readonly #txCapacity: number;
  readonly #maxSockets: number;
  readonly #sockets = new Map<number, SocketRecord>();
  #nextId = 1;

  constructor(options: NetworkStateMachineOptions = {}) {
    this.#driver = options.driver;
    this.#rxCapacity = validateCapacity(
      options.rxCapacityBytes ?? DEFAULT_SOCKET_RX_CAPACITY,
      "rxCapacityBytes",
    );
    this.#txCapacity = validateCapacity(
      options.txCapacityBytes ?? DEFAULT_SOCKET_TX_CAPACITY,
      "txCapacityBytes",
    );
    this.#maxSockets = validateCapacity(
      options.maxSockets ?? DEFAULT_MAX_SOCKETS,
      "maxSockets",
    );
  }

  get socketCount(): number {
    return this.#sockets.size;
  }

  /** 创建 Socket（状态 CLOSED）；活跃 Socket 达上限时抛 `MAX_SOCKETS`。 */
  socket(type: number, protocol: number): number {
    requireInteger(type, "socket type");
    requireInteger(protocol, "socket protocol");
    if (this.#sockets.size >= this.#maxSockets) {
      throw new NetworkError(
        `Socket 数量已达上限 ${this.#maxSockets}`,
        NET_ERROR.MAX_SOCKETS,
      );
    }
    const id = this.#nextId++;
    const record: SocketRecord = {
      id,
      type,
      protocol,
      state: SOCKET_STATE.CLOSED,
      remoteIp: 0,
      remotePort: 0,
      connectType: 0,
      rx: new ByteRingBuffer(this.#rxCapacity),
      tx: new ByteRingBuffer(this.#txCapacity),
      rxDroppedBytes: 0,
    };
    this.#sockets.set(id, record);
    return id;
  }

  /**
   * 发起连接：状态 CLOSED / ERROR → CONNECTING，并通知驱动。
   *
   * 已处于 CONNECTING 或 CONNECTED 抛出 `ALREADY_CONNECTED`。
   */
  connect(
    socketId: number,
    ip: number,
    port: number,
    type: number,
  ): number {
    const record = this.#require(socketId);
    requireInteger(ip, "ip");
    requireInteger(port, "port");
    requireInteger(type, "connect type");
    if (ip < 0 || ip > 0xffff_ffff) {
      throw new NetworkError(
        `ip 超出 32 位范围：${String(ip)}`,
        NET_ERROR.INVALID_ARGUMENT,
      );
    }
    if (port < 0 || port > 65_535) {
      throw new NetworkError(
        `端口超出范围 0..65535：${String(port)}`,
        NET_ERROR.INVALID_ARGUMENT,
      );
    }
    if (
      record.state === SOCKET_STATE.CONNECTING ||
      record.state === SOCKET_STATE.CONNECTED
    ) {
      throw new NetworkError(
        `Socket ${socketId} 已连接或正在连接`,
        NET_ERROR.ALREADY_CONNECTED,
      );
    }
    record.state = SOCKET_STATE.CONNECTING;
    record.remoteIp = ip >>> 0;
    record.remotePort = port;
    record.connectType = type;
    record.rxDroppedBytes = 0;
    this.#driver?.connect(record.id, record.remoteIp, port, type);
    return 0;
  }

  /** 查询 Socket 状态码（`SOCKET_STATE`）；未知 Socket 抛出 `INVALID_SOCKET`。 */
  getState(socketId: number): SocketState {
    return this.#require(socketId).state;
  }

  /**
   * 宿主 / 驱动报告连接完成（`ok=false` 进入 ERROR 状态）。
   *
   * 只有当 Socket 处于 CONNECTING 时生效并返回 `true`，否则返回 `false`。
   */
  completeConnect(socketId: number, ok: boolean): boolean {
    const record = this.#require(socketId);
    if (record.state !== SOCKET_STATE.CONNECTING) return false;
    record.state = ok ? SOCKET_STATE.CONNECTED : SOCKET_STATE.ERROR;
    if (!ok) {
      record.rx.clear();
      record.tx.clear();
    }
    return true;
  }

  /**
   * 宿主写入到达的数据到接收环形缓冲；返回接受的字节数（满则丢弃并计数）。
   *
   * 仅在 CONNECTED 状态可接收，否则抛出 `NOT_CONNECTED`。
   */
  receive(socketId: number, data: Uint8Array): number {
    const record = this.#require(socketId);
    if (record.state !== SOCKET_STATE.CONNECTED) {
      throw new NetworkError(
        `Socket ${socketId} 未连接，无法接收数据`,
        NET_ERROR.NOT_CONNECTED,
      );
    }
    if (!(data instanceof Uint8Array)) {
      throw new TypeError("receive 需要 Uint8Array");
    }
    const accepted = record.rx.write(data);
    record.rxDroppedBytes += data.length - accepted;
    return accepted;
  }

  /** 写出数据到发送环形缓冲并通知驱动；返回接受字节数（可能部分）。 */
  send(socketId: number, data: Uint8Array): number {
    const record = this.#require(socketId);
    if (record.state !== SOCKET_STATE.CONNECTED) {
      throw new NetworkError(
        `Socket ${socketId} 未连接，无法发送数据`,
        NET_ERROR.NOT_CONNECTED,
      );
    }
    if (!(data instanceof Uint8Array)) {
      throw new TypeError("send 需要 Uint8Array");
    }
    const accepted = record.tx.write(data);
    if (accepted > 0) {
      this.#driver?.send(socketId, data.slice(0, accepted));
    }
    return accepted;
  }

  /** 从接收环形缓冲读取至多 `maxLength` 字节；无数据时返回空数组。 */
  recv(socketId: number, maxLength: number): Uint8Array {
    const record = this.#require(socketId);
    if (record.state !== SOCKET_STATE.CONNECTED) {
      throw new NetworkError(
        `Socket ${socketId} 未连接，无法读取数据`,
        NET_ERROR.NOT_CONNECTED,
      );
    }
    if (!Number.isInteger(maxLength) || maxLength < 0) {
      throw new NetworkError(
        `recv 长度必须是非负整数：${String(maxLength)}`,
        NET_ERROR.INVALID_ARGUMENT,
      );
    }
    return record.rx.read(maxLength);
  }

  /**
   * 关闭并移除 Socket；不存在的 Socket 返回 `false`。
   *
   * 处于 CONNECTING / CONNECTED 时通知驱动 `close`。
   */
  close(socketId: number): boolean {
    const record = this.#sockets.get(socketId);
    if (record === undefined) return false;
    this.#sockets.delete(socketId);
    if (
      record.state === SOCKET_STATE.CONNECTING ||
      record.state === SOCKET_STATE.CONNECTED
    ) {
      this.#driver?.close(socketId);
    }
    record.rx.clear();
    record.tx.clear();
    return true;
  }

  /** Socket 快照；未知 Socket 抛出 `INVALID_SOCKET`。 */
  snapshot(socketId: number): SocketSnapshot {
    return this.#snapshot(this.#require(socketId));
  }

  /** 所有活跃 Socket 的快照（按 ID 升序）。 */
  listSockets(): SocketSnapshot[] {
    return [...this.#sockets.values()]
      .sort((a, b) => a.id - b.id)
      .map((record) => this.#snapshot(record));
  }

  #require(socketId: number): SocketRecord {
    if (!Number.isInteger(socketId)) {
      throw new NetworkError(
        `Socket ID 必须是整数：${String(socketId)}`,
        NET_ERROR.INVALID_ARGUMENT,
      );
    }
    const record = this.#sockets.get(socketId);
    if (record === undefined) {
      throw new NetworkError(
        `无效的 Socket ID：${socketId}`,
        NET_ERROR.INVALID_SOCKET,
      );
    }
    return record;
  }

  #snapshot(record: SocketRecord): SocketSnapshot {
    return {
      id: record.id,
      type: record.type,
      protocol: record.protocol,
      state: record.state,
      remoteIp: record.remoteIp,
      remotePort: record.remotePort,
      connectType: record.connectType,
      rxAvailable: record.rx.available,
      txAvailable: record.tx.available,
      rxDroppedBytes: record.rxDroppedBytes,
    };
  }
}
