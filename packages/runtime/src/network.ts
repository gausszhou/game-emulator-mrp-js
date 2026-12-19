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
  /** 连接超时（驱动在 connectTimeoutMs 内未收到 open）。 */
  TIMEOUT: -8,
  /** 连接失败（拒绝连接、握手失败或驱动错误）。 */
  CONNECTION_FAILED: -9,
  /** 连接被远端 / 网络关闭。 */
  CONNECTION_CLOSED: -10,
  /** 当前宿主 / 环境不可用（离线、无 WebSocket、页面禁用网络等）。 */
  HOST_UNAVAILABLE: -11,
} as const;

/** 网络事件种类（作为 Guest 事件回调 `R2` 传入）。 */
export const NETWORK_EVENT_KIND = {
  CONNECTED: 1,
  DATA: 2,
  DISCONNECTED: 3,
  ERROR: 4,
} as const;

export type NetworkEventKind =
  (typeof NETWORK_EVENT_KIND)[keyof typeof NETWORK_EVENT_KIND];

/** 网络状态机产生、由会话层派发给 Guest 通知回调的事件。 */
export interface NetworkEvent {
  readonly kind: NetworkEventKind;
  readonly socketId: number;
  /** 关联错误码（0 表示无错误）；负数对应 `NET_ERROR`。 */
  readonly errorCode: number;
  /** DATA 事件对应的本次到达字节数（其他事件为 0）。 */
  readonly bytes: number;
}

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
  /**
   * 可选：状态机构造完成后注入回调宿主，驱动可在任意异步时刻报告
   * 连接完成 / 数据到达 / 连接失败 / 远端断开。
   */
  bind?(host: NetworkHost): void;
}

/** 状态机向驱动暴露的异步回调接口（保证单线程、非阻塞）。 */
export interface NetworkHost {
  completeConnect(socketId: number, ok: boolean, errorCode?: number): boolean;
  receive(socketId: number, data: Uint8Array): number;
  fail(socketId: number, errorCode?: number): boolean;
  remoteClose(socketId: number, errorCode?: number): boolean;
}

export const DEFAULT_SOCKET_RX_CAPACITY = 64 * 1024;
export const DEFAULT_SOCKET_TX_CAPACITY = 64 * 1024;
export const DEFAULT_MAX_SOCKETS = 64;

export interface NetworkStateMachineOptions {
  readonly driver?: NetworkDriver;
  readonly rxCapacityBytes?: number;
  readonly txCapacityBytes?: number;
  readonly maxSockets?: number;
  /** 待派发网络事件队列上限，默认 128；溢出时丢弃最旧事件并计数。 */
  readonly maxEvents?: number;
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
  /** 最近一次连接 / 传输错误码（0 表示无错误）。 */
  readonly lastError: number;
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
  lastError: number;
}

