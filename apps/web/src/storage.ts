/**
 * MRP 模拟器 —— 本地样本库（内存 / IndexedDB / OPFS）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 浏览器宿主把用户导入的 `.mrp` 样本保存在本地：
 *   - 优先 OPFS（Origin Private File System，`navigator.storage.getDirectory()`）；
 *   - 其次 IndexedDB；
 *   - 都不可用时退回内存 Map（刷新即丢）。
 *
 * 三种后端实现同一个 `SampleStore` 接口；`openSampleLibrary()` 按优先级探测并
 * 在失败时自动降级。所有 `.mrp` 字节保持原始形式（不做解析 / 执行）。
 */

export type SampleStoreBackend = "opfs" | "indexeddb" | "memory";

export interface SampleSummary {
  readonly id: string;
  readonly name: string;
  /** 原文件字节数。 */
  readonly size: number;
  /** 保存时刻（毫秒时间戳）。 */
  readonly addedAt: number;
}

export interface SampleStore {
  readonly backend: SampleStoreBackend;
  list(): Promise<SampleSummary[]>;
  save(name: string, bytes: Uint8Array): Promise<SampleSummary>;
  load(id: string): Promise<Uint8Array | undefined>;
  remove(id: string): Promise<boolean>;
}

export const MAX_SAMPLE_NAME_LENGTH = 120;
/** 单个样本最大字节数（防止异常大的本地文件占满存储）。 */
export const MAX_SAMPLE_BYTES = 64 * 1024 * 1024;
const OPFS_DIR = "mrp-samples";
const OPFS_MANIFEST = "_manifest.json";
const IDB_NAME = "mrp-emulator-samples";
const IDB_STORE = "samples";
const SAMPLE_ID_PATTERN = /^s-[a-zA-Z0-9_-]+$/;

function normalizeSampleName(name: string): string {
  if (typeof name !== "string") {
    throw new TypeError("样本名必须是字符串");
  }
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new RangeError("样本名不能为空");
  }
  if (trimmed.length > MAX_SAMPLE_NAME_LENGTH) {
    throw new RangeError(`样本名不能超过 ${MAX_SAMPLE_NAME_LENGTH} 字符`);
  }
  return trimmed;
}

function validateSampleBytes(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("样本内容必须是 Uint8Array");
  }
  if (bytes.length === 0) {
    throw new RangeError("样本内容不能为空");
  }
  if (bytes.length > MAX_SAMPLE_BYTES) {
    throw new RangeError(
      `样本内容超过上限 ${MAX_SAMPLE_BYTES} 字节：${bytes.length}`,
    );
  }
  return new Uint8Array(bytes);
}

function validateSampleId(id: string): void {
  if (typeof id !== "string" || !SAMPLE_ID_PATTERN.test(id)) {
    throw new RangeError(`样本 ID 非法：${String(id)}`);
  }
}

function createSampleId(): string {
  const cryptoApi = (globalThis as {
    crypto?: { randomUUID?: () => string };
  }).crypto;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === "function") {
    return `s-${cryptoApi.randomUUID()}`;
  }
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function sortSummaries(samples: readonly SampleSummary[]): SampleSummary[] {
  return [...samples].sort(
    (a, b) => b.addedAt - a.addedAt || a.name.localeCompare(b.name),
  );
}

function isSummary(value: unknown): value is SampleSummary {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.name === "string" &&
    typeof record.size === "number" &&
    Number.isFinite(record.size) &&
    record.size >= 0 &&
    typeof record.addedAt === "number" &&
    Number.isFinite(record.addedAt)
  );
}

/** 内存样本库（刷新即丢；作为无持久化环境的后备）。 */
export class MemorySampleStore implements SampleStore {
  readonly backend = "memory" as const;
  readonly #records = new Map<string, { summary: SampleSummary; bytes: Uint8Array }>();

