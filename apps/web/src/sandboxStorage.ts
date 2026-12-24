/**
 * MRP 模拟器 —— Web 宿主沙盒存储适配器（VFS 存档持久化）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 核心 `VirtualFileSystem` 的 `SandboxStorage` 接口是同步的（见
 * `packages/pal/src/storage.ts`），而浏览器持久化存储（OPFS / IndexedDB）
 * 都是异步的。本适配器因此采用“内存缓存 + 异步落盘”模式：
 *   - 打开时从后端预加载某 MRP 包命名空间下的全部文件到缓存；
 *   - Guest 写入 / 删除只修改缓存并标记脏路径，随后（微任务合并后）
 *     异步把整份命名空间快照写回后端；
 *   - 宿主在切换样本 / 停止 / 释放会话前调用 `flush()` 等待落盘完成。
 *
 * 存档按 MRP 包字节的 SHA-256 隔离到独立命名空间（`pkg-<hex>`），不同游戏
 * 的同名文件不会串档；同一 `.mrp` 在任何会话中重新打开都能恢复存档。
 * 无可用持久化后端（隐私模式 / 非安全上下文 / Node 测试）时退回进程内内存
 * 后端，降级为与未接入持久化时相同的会话内语义，不静默假装已保存——
 * `backend` 字段可供宿主诊断展示。
 */

import {
  VirtualFileSystem,
  type SandboxStorage,
} from "@gausszhou/mrp";
import { requestResult, transactionDone } from "./idb.ts";

export type SandboxStorageBackendKind = "opfs" | "indexeddb" | "memory";

/** 单个后端对命名空间快照的读写契约（整份快照读写，写后由适配器合并）。 */
export interface SandboxStorageBackend {
  readonly kind: SandboxStorageBackendKind;
  load(namespace: string): Promise<Map<string, Uint8Array>>;
  save(namespace: string, files: ReadonlyMap<string, Uint8Array>): Promise<void>;
}

export interface CachedSandboxStorageOptions {
  readonly backend: SandboxStorageBackendKind;
  readonly namespace: string;
  readonly initial?: ReadonlyMap<string, Uint8Array>;
  readonly save: (files: ReadonlyMap<string, Uint8Array>) => Promise<void>;
  readonly onError?: (error: unknown) => void;
}

function copyBytes(data: Uint8Array): Uint8Array {
  return new Uint8Array(data);
}

function copyFiles(
  files: ReadonlyMap<string, Uint8Array>,
): Map<string, Uint8Array> {
  const copy = new Map<string, Uint8Array>();
  for (const [path, data] of files) copy.set(path, copyBytes(data));
  return copy;
}

/**
 * 同步接口、异步落盘的沙盒存储：读写命中内存缓存，写入后合并调度落盘。
 * 落盘失败保留脏路径等待下一次 `flush()` 重试，并通过 `onError` 上报。
 */
export class CachedSandboxStorage implements SandboxStorage {
  readonly backend: SandboxStorageBackendKind;
  readonly namespace: string;
  readonly #files = new Map<string, Uint8Array>();
  readonly #versions = new Map<string, number>();
  readonly #dirty = new Map<string, number>();
  readonly #save: (files: ReadonlyMap<string, Uint8Array>) => Promise<void>;
  readonly #onError: ((error: unknown) => void) | undefined;
  #chain: Promise<void> = Promise.resolve();
  #scheduled = false;

  constructor(options: CachedSandboxStorageOptions) {
    this.backend = options.backend;
    this.namespace = options.namespace;
    this.#save = options.save;
    this.#onError = options.onError;
    if (options.initial !== undefined) {
      for (const [path, data] of options.initial) {
        this.#files.set(path, copyBytes(data));
      }
    }
  }

  /** 尚未落盘的路径数。 */
  get pendingCount(): number {
    return this.#dirty.size;
  }

