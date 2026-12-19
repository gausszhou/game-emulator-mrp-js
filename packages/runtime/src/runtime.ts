/**
 * MRP 模拟器 —— Mythroad 运行时服务装配（HLE API 注册表）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `MrpRuntime` 把堆分配器、RGB565 显存、定时器队列、位图字体、音频语义与
 * 网络状态机装配到 `AbiBridge` 的函数指针表上，注册合成 HLE API：
 *
 *   堆      mrc_malloc / mrc_free
 *   图形    mr_clearScreen / mr_setPixel / mr_drawLine / mr_drawRect /
 *           mr_fillRect / mr_drawBitmap / mr_drawText
 *   定时器  mr_timerAdd / mr_timerCancel
 *   基础    mr_strlen / mr_strcmp / mr_strcpy / mrc_memcpy / mrc_memset /
 *           mrc_memmove / mrc_memcmp / mr_exit / mr_eventRegister /
 *           mr_resourceSize / mr_resourceRead
 *   音频    mr_audioStart / mr_audioWrite / mr_audioStop / mr_audioSetVolume
 *   网络    mr_socket / mr_connect / mr_getSocketState / mr_send / mr_recv /
 *           mr_closeSocket
 *
 * API 名称与语义是 v1 合成约定（完整列表与返回值约定见 packages/runtime/README.md）；
 * 真实商业 MRP 的 API 名称 / 私有参数由阶段 8 的调用追踪逐步映射到这些 HLE 服务。
 * 所有 API 都不直接访问浏览器 API，错误以负返回值或 0 返回，不向 Guest 抛 JS 异常。
 */

import type { AudioSink, Clock } from "@gausszhou/mrp-pal";
import {
  AbiBridge,
  VirtualFileSystem,
  isValidCodeAddress,
  type ApiArgType,
  type ApiCallContext,
  type ApiReturnType,
  type GuestInvocationResult,
  type InvokeGuestOptions,
} from "@gausszhou/mrp-core";
import { AudioService } from "./audio.ts";
import {
  BitmapFont,
  FontRenderer,
  type GlyphResolver,
} from "./font.ts";
import { VgaFrameBuffer } from "./framebuffer.ts";
import {
  MAX_GUEST_BULK_BYTES,
  readCString,
  readCStringBytes,
  readGuestBytes,
  writeGuestBytes,
} from "./guestMemory.ts";
import { HeapAllocator } from "./heap.ts";
import {
  NET_ERROR,
  NetworkError,
  NetworkStateMachine,
  type NetworkDriver,
} from "./network.ts";
import { TimerQueue } from "./timers.ts";

/** 未显式注入时使用的单调时钟（优先 `performance.now()`，否则 `Date.now()`）。 */
function createDefaultClock(): Clock {
  const perf = (globalThis as { performance?: { now?: () => number } })
    .performance;
  if (perf !== undefined && typeof perf.now === "function") {
    return { now: () => perf.now!() };
  }
  return { now: () => Date.now() };
}

export interface MrpRuntimeOptions {
  /** 已创建的 ABI 桥接器（必须未关闭）；运行时在其上注册 HLE API。 */
  readonly bridge: AbiBridge;
  /** 单调时钟；默认使用 `performance.now()` / `Date.now()`。 */
  readonly clock?: Clock;
  /** 宿主音频输出；省略时音频层只保留环形缓冲。 */
  readonly audio?: AudioSink;
  /** 音频环形缓冲容量（字节），默认 64 KiB。 */
  readonly audioRingCapacityBytes?: number;
  /** 宿主注入字体：`BitmapFont` 或按码点解析的字形函数。 */
  readonly font?: BitmapFont | GlyphResolver;
  /** 显存宽度，默认 240。 */
  readonly width?: number;
  /** 显存高度，默认 320。 */
  readonly height?: number;
  /** 资源 / 文件 VFS；省略时创建空 VFS（可由宿主调用方填充）。 */
  readonly vfs?: VirtualFileSystem;
  /** 网络驱动；省略时状态机只维护状态与缓冲（由宿主手动完成连接 / 喂数据）。 */
  readonly networkDriver?: NetworkDriver;
}