  async list(): Promise<SampleSummary[]> {
    return sortSummaries([...this.#records.values()].map((item) => ({ ...item.summary })));
  }

  async save(name: string, bytes: Uint8Array): Promise<SampleSummary> {
    const normalizedName = normalizeSampleName(name);
    const copy = validateSampleBytes(bytes);
    const summary: SampleSummary = {
      id: createSampleId(),
      name: normalizedName,
      size: copy.length,
      addedAt: Date.now(),
    };
    this.#records.set(summary.id, { summary, bytes: copy });
    return { ...summary };
  }

  async load(id: string): Promise<Uint8Array | undefined> {
    validateSampleId(id);
    const record = this.#records.get(id);
    return record === undefined ? undefined : new Uint8Array(record.bytes);
  }

  async remove(id: string): Promise<boolean> {
    validateSampleId(id);
    return this.#records.delete(id);
  }
}

interface IndexedDbRecord {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly addedAt: number;
  readonly bytes: Uint8Array;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB 请求失败"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB 事务失败"));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB 事务被中止"));
  });
}

/** IndexedDB 样本库。 */
export class IndexedDbSampleStore implements SampleStore {
  readonly backend = "indexeddb" as const;
  readonly #db: IDBDatabase;

  static async open(
    factory: IDBFactory = indexedDB,
    name = IDB_NAME,
  ): Promise<IndexedDbSampleStore> {
    if (factory === undefined) {
      throw new Error("当前环境没有 IndexedDB");
    }
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(name, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(IDB_STORE)) {
          database.createObjectStore(IDB_STORE, { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("打开 IndexedDB 失败"));
      request.onblocked = () => reject(new Error("IndexedDB 被其它连接阻塞"));
    });
    return new IndexedDbSampleStore(db);
  }

  private constructor(db: IDBDatabase) {
    this.#db = db;
  }

  async list(): Promise<SampleSummary[]> {
    const transaction = this.#db.transaction(IDB_STORE, "readonly");
    const records = await requestResult<IndexedDbRecord[]>(
      transaction.objectStore(IDB_STORE).getAll() as IDBRequest<IndexedDbRecord[]>,
    );
    return sortSummaries(
      records
        .filter((record) => isSummary(record))
        .map((record) => ({
          id: record.id,
          name: record.name,
          size: record.size,
          addedAt: record.addedAt,
        })),
    );
  }

  async save(name: string, bytes: Uint8Array): Promise<SampleSummary> {
    const normalizedName = normalizeSampleName(name);
    const copy = validateSampleBytes(bytes);
    const summary: SampleSummary = {
      id: createSampleId(),
      name: normalizedName,
      size: copy.length,
      addedAt: Date.now(),
    };
    const transaction = this.#db.transaction(IDB_STORE, "readwrite");
    const record: IndexedDbRecord = { ...summary, bytes: copy };
    transaction.objectStore(IDB_STORE).put(record);
    await transactionDone(transaction);
    return { ...summary };
  }

  async load(id: string): Promise<Uint8Array | undefined> {
    validateSampleId(id);
    const transaction = this.#db.transaction(IDB_STORE, "readonly");
    const record = await requestResult<IndexedDbRecord | undefined>(
      transaction.objectStore(IDB_STORE).get(id) as IDBRequest<
        IndexedDbRecord | undefined
      >,
    );
    return record === undefined ? undefined : new Uint8Array(record.bytes);
  }

  async remove(id: string): Promise<boolean> {
    validateSampleId(id);
    const exists = await this.load(id);
    if (exists === undefined) return false;
    const transaction = this.#db.transaction(IDB_STORE, "readwrite");
    transaction.objectStore(IDB_STORE).delete(id);
    await transactionDone(transaction);
    return true;
  }
}

interface OpfsManifest {
  readonly samples: readonly SampleSummary[];
}

/** OPFS（Origin Private File System）样本库。 */
export class OpfsSampleStore implements SampleStore {
  readonly backend = "opfs" as const;
  readonly #directory: FileSystemDirectoryHandle;

  static async open(
    storage?: Pick<StorageManager, "getDirectory">,
  ): Promise<OpfsSampleStore> {
    const target = storage ?? navigator.storage;
    if (target === undefined || typeof target.getDirectory !== "function") {
      throw new Error("当前环境没有 OPFS");
    }
    const root = await target.getDirectory();
    const directory = await root.getDirectoryHandle(OPFS_DIR, { create: true });
    return new OpfsSampleStore(directory);
  }

  private constructor(directory: FileSystemDirectoryHandle) {
    this.#directory = directory;
  }