  list(): readonly string[] {
    return [...this.#files.keys()].sort();
  }

  read(path: string): Uint8Array | undefined {
    const data = this.#files.get(path);
    return data === undefined ? undefined : copyBytes(data);
  }

  write(path: string, data: Uint8Array): void {
    if (typeof path !== "string" || path.length === 0) {
      throw new TypeError("沙盒存储路径必须是非空字符串");
    }
    if (!(data instanceof Uint8Array)) {
      throw new TypeError("沙盒存储内容必须是 Uint8Array");
    }
    this.#files.set(path, copyBytes(data));
    this.#touch(path);
    this.#schedule();
  }

  remove(path: string): void {
    if (!this.#files.delete(path)) return;
    this.#touch(path);
    this.#schedule();
  }

  /** 等待全部脏路径落盘；失败时拒绝且保留脏标记供重试。 */
  flush(): Promise<void> {
    const result = this.#chain.then(() => this.#runFlush());
    this.#chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #runFlush(): Promise<void> {
    if (this.#dirty.size === 0) return;
    const snapshot = copyFiles(this.#files);
    const snapshotVersions = new Map(this.#versions);
    try {
      await this.#save(snapshot);
    } catch (error) {
      this.#onError?.(error);
      throw error;
    }
    // 只清除快照中确实已落盘的路径；快照后新触摸的路径保留脏标记，
    // 且不能仅凭版本相等就清除——落盘后又被改回同版本的操作不存在，
    // 但为防并发写回绕，改为按“dirty 版本仍等于快照版本”判定。
    for (const [path, version] of snapshotVersions) {
      if (
        this.#dirty.get(path) === version &&
        this.#versions.get(path) === version
      ) {
        this.#dirty.delete(path);
      }
    }
    // 快照后新增的脏路径不在 snapshotVersions 中，天然保留。
    if (this.#dirty.size > 0) {
      await this.#runFlush();
    }
  }

  #touch(path: string): void {
    const version = (this.#versions.get(path) ?? 0) + 1;
    this.#versions.set(path, version);
    this.#dirty.set(path, version);
  }

  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      void this.flush().catch(() => undefined);
    });
  }
}

/** 进程内内存后端（无持久化环境兜底 / 测试）；数据随页面生命周期丢失。 */
export class MemorySandboxStorageBackend implements SandboxStorageBackend {
  readonly kind = "memory" as const;
  readonly #byNamespace = new Map<string, Map<string, Uint8Array>>();

  async load(namespace: string): Promise<Map<string, Uint8Array>> {
    const files = this.#byNamespace.get(namespace);
    return files === undefined ? new Map() : copyFiles(files);
  }

  async save(
    namespace: string,
    files: ReadonlyMap<string, Uint8Array>,
  ): Promise<void> {
    this.#byNamespace.set(namespace, copyFiles(files));
  }
}

const OPFS_ROOT_DIR = "mrp-saves";
const OPFS_SNAPSHOT_FILE = "vfs.json";

function bytesToBase64(data: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < data.length; offset += chunk) {
    binary += String.fromCharCode(...data.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 首次打开尚无存档快照时 OPFS 抛出的错误（按名字识别）。 */
function isNotFoundError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === "NotFoundError" || error.name === "NoModificationAllowedError")
  );
}

/** OPFS 后端：每命名空间一个目录，整份快照存为 `vfs.json`（路径→base64）。 */
export class OpfsSandboxStorageBackend implements SandboxStorageBackend {
  readonly kind = "opfs" as const;
  readonly #root: FileSystemDirectoryHandle;

  constructor(root: FileSystemDirectoryHandle) {
    this.#root = root;
  }

  static async open(
    storage?: Pick<StorageManager, "getDirectory">,
  ): Promise<OpfsSandboxStorageBackend> {
    const target = storage ?? navigator.storage;
    if (target === undefined || typeof target.getDirectory !== "function") {
      throw new Error("当前环境没有 OPFS");
    }
    const root = await target.getDirectory();
    const directory = await root.getDirectoryHandle(OPFS_ROOT_DIR, { create: true });
    return new OpfsSandboxStorageBackend(directory);
  }