export interface TimerDispatchResult {
  readonly timerId: number;
  /** 本轮 `pollTimers(now)` 使用的时刻（毫秒）。 */
  readonly invokedAt: number;
  readonly outcome: GuestInvocationResult;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index]! !== b[index]!) {
      return a[index]! < b[index]! ? -1 : 1;
    }
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

export class MrpRuntime {
  readonly bridge: AbiBridge;
  readonly heap: HeapAllocator;
  readonly framebuffer: VgaFrameBuffer;
  readonly timers: TimerQueue;
  readonly audio: AudioService;
  readonly network: NetworkStateMachine;
  readonly fontRenderer: FontRenderer | undefined;
  readonly vfs: VirtualFileSystem;

  readonly #apiAddresses = new Map<string, number>();
  #exitCode: number | undefined;
  #eventCallback: number | undefined;
  #timerResults: TimerDispatchResult[] | undefined;
  #timerInvokedAt = 0;
  #timerCallbackOptions: InvokeGuestOptions | undefined;
  #disposed = false;

  constructor(options: MrpRuntimeOptions) {
    const bridge = options.bridge;
    if (!(bridge instanceof AbiBridge)) {
      throw new TypeError("MrpRuntime 需要 AbiBridge 实例");
    }
    if (bridge.closed) {
      throw new Error("MrpRuntime 不能使用已关闭的 AbiBridge");
    }
    this.bridge = bridge;
    const clock = options.clock ?? createDefaultClock();
    this.vfs = options.vfs ?? new VirtualFileSystem();
    this.heap = new HeapAllocator(bridge.cpu);
    this.framebuffer = new VgaFrameBuffer(bridge.cpu, {
      ...(options.width !== undefined ? { width: options.width } : {}),
      ...(options.height !== undefined ? { height: options.height } : {}),
    });
    this.timers = new TimerQueue(clock);
    this.audio = new AudioService(options.audio, {
      ...(options.audioRingCapacityBytes !== undefined
        ? { ringCapacityBytes: options.audioRingCapacityBytes }
        : {}),
    });
    this.network = new NetworkStateMachine({
      ...(options.networkDriver !== undefined
        ? { driver: options.networkDriver }
        : {}),
    });
    if (options.font instanceof BitmapFont) {
      this.fontRenderer = new FontRenderer(options.font);
    } else if (typeof options.font === "function") {
      this.fontRenderer = new FontRenderer(
        new BitmapFont({ resolver: options.font }),
      );
    } else {
      this.fontRenderer = undefined;
    }
    this.#registerApis();
  }

  /** 是否已调用过 `mr_exit`。 */
  get exited(): boolean {
    return this.#exitCode !== undefined;
  }

  /** `mr_exit(code)` 记录的退出码；未退出时为 `undefined`。 */
  get exitCode(): number | undefined {
    return this.#exitCode;
  }

  /** 已注册的 HLE API 名称（按注册顺序）。 */
  apiNames(): string[] {
    return this.bridge.listApis().map((api) => api.name);
  }

  /** 按名称查询跳板地址；未注册返回 `undefined`。 */
  apiAddress(name: string): number | undefined {
    return this.#apiAddresses.get(name);
  }

  /**
   * 触发所有到期定时器，并通过 `AbiBridge.invokeGuest` 重入 Guest 回调。
   *
   * `now` 省略时读取时钟；周期定时器按 `now + intervalMs` 重排。
   * 回调以 `R0 = timerId` 调用，返回结果与触发时刻一并返回。
   */
  pollTimers(
    now?: number,
    options: InvokeGuestOptions = {},
  ): TimerDispatchResult[] {
    const results: TimerDispatchResult[] = [];
    const invokedAt = now ?? this.timers.now();
    this.#timerResults = results;
    this.#timerInvokedAt = invokedAt;
    this.#timerCallbackOptions = options;
    try {
      this.timers.runDue(invokedAt);
    } finally {
      this.#timerResults = undefined;
      this.#timerCallbackOptions = undefined;
    }
    return results;
  }