  async list(): Promise<SampleSummary[]> {
    return sortSummaries(await this.#readManifest());
  }

  async save(name: string, bytes: Uint8Array): Promise<SampleSummary> {
    const normalizedName = normalizeSampleName(name);
    const copy = validateSampleBytes(bytes);
    const summary: SampleSummary = {
      id: createSampleId(),
      name: normalizedName,
      size: copy.length,
      addedAt: Date.now(),
    };
    const fileHandle = await this.#directory.getFileHandle(`${summary.id}.mrp`, {
      create: true,
    });
    const writable = await fileHandle.createWritable();
    await writable.write(copy as Uint8Array<ArrayBuffer>);
    await writable.close();
    const manifest = await this.#readManifest();
    manifest.push(summary);
    await this.#writeManifest(manifest);
    return { ...summary };
  }

  async load(id: string): Promise<Uint8Array | undefined> {
    validateSampleId(id);
    try {
      const handle = await this.#directory.getFileHandle(`${id}.mrp`);
      const file = await handle.getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch {
      return undefined;
    }
  }

  async remove(id: string): Promise<boolean> {
    validateSampleId(id);
    const manifest = await this.#readManifest();
    const index = manifest.findIndex((sample) => sample.id === id);
    if (index === -1) return false;
    manifest.splice(index, 1);
    try {
      await this.#directory.removeEntry(`${id}.mrp`);
    } catch {
      // 文件可能已丢失，仍移除索引
    }
    await this.#writeManifest(manifest);
    return true;
  }

  async #readManifest(): Promise<SampleSummary[]> {
    try {
      const handle = await this.#directory.getFileHandle(OPFS_MANIFEST);
      const file = await handle.getFile();
      const parsed = JSON.parse(await file.text()) as Partial<OpfsManifest>;
      if (!Array.isArray(parsed.samples)) return [];
      return parsed.samples.filter((sample) => isSummary(sample)).map((sample) => ({
        id: sample.id,
        name: sample.name,
        size: sample.size,
        addedAt: sample.addedAt,
      }));
    } catch {
      return [];
    }
  }

  async #writeManifest(samples: readonly SampleSummary[]): Promise<void> {
    const handle = await this.#directory.getFileHandle(OPFS_MANIFEST, {
      create: true,
    });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify({ samples }));
    await writable.close();
  }
}

export interface SampleLibraryOptions {
  /** 后端探测顺序，默认 `["opfs", "indexeddb", "memory"]`。 */
  readonly prefer?: readonly SampleStoreBackend[];
  /** 仅使用内存后端（测试 / 隐私模式手动选择）。 */
  readonly memoryOnly?: boolean;
  /** 注入自定义后端工厂（测试与扩展用）。 */
  readonly factories?: Partial<
    Record<SampleStoreBackend, () => Promise<SampleStore>>
  >;
}

/**
 * 按优先级打开样本库；某个后端打开失败自动尝试下一个，最终退到内存后端。
 */
export async function openSampleLibrary(
  options: SampleLibraryOptions = {},
): Promise<SampleStore> {
  const order = options.memoryOnly
    ? (["memory"] as const)
    : (options.prefer ?? ["opfs", "indexeddb", "memory"]);
  for (const backend of order) {
    try {
      const injected = options.factories?.[backend];
      if (injected !== undefined) return await injected();
      if (backend === "opfs") {
        if (
          typeof navigator !== "undefined" &&
          navigator.storage !== undefined &&
          typeof navigator.storage.getDirectory === "function"
        ) {
          return await OpfsSampleStore.open(navigator.storage);
        }
        continue;
      }
      if (backend === "indexeddb") {
        if (typeof indexedDB !== "undefined") {
          return await IndexedDbSampleStore.open(indexedDB);
        }
        continue;
      }
      return new MemorySampleStore();
    } catch {
      // 当前后端不可用，尝试下一个
    }
  }
  return new MemorySampleStore();
}

/** 从 File（`<input type="file">` / 拖放）读取 `.mrp` 字节并保存到样本库。 */
export async function importSampleFile(
  store: SampleStore,
  file: { readonly name: string; arrayBuffer(): Promise<ArrayBuffer> },
): Promise<SampleSummary> {
  const buffer = await file.arrayBuffer();
  return store.save(file.name, new Uint8Array(buffer));
}
