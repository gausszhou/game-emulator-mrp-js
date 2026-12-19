/**
 * MRP 模拟器 —— 浏览器 WebSocket 异步网络驱动（运行在 Web Worker）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `NetworkStateMachine` 维护 Socket 状态与环形缓冲，本驱动把 `connect / send /
 * close` 映射到浏览器 `WebSocket`（二进制帧），并在异步 open / message / error /
 * close 回调中通过 `NetworkHost` 回写状态机：
 *   - 连接地址：`ws://<ip>:<port>/`（`connectType === 1` 时用 `wss://`；
 *     `ip === 0` 映射为 `127.0.0.1`），可用 `urlFor` 覆盖以适配代理；
 *   - 连接超时（默认 10s）→ `completeConnect(false, NET_ERROR.TIMEOUT)`；
 *   - 打开前失败 / 关闭 → `CONNECTION_FAILED`；打开后错误 → `fail(CONNECTION_FAILED)`；
 *     打开后远端关闭 → `remoteClose(CONNECTION_CLOSED)`；
 *   - 离线（`navigator.onLine === false`）或缺少 WebSocket → `HOST_UNAVAILABLE`；
 *   - 二进制消息按 ArrayBuffer / TypedArray / Blob / 文本转换为 `Uint8Array`
 *     写入状态机接收缓冲。
 *
 * 浏览器无法开启原始 TCP，因此合成 HLE 的 TCP 类 Socket 仅通过 WebSocket 承载
 * （真实 MRP 协议适配留待后续兼容阶段评估）；所有操作均异步，不阻塞主循环。
 */

import {
  NET_ERROR,
  type NetworkDriver,
  type NetworkHost,
} from "@gausszhou/mrp";

export interface WebSocketLike {
  binaryType: string;
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface BrowserNetworkDriverOptions {
  /** 测试 / 扩展用：注入 WebSocket 工厂。 */
  readonly createWebSocket?: (url: string) => WebSocketLike;
  /** 连接超时毫秒数（<=0 关闭超时），默认 10000。 */
  readonly connectTimeoutMs?: number;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  /** 离线判断（默认 `navigator.onLine === false`）。 */
  readonly isOffline?: () => boolean;
  /** 把 (ip, port, connectType) 映射为 WebSocket URL。 */
  readonly urlFor?: (ip: number, port: number, connectType: number) => string;
}

interface SocketEntry {
  readonly ws: WebSocketLike;
  timer: unknown;
  opened: boolean;
  finished: boolean;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const WS_OPEN = 1;

export function formatIpv4(ip: number): string {
  const value = ip >>> 0;
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join(".");
}

export function defaultWebSocketUrl(
  ip: number,
  port: number,
  connectType: number,
): string {
  const scheme = connectType === 1 ? "wss" : "ws";
  const host = (ip >>> 0) === 0 ? "127.0.0.1" : formatIpv4(ip);
  return `${scheme}://${host}:${port}/`;
}

function defaultCreateWebSocket(url: string): WebSocketLike {
  if (typeof WebSocket === "undefined") {
    throw new Error("当前环境没有 WebSocket");
  }
  const socket = new WebSocket(url) as unknown as WebSocketLike;
  socket.binaryType = "arraybuffer";
  return socket;
}

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.length);
  copy.set(data);
  return copy.buffer;
}

export class BrowserNetworkDriver implements NetworkDriver {
  readonly #sockets = new Map<number, SocketEntry>();
  readonly #createWebSocket: (url: string) => WebSocketLike;
  readonly #usingDefaultFactory: boolean;
  readonly #connectTimeoutMs: number;
  readonly #setTimer: (callback: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #isOffline: () => boolean;
  readonly #urlFor: (ip: number, port: number, connectType: number) => string;
  #hostRef: NetworkHost | undefined;

  constructor(options: BrowserNetworkDriverOptions = {}) {
    this.#usingDefaultFactory = options.createWebSocket === undefined;
    this.#createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.#connectTimeoutMs =
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.#setTimer =
      options.setTimer ??
      ((callback, ms) => setTimeout(callback, ms) as unknown as unknown);
    this.#clearTimer =
      options.clearTimer ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.#isOffline =
      options.isOffline ??
      (() =>
        typeof navigator !== "undefined" &&
        typeof navigator.onLine === "boolean" &&
        navigator.onLine === false);
    this.#urlFor = options.urlFor ?? defaultWebSocketUrl;
  }

  bind(host: NetworkHost): void {
    this.#hostRef = host;
  }