  /**
   * 触发已注册的 Guest 事件回调（`R0=code, R1=p1, R2=p2`）。
   *
   * 尚未注册回调时返回 `null`；重入规则由 `AbiBridge.invokeGuest` 负责
   * （Guest 执行期间调用会进入事件队列并返回 `{ status: "queued" }`）。
   */
  dispatchEvent(
    code: number,
    p1 = 0,
    p2 = 0,
    options: InvokeGuestOptions = {},
  ): GuestInvocationResult | null {
    if (this.#eventCallback === undefined) return null;
    return this.bridge.invokeGuest(this.#eventCallback, [code, p1, p2], options);
  }

  /** 把音频环形缓冲中的完整 PCM 采样交给宿主 AudioSink；返回送出的字节数。 */
  flushAudio(): number {
    return this.audio.flush();
  }

  /** 清理定时器、事件回调、音频与 Socket（不关闭 AbiBridge / CPU）。 */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.timers.clear();
    this.#eventCallback = undefined;
    this.audio.stop();
    for (const snapshot of this.network.listSockets()) {
      this.network.close(snapshot.id);
    }
  }

  #define(
    name: string,
    args: readonly ApiArgType[],
    returns: ApiReturnType,
    implementation: (context: ApiCallContext, ...values: number[]) => number | void,
  ): void {
    const registered = this.bridge.registerApi(
      { name, args, returns },
      implementation,
    );
    this.#apiAddresses.set(name, registered.address);
  }