export const DEFAULT_MAX_NETWORK_EVENTS = 128;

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
  readonly #maxEvents: number;
  readonly #sockets = new Map<number, SocketRecord>();
  readonly #events: NetworkEvent[] = [];
  readonly #host: NetworkHost;
  #droppedEvents = 0;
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
    this.#maxEvents = validateCapacity(
      options.maxEvents ?? DEFAULT_MAX_NETWORK_EVENTS,
      "maxEvents",
    );
    this.#host = {
      completeConnect: (socketId, ok, errorCode) =>
        this.completeConnect(socketId, ok, errorCode),
      receive: (socketId, data) => this.receive(socketId, data),
      fail: (socketId, errorCode) => this.fail(socketId, errorCode),
      remoteClose: (socketId, errorCode) =>
        this.remoteClose(socketId, errorCode),
    };
    this.#driver?.bind?.(this.#host);
  }

  get socketCount(): number {
    return this.#sockets.size;
  }

  /** 待派发网络事件数。 */
  get pendingEvents(): number {
    return this.#events.length;
  }

  /** 因队列上限被丢弃的旧事件数。 */
  get droppedEvents(): number {
    return this.#droppedEvents;
  }

  /** 取出并清空待派发事件（FIFO；连续同一 Socket 的 DATA 事件会合并计数）。 */
  takeEvents(): NetworkEvent[] {
    return this.#events.splice(0);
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
      lastError: 0,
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
    record.lastError = 0;
    record.rx.clear();
    record.tx.clear();
    try {
      this.#driver?.connect(record.id, record.remoteIp, port, type);
    } catch {
      // 同步抛错的驱动视为连接失败；仍按异步失败语义记录
      this.completeConnect(record.id, false, NET_ERROR.CONNECTION_FAILED);
    }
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
  completeConnect(
    socketId: number,
    ok: boolean,
    errorCode?: number,
  ): boolean {
    const record = this.#require(socketId);
    if (record.state !== SOCKET_STATE.CONNECTING) return false;
    record.state = ok ? SOCKET_STATE.CONNECTED : SOCKET_STATE.ERROR;
    if (!ok) {
      record.lastError = normalizeErrorCode(
        errorCode,
        NET_ERROR.CONNECTION_FAILED,
      );
      record.rx.clear();
      record.tx.clear();
    } else {
      record.lastError = 0;
    }
    this.#recordEvent({
      kind: ok ? NETWORK_EVENT_KIND.CONNECTED : NETWORK_EVENT_KIND.ERROR,
      socketId,
      errorCode: record.lastError,
      bytes: 0,
    });
    return true;
  }

  /** 驱动 / 宿主报告运行期连接错误；状态进入 ERROR 并派发 ERROR 事件。 */
  fail(
    socketId: number,
    errorCode: number = NET_ERROR.CONNECTION_FAILED,
  ): boolean {
    const record = this.#require(socketId);
    record.state = SOCKET_STATE.ERROR;
    record.lastError = normalizeErrorCode(errorCode, NET_ERROR.CONNECTION_FAILED);
    record.rx.clear();
    record.tx.clear();
    this.#recordEvent({
      kind: NETWORK_EVENT_KIND.ERROR,
      socketId,
      errorCode: record.lastError,
      bytes: 0,
    });
    return true;
  }

  /** 驱动报告远端关闭 / 网络断开；状态进入 ERROR 并派发 DISCONNECTED 事件。 */
  remoteClose(
    socketId: number,
    errorCode: number = NET_ERROR.CONNECTION_CLOSED,
  ): boolean {
    const record = this.#require(socketId);
    record.state = SOCKET_STATE.ERROR;
    record.lastError = normalizeErrorCode(errorCode, NET_ERROR.CONNECTION_CLOSED);
    record.rx.clear();
    record.tx.clear();
    this.#recordEvent({
      kind: NETWORK_EVENT_KIND.DISCONNECTED,
      socketId,
      errorCode: record.lastError,
      bytes: 0,
    });
    return true;
  }

  /** Socket 最近一次错误码（0 表示无错误）。 */
  getLastError(socketId: number): number {
    return this.#require(socketId).lastError;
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
    if (data.length > 0) {
      this.#recordEvent({
        kind: NETWORK_EVENT_KIND.DATA,
        socketId,
        errorCode: 0,
        bytes: accepted,
      });
    }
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
      try {
        this.#driver?.send(socketId, data.slice(0, accepted));
      } catch {
        this.fail(socketId, NET_ERROR.CONNECTION_FAILED);
      }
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
      try {
        this.#driver?.close(socketId);
      } catch {
        // 关闭通知失败不影响本地状态清理
      }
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
      lastError: record.lastError,
    };
  }

  #recordEvent(event: NetworkEvent): void {
    if (event.kind === NETWORK_EVENT_KIND.DATA) {
      const previous = this.#events[this.#events.length - 1];
      if (
        previous !== undefined &&
        previous.kind === NETWORK_EVENT_KIND.DATA &&
        previous.socketId === event.socketId
      ) {
        this.#events[this.#events.length - 1] = {
          ...previous,
          bytes: previous.bytes + event.bytes,
        };
        return;
      }
    }
    if (this.#events.length >= this.#maxEvents) {
      this.#events.shift();
      this.#droppedEvents += 1;
    }
    this.#events.push(event);
  }
}

function normalizeErrorCode(value: number | undefined, fallback: number): number {
  return value !== undefined &&
    Number.isInteger(value) &&
    value < 0 &&
    value >= -0x8000_0000
    ? value
    : fallback;
}