  connect(socketId: number, ip: number, port: number, type: number): void {
    const host = this.#hostRef;
    this.#discardEntry(socketId, false);
    const offline = this.#isOffline();
    if (offline) {
      host?.completeConnect(socketId, false, NET_ERROR.HOST_UNAVAILABLE);
      return;
    }
    let ws: WebSocketLike;
    try {
      ws = this.#createWebSocket(this.#urlFor(ip, port, type));
      ws.binaryType = "arraybuffer";
    } catch {
      const code =
        this.#usingDefaultFactory && typeof WebSocket === "undefined"
          ? NET_ERROR.HOST_UNAVAILABLE
          : NET_ERROR.CONNECTION_FAILED;
      host?.completeConnect(socketId, false, code);
      return;
    }
    const entry: SocketEntry = {
      ws,
      timer: undefined,
      opened: false,
      finished: false,
    };
    this.#sockets.set(socketId, entry);

    ws.onopen = () => {
      if (entry.finished || !this.#isCurrent(socketId, entry)) return;
      this.#cancelTimer(entry);
      entry.opened = true;
      host?.completeConnect(socketId, true);
    };
    ws.onmessage = (event) => {
      if (entry.finished || !entry.opened || !this.#isCurrent(socketId, entry)) {
        return;
      }
      this.#deliverMessage(socketId, event?.data);
    };
    ws.onerror = () => {
      if (entry.finished || !this.#isCurrent(socketId, entry)) return;
      this.#finish(socketId, entry, true, (target) => {
        if (entry.opened) {
          target?.fail(socketId, NET_ERROR.CONNECTION_FAILED);
        } else {
          target?.completeConnect(socketId, false, NET_ERROR.CONNECTION_FAILED);
        }
      });
    };
    ws.onclose = () => {
      if (entry.finished || !this.#isCurrent(socketId, entry)) return;
      this.#finish(socketId, entry, false, (target) => {
        if (entry.opened) {
          target?.remoteClose(socketId, NET_ERROR.CONNECTION_CLOSED);
        } else {
          target?.completeConnect(socketId, false, NET_ERROR.CONNECTION_FAILED);
        }
      });
    };

    if (this.#connectTimeoutMs > 0) {
      entry.timer = this.#setTimer(() => {
        if (
          entry.finished ||
          entry.opened ||
          !this.#isCurrent(socketId, entry)
        ) {
          return;
        }
        this.#finish(socketId, entry, true, (target) => {
          target?.completeConnect(socketId, false, NET_ERROR.TIMEOUT);
        });
      }, this.#connectTimeoutMs);
    }
  }

  send(socketId: number, data: Uint8Array): void {
    const entry = this.#sockets.get(socketId);
    if (entry === undefined || entry.finished || !entry.opened) return;
    try {
      if (typeof entry.ws.readyState !== "number" || entry.ws.readyState !== WS_OPEN) {
        throw new Error("WebSocket 未处于 OPEN 状态");
      }
      entry.ws.send(toArrayBuffer(data));
    } catch {
      this.#finish(socketId, entry, true, (target) => {
        target?.fail(socketId, NET_ERROR.CONNECTION_FAILED);
      });
    }
  }

  close(socketId: number): void {
    this.#discardEntry(socketId, true);
  }

  /** 当前活跃驱动侧 Socket 数（诊断 / 测试用）。 */
  get activeSockets(): number {
    return this.#sockets.size;
  }

  #isCurrent(socketId: number, entry: SocketEntry): boolean {
    return this.#sockets.get(socketId) === entry;
  }

  #finish(
    socketId: number,
    entry: SocketEntry,
    closeSocket: boolean,
    notify: (host: NetworkHost | undefined) => void,
  ): void {
    if (entry.finished) return;
    entry.finished = true;
    this.#cancelTimer(entry);
    this.#sockets.delete(socketId);
    if (closeSocket) {
      try {
        entry.ws.close();
      } catch {
        // 已关闭 / 不可关闭时忽略
      }
    }
    notify(this.#hostRef);
  }

  #discardEntry(socketId: number, closeSocket: boolean): void {
    const entry = this.#sockets.get(socketId);
    if (entry === undefined) return;
    entry.finished = true;
    this.#cancelTimer(entry);
    this.#sockets.delete(socketId);
    if (closeSocket) {
      try {
        entry.ws.close(1000, "client close");
      } catch {
        // 忽略关闭异常
      }
    }
  }

  #cancelTimer(entry: SocketEntry): void {
    if (entry.timer !== undefined) {
      this.#clearTimer(entry.timer);
      entry.timer = undefined;
    }
  }

  #deliverMessage(socketId: number, data: unknown): void {
    if (data === null || data === undefined) return;
    if (data instanceof ArrayBuffer) {
      this.#receiveBytes(socketId, new Uint8Array(data));
      return;
    }
    if (ArrayBuffer.isView(data)) {
      const view = data as ArrayBufferView;
      this.#receiveBytes(
        socketId,
        new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
      );
      return;
    }
    if (typeof data === "string") {
      this.#receiveBytes(socketId, new TextEncoder().encode(data));
      return;
    }
    if (
      typeof data === "object" &&
      data !== null &&
      typeof (data as { arrayBuffer?: unknown }).arrayBuffer === "function"
    ) {
      void (data as { arrayBuffer(): Promise<ArrayBuffer> })
        .arrayBuffer()
        .then((buffer) => {
          this.#receiveBytes(socketId, new Uint8Array(buffer));
        })
        .catch(() => {
          // Blob 读取失败：忽略该消息
        });
    }
  }

  #receiveBytes(socketId: number, bytes: Uint8Array): void {
    try {
      this.#hostRef?.receive(socketId, bytes);
    } catch {
      // Socket 已断开 / 进入 ERROR：忽略迟到数据
    }
  }
}