  async load(namespace: string): Promise<Map<string, Uint8Array>> {
    let directory: FileSystemDirectoryHandle;
    try {
      directory = await this.#namespaceDir(namespace, false);
    } catch (error) {
      // 首次打开、目录尚不存在 → 空存档；其余错误上抛由 openSandboxStorage 降级。
      if (isNotFoundError(error)) return new Map();
      throw error;
    }
    let handle: FileSystemFileHandle;
    try {
      handle = await directory.getFileHandle(OPFS_SNAPSHOT_FILE);
    } catch (error) {
      if (isNotFoundError(error)) return new Map();
      throw error;
    }
    // 快照已存在：内容损坏属于真实故障，必须上抛（由外层降级到下一后端并经
    // onError 上报），不能像“无档读取”一样静默当空存档，否则后续 save 会覆盖.
    const parsed = JSON.parse(await (await handle.getFile()).text()) as {
      files?: unknown;
    };
    if (!Array.isArray(parsed.files)) {
      throw new Error(`沙盒存档快照损坏（命名空间 ${namespace}）`);
    }
    const files = new Map<string, Uint8Array>();
    for (const entry of parsed.files) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new Error(`沙盒存档快照损坏（命名空间 ${namespace}）`);
      }
      const [path, encoded] = entry as [unknown, unknown];
      if (typeof path !== "string" || typeof encoded !== "string") {
        throw new Error(`沙盒存档快照损坏（命名空间 ${namespace}）`);
      }
      files.set(path, base64ToBytes(encoded));
    }
    return files;
  }

  async save(
    namespace: string,
    files: ReadonlyMap<string, Uint8Array>,
  ): Promise<void> {
    const directory = await this.#namespaceDir(namespace, true);
    const handle = await directory.getFileHandle(OPFS_SNAPSHOT_FILE, { create: true });
    const writable = await handle.createWritable();
    try {
      const entries = [...files].map(([path, data]) => [path, bytesToBase64(data)]);
      await writable.write(JSON.stringify({ files: entries }));
      await writable.close();
    } catch (error) {
      try {
        await writable.abort();
      } catch {
        // 关闭失败时保留原始错误
      }
      throw error;
    }
  }

  async #namespaceDir(
    namespace: string,
    create: boolean,
  ): Promise<FileSystemDirectoryHandle> {
    return this.#root.getDirectoryHandle(namespace, { create });
  }
}

const IDB_NAME = "mrp-emulator-vfs";
const IDB_STORE = "vfs";

interface IdbVfsRecord {
  readonly id: string;
  readonly files: readonly (readonly [string, Uint8Array])[];
}

/** IndexedDB 后端：每命名空间一条记录（路径→原始字节，无 base64 膨胀）。 */
export class IndexedDbSandboxStorageBackend implements SandboxStorageBackend {
  readonly kind = "indexeddb" as const;
  readonly #db: IDBDatabase;

  constructor(db: IDBDatabase) {
    this.#db = db;
  }

  static async open(factory: IDBFactory = indexedDB): Promise<IndexedDbSandboxStorageBackend> {
    if (factory === undefined) throw new Error("当前环境没有 IndexedDB");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(IDB_NAME, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(IDB_STORE)) {
          database.createObjectStore(IDB_STORE, { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("打开 IndexedDB 失败"));
      request.onblocked = () => reject(new Error("IndexedDB 被其它连接阻塞"));
    });
    return new IndexedDbSandboxStorageBackend(db);
  }

  async load(namespace: string): Promise<Map<string, Uint8Array>> {
    const transaction = this.#db.transaction(IDB_STORE, "readonly");
    const record = await requestResult<IdbVfsRecord | undefined>(
      transaction.objectStore(IDB_STORE).get(namespace) as IDBRequest<IdbVfsRecord | undefined>,
    );
    const files = new Map<string, Uint8Array>();
    if (record !== undefined && Array.isArray(record.files)) {
      for (const [path, data] of record.files) {
        if (typeof path === "string" && data instanceof Uint8Array) {
          files.set(path, copyBytes(data));
        }
      }
    }
    return files;
  }

  async save(
    namespace: string,
    files: ReadonlyMap<string, Uint8Array>,
  ): Promise<void> {
    const transaction = this.#db.transaction(IDB_STORE, "readwrite");
    const record: IdbVfsRecord = {
      id: namespace,
      files: [...files].map(([path, data]) => [path, copyBytes(data)] as const),
    };
    transaction.objectStore(IDB_STORE).put(record);
    await transactionDone(transaction);
  }
}