  #registerApis(): void {
    const cpu = this.bridge.cpu;
    this.#define("mrc_malloc", ["u32"], "pointer", (_context, size) => {
      try {
        return this.heap.malloc(size);
      } catch {
        return 0;
      }
    });
    this.#define("mrc_free", ["pointer"], "i32", (_context, pointer) => {
      try {
        this.heap.free(pointer);
        return 0;
      } catch {
        return -1;
      }
    });

    const draw = (operation: () => void): number => {
      try {
        operation();
        this.framebuffer.flush();
        return 0;
      } catch {
        return -1;
      }
    };
    this.#define("mr_clearScreen", ["u32"], "i32", (_context, color) =>
      draw(() => this.framebuffer.clear(color)),
    );
    this.#define("mr_setPixel", ["i32", "i32", "u32"], "i32", (_context, x, y, color) =>
      draw(() => {
        this.framebuffer.setPixel(x, y, color);
      }),
    );
    this.#define(
      "mr_drawLine",
      ["i32", "i32", "i32", "i32", "u32"],
      "i32",
      (_context, x0, y0, x1, y1, color) =>
        draw(() => {
          this.framebuffer.drawLine(x0, y0, x1, y1, color);
        }),
    );
    this.#define(
      "mr_drawRect",
      ["i32", "i32", "i32", "i32", "u32"],
      "i32",
      (_context, x, y, width, height, color) =>
        draw(() => {
          this.framebuffer.drawRect(x, y, width, height, color);
        }),
    );
    this.#define(
      "mr_fillRect",
      ["i32", "i32", "i32", "i32", "u32"],
      "i32",
      (_context, x, y, width, height, color) =>
        draw(() => {
          this.framebuffer.fillRect(x, y, width, height, color);
        }),
    );
    this.#define(
      "mr_drawBitmap",
      ["i32", "i32", "i32", "i32", "pointer"],
      "i32",
      (_context, x, y, width, height, source) =>
        draw(() => {
          this.framebuffer.drawBitmap(x, y, width, height, source);
        }),
    );
    this.#define(
      "mr_drawText",
      ["i32", "i32", "pointer", "u32"],
      "i32",
      (_context, x, y, textPointer, color) => {
        if (this.fontRenderer === undefined) return -1;
        return draw(() => {
          const text = readCString(cpu, textPointer);
          this.fontRenderer!.drawText(this.framebuffer, text, x, y, color);
        });
      },
    );

    this.#define(
      "mr_timerAdd",
      ["u32", "u32", "pointer"],
      "i32",
      (_context, delayMs, intervalMs, callbackPointer) => {
        if (!isValidCodeAddress(callbackPointer)) return -1;
        let timerId = 0;
        try {
            timerId = this.timers.schedule(
              delayMs,
              () => {
              const outcome = this.bridge.invokeGuest(
                callbackPointer,
                [timerId],
                this.#timerCallbackOptions ?? {},
              );
              this.#timerResults?.push({
                timerId,
                invokedAt: this.#timerInvokedAt,
                outcome,
              });
            },
            { intervalMs },
          );
        } catch {
          return -1;
        }
        return timerId;
      },
    );
    this.#define("mr_timerCancel", ["u32"], "i32", (_context, timerId) =>
      this.timers.cancel(timerId) ? 0 : -1,
    );

    this.#define("mr_strlen", ["pointer"], "i32", (_context, pointer) => {
      try {
        return readCStringBytes(cpu, pointer).length;
      } catch {
        return -1;
      }
    });
    this.#define("mr_strcmp", ["pointer", "pointer"], "i32", (_context, a, b) => {
      try {
        return compareBytes(
          readCStringBytes(cpu, a),
          readCStringBytes(cpu, b),
        );
      } catch {
        return 0;
      }
    });
    this.#define("mr_strcpy", ["pointer", "pointer"], "i32", (_context, destination, source) => {
      try {
        const bytes = readCStringBytes(cpu, source);
        const copy = new Uint8Array(bytes.length + 1);
        copy.set(bytes);
        writeGuestBytes(cpu, destination, copy);
        return bytes.length;
      } catch {
        return -1;
      }
    });
    this.#define(
      "mrc_memcpy",
      ["pointer", "pointer", "u32"],
      "pointer",
      (_context, destination, source, length) => {
        try {
          if (length === 0) return destination;
          const bytes = readGuestBytes(cpu, source, length);
          writeGuestBytes(cpu, destination, bytes);
          return destination;
        } catch {
          return 0;
        }
      },
    );
    this.#define(
      "mrc_memset",
      ["pointer", "u32", "u32"],
      "pointer",
      (_context, destination, value, length) => {
        try {
          if (length === 0) return destination;
          if (length > MAX_GUEST_BULK_BYTES) return 0;
          writeGuestBytes(
            cpu,
            destination,
            new Uint8Array(length).fill(value & 0xff),
          );
          return destination;
        } catch {
          return 0;
        }
      },
    );
    this.#define(
      "mrc_memmove",
      ["pointer", "pointer", "u32"],
      "pointer",
      (_context, destination, source, length) => {
        try {
          if (length === 0) return destination;
          const bytes = readGuestBytes(cpu, source, length);
          writeGuestBytes(cpu, destination, bytes);
          return destination;
        } catch {
          return 0;
        }
      },
    );
    this.#define(
      "mrc_memcmp",
      ["pointer", "pointer", "u32"],
      "i32",
      (_context, a, b, length) => {
        try {
          if (length === 0) return 0;
          const left = readGuestBytes(cpu, a, length);
          const right = readGuestBytes(cpu, b, length);
          return compareBytes(left, right);
        } catch {
          return 0;
        }
      },
    );
    this.#define("mr_exit", ["i32"], "i32", (_context, code) => {
      this.#exitCode = code;
      this.bridge.stopGuest();
      return 0;
    });
    this.#define(
      "mr_eventRegister",
      ["pointer"],
      "i32",
      (_context, callbackPointer) => {
        if (!isValidCodeAddress(callbackPointer)) return -1;
        this.#eventCallback = callbackPointer >>> 0;
        return 0;
      },
    );
    this.#define(
      "mr_resourceSize",
      ["pointer"],
      "i32",
      (_context, namePointer) => {
        try {
          const size = this.vfs.size(readCString(cpu, namePointer));
          return size ?? -1;
        } catch {
          return -1;
        }
      },
    );
    this.#define(
      "mr_resourceRead",
      ["pointer", "pointer", "u32"],
      "i32",
      (_context, namePointer, destination, maxLength) => {
        try {
          const data = this.vfs.readFile(readCString(cpu, namePointer));
          if (data === undefined) return -1;
          const count = Math.min(maxLength, data.length);
          if (count > 0) {
            writeGuestBytes(cpu, destination, data.subarray(0, count));
          }
          return count;
        } catch {
          return -1;
        }
      },
    );

    this.#define(
      "mr_audioStart",
      ["u32", "u32"],
      "i32",
      (_context, sampleRate, channels) => {
        try {
          this.audio.start(sampleRate, channels);
          return 0;
        } catch {
          return -1;
        }
      },
    );
    this.#define(
      "mr_audioWrite",
      ["pointer", "u32"],
      "i32",
      (_context, pointer, length) => {
        if (!this.audio.playing) return -1;
        if (length === 0) return 0;
        const readable = Math.min(length, this.audio.freeBytes);
        if (readable === 0) return 0;
        try {
          return this.audio.write(readGuestBytes(cpu, pointer, readable));
        } catch {
          return -1;
        }
      },
    );
    this.#define("mr_audioStop", [], "i32", () => {
      this.audio.stop();
      return 0;
    });
    this.#define(
      "mr_audioSetVolume",
      ["u32"],
      "i32",
      (_context, volume) => {
        try {
          this.audio.setVolume(volume);
          return 0;
        } catch {
          return -1;
        }
      },
    );

    this.#define(
      "mr_socket",
      ["i32", "i32"],
      "i32",
      (_context, type, protocol) => {
        try {
          return this.network.socket(type, protocol);
        } catch (error) {
          return error instanceof NetworkError ? error.code : -1;
        }
      },
    );
    this.#define(
      "mr_connect",
      ["i32", "u32", "i32", "i32"],
      "i32",
      (_context, socketId, ip, port, type) => {
        try {
          return this.network.connect(socketId, ip, port, type);
        } catch (error) {
          return error instanceof NetworkError ? error.code : -1;
        }
      },
    );
    this.#define(
      "mr_getSocketState",
      ["i32"],
      "i32",
      (_context, socketId) => {
        try {
          return this.network.getState(socketId);
        } catch (error) {
          return error instanceof NetworkError ? error.code : -1;
        }
      },
    );
    this.#define(
      "mr_send",
      ["i32", "pointer", "u32"],
      "i32",
      (_context, socketId, pointer, length) => {
        try {
          const data = readGuestBytes(cpu, pointer, length);
          return this.network.send(socketId, data);
        } catch (error) {
          return error instanceof NetworkError
            ? error.code
            : NET_ERROR.INVALID_ARGUMENT;
        }
      },
    );
    this.#define(
      "mr_recv",
      ["i32", "pointer", "u32"],
      "i32",
      (_context, socketId, pointer, maxLength) => {
        try {
          const data = this.network.recv(socketId, maxLength);
          if (data.length > 0) writeGuestBytes(cpu, pointer, data);
          return data.length;
        } catch (error) {
          return error instanceof NetworkError
            ? error.code
            : NET_ERROR.INVALID_ARGUMENT;
        }
      },
    );
    this.#define("mr_closeSocket", ["i32"], "i32", (_context, socketId) => {
      try {
        return this.network.close(socketId)
          ? 0
          : NET_ERROR.INVALID_SOCKET;
      } catch {
        return NET_ERROR.INVALID_SOCKET;
      }
    });
    this.#define("mr_getSocketError", ["i32"], "i32", (_context, socketId) => {
      try {
        return this.network.getLastError(socketId);
      } catch (error) {
        return error instanceof NetworkError
          ? error.code
          : NET_ERROR.INVALID_ARGUMENT;
      }
    });
  }
}