/** 按包字节计算存档命名空间（SHA-256；无 subtle 时回退 FNV-1a 指纹）。 */
export async function packageNamespace(bytes: Uint8Array): Promise<string> {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("MRP 包字节必须是 Uint8Array");
  }
  const copy = copyBytes(bytes);
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (subtle !== undefined && typeof subtle.digest === "function") {
    try {
      const digest = await subtle.digest("SHA-256", copy.buffer as ArrayBuffer);
      const hex = [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      return `pkg-${hex}`;
    } catch {
      // 非安全上下文等环境下回退到同步指纹
    }
  }
  let fnvA = 0x811c9dc5;
  let fnvB = 0x1000193;
  for (const byte of copy) {
    fnvA = Math.imul(fnvA ^ byte, 0x01000193) >>> 0;
    fnvB = Math.imul(fnvB ^ (byte + copy.length), 0x85ebca6b) >>> 0;
  }
  const hex = (value: number): string => value.toString(16).padStart(8, "0");
  return `pkg-fnv-${hex(fnvA)}${hex(fnvB)}-${copy.length.toString(16)}`;
}

export interface OpenSandboxStorageOptions {
  /** 后端探测顺序，默认 `["opfs", "indexeddb", "memory"]`。 */
  readonly prefer?: readonly SandboxStorageBackendKind[];
  /** 仅使用内存后端（测试 / 无持久化期望时）。 */
  readonly memoryOnly?: boolean;
  /** 注入 OPFS StorageManager（测试用假句柄）。 */
  readonly opfsStorage?: Pick<StorageManager, "getDirectory">;
  /** 注入 IndexedDB 工厂（测试用）。 */
  readonly indexedDbFactory?: IDBFactory;
  readonly onError?: (error: unknown) => void;
}

/**
 * 为某个 MRP 包打开持久化沙盒存储（已预加载该包，此前保存的全部文件）。
 * 按优先级探测后端，任一失败自动降级，最终退到内存后端。
 */
export async function openSandboxStorage(
  packageBytes: Uint8Array,
  options: OpenSandboxStorageOptions = {},
): Promise<CachedSandboxStorage> {
  const namespace = await packageNamespace(packageBytes);
  const order = options.memoryOnly
    ? (["memory"] as const)
    : (options.prefer ?? ["opfs", "indexeddb", "memory"]);
  let lastError: unknown;
  for (const kind of order) {
    try {
      let backend: SandboxStorageBackend;
      if (kind === "opfs") {
        const storage =
          options.opfsStorage ??
          (typeof navigator !== "undefined" ? navigator.storage : undefined);
        if (storage === undefined || typeof storage.getDirectory !== "function") {
          continue;
        }
        backend = await OpfsSandboxStorageBackend.open(storage);
      } else if (kind === "indexeddb") {
        const factory =
          options.indexedDbFactory ??
          (typeof indexedDB !== "undefined" ? indexedDB : undefined);
        if (factory === undefined) continue;
        backend = await IndexedDbSandboxStorageBackend.open(factory);
      } else {
        backend = new MemorySandboxStorageBackend();
      }
      const initial = await backend.load(namespace);
      return new CachedSandboxStorage({
        backend: kind,
        namespace,
        initial,
        save: (files) => backend.save(namespace, files),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      });
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError !== undefined) options.onError?.(lastError);
  const memory = new MemorySandboxStorageBackend();
  return new CachedSandboxStorage({
    backend: "memory",
    namespace,
    save: (files) => memory.save(namespace, files),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
}

/** 会话 VFS 句柄：Guest 文件写入经此 VFS 写穿到宿主沙盒存储。 */
export interface SessionVfsHandle {
  readonly storage: CachedSandboxStorage;
  readonly vfs: VirtualFileSystem;
  flush(): Promise<void>;
}

/** 为 MRP 包创建带持久化的会话 VFS（`MrpSessionOptions.vfs` 直接可用）。 */
export async function createPersistentSessionVfs(
  packageBytes: Uint8Array,
  options: OpenSandboxStorageOptions = {},
): Promise<SessionVfsHandle> {
  const storage = await openSandboxStorage(packageBytes, options);
  return {
    storage,
    vfs: new VirtualFileSystem({ storage }),
    flush: () => storage.flush(),
  };
}
