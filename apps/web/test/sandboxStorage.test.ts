/**
 * MRP 模拟器 —— Web 宿主沙盒存储适配器测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { VirtualFileSystem } from "@gausszhou/mrp";
import {
  CachedSandboxStorage,
  MemorySandboxStorageBackend,
  OpfsSandboxStorageBackend,
  openSandboxStorage,
  packageNamespace,
  type SandboxStorageBackend,
} from "../src/sandboxStorage.ts";
import { LocalEmulatorClient } from "../src/emulator/localClient.ts";
import { SessionWorkerHost } from "../src/emulator/sessionHost.ts";
import type { EmulatorResponse } from "../src/emulator/protocol.ts";

const demoBytes = new Uint8Array(
  readFileSync(
    join(import.meta.dirname, "..", "public", "samples", "hello.mrp"),
  ),
);
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** 可控时序的假后端：save 可延迟 / 失败，验证合并与重试语义。 */
class FakeBackend implements SandboxStorageBackend {
  readonly kind = "memory" as const;
  readonly byNamespace = new Map<string, Map<string, Uint8Array>>();
  saveCalls = 0;
  failNextSave = false;
  alwaysFail = false;
  gate: Promise<void> | undefined;

  async load(namespace: string): Promise<Map<string, Uint8Array>> {
    const files = this.byNamespace.get(namespace);
    return files === undefined
      ? new Map()
      : new Map([...files].map(([p, d]) => [p, new Uint8Array(d)]));
  }

  async save(
    namespace: string,
    files: ReadonlyMap<string, Uint8Array>,
  ): Promise<void> {
    this.saveCalls += 1;
    if (this.gate !== undefined) await this.gate;
    if (this.alwaysFail) throw new Error("落盘失败（测试）");
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new Error("落盘失败（测试）");
    }
    this.byNamespace.set(
      namespace,
      new Map([...files].map(([p, d]) => [p, new Uint8Array(d)])),
    );
  }
}

describe("CachedSandboxStorage（同步接口、异步落盘）", () => {
  it("写入合并落盘、防御性拷贝、删除同步、pendingCount 清零", async () => {
    const backend = new FakeBackend();
    const ns = await packageNamespace(bytes("pkg-a"));
    const storage = await openSandboxStorage(bytes("pkg-a"), {
      prefer: ["memory"],
    });
    // 用同一后端验证完整预加载—写入—重开链路
    const first = new CachedSandboxStorage({
      backend: "memory",
      namespace: ns,
      save: (files) => backend.save(ns, files),
    });
    expect(first.backend).toBe("memory");
    expect(first.namespace).toMatch(/^pkg-/);

    const input = bytes("SAVE");
    first.write("/save.sav", input);
    input[0] = 0;
    expect(first.read("/save.sav")).toEqual(bytes("SAVE"));
    expect(first.pendingCount).toBe(1);

    // 多次写入只合并为一次整快照落盘
    first.write("/a.bin", bytes("A"));
    await first.flush();
    expect(backend.saveCalls).toBe(1);
    expect(first.pendingCount).toBe(0);
    expect(backend.byNamespace.get(ns)?.get("/save.sav")).toEqual(bytes("SAVE"));

    // 读回副本不影响缓存
    const read = first.read("/save.sav")!;
    read[0] = 0;
    expect(first.read("/save.sav")).toEqual(bytes("SAVE"));

    // 校验入参
    expect(() => first.write("", bytes("x"))).toThrow(TypeError);
    expect(() => first.write("/x", "y" as never)).toThrow(TypeError);

    // 删除：缓存即时消失，落盘后快照不再包含
    first.remove("/save.sav");
    expect(first.read("/save.sav")).toBeUndefined();
    expect(first.list()).toEqual(["/a.bin"]);
    await first.flush();
    expect(backend.byNamespace.get(ns)?.has("/save.sav")).toBe(false);
    expect(backend.saveCalls).toBe(2);

    // 删除不存在路径是 no-op，不产生多余落盘
    first.remove("/missing");
    await first.flush();
    expect(backend.saveCalls).toBe(2);

    // 重开同一命名空间恢复存档（等价于刷新后重进游戏）
    const reopened = new CachedSandboxStorage({
      backend: "memory",
      namespace: ns,
      initial: await backend.load(ns),
      save: (files) => backend.save(ns, files),
    });
    expect(reopened.read("/a.bin")).toEqual(bytes("A"));
    expect(reopened.namespace).toBe(ns);
    expect(storage.read("/a.bin")).toBeUndefined();
  });

  it("落盘失败保留脏标记并在下次 flush 重试；成功后不重复整快照", async () => {
    const backend = new FakeBackend();
    const onError = vi.fn();
    const storage = new CachedSandboxStorage({
      backend: "memory",
      namespace: "pkg-test",
      save: (files) => backend.save("pkg-test", files),
      onError,
    });
    backend.alwaysFail = true;
    storage.write("/cfg", bytes("1"));
    await expect(storage.flush()).rejects.toThrow(/落盘失败/);
    expect(onError).toHaveBeenCalled();
    expect(storage.pendingCount).toBe(1);
    expect(storage.read("/cfg")).toEqual(bytes("1"));

    backend.alwaysFail = false;
    await storage.flush();
    expect(storage.pendingCount).toBe(0);
    expect(backend.byNamespace.get("pkg-test")?.get("/cfg")).toEqual(bytes("1"));
    const calls = backend.saveCalls;
    await storage.flush();
    expect(backend.saveCalls).toBe(calls);
  });

  it("并发写入与落盘竞态：flush 等待期间的新写仍被后续持久化", async () => {
    const backend = new FakeBackend();
    let release!: () => void;
    backend.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const storage = new CachedSandboxStorage({
      backend: "memory",
      namespace: "pkg-race",
      save: (files) => backend.save("pkg-race", files),
    });
    storage.write("/a", bytes("1"));
    const flushing = storage.flush();
    // 落盘进行中再写：不应被已拍快照版本清理掉
    queueMicrotask(() => {
      storage.write("/b", bytes("2"));
    });
    await Promise.resolve();
    release();
    backend.gate = undefined;
    await flushing;
    await storage.flush();
    expect(backend.byNamespace.get("pkg-race")?.get("/a")).toEqual(bytes("1"));
    expect(backend.byNamespace.get("pkg-race")?.get("/b")).toEqual(bytes("2"));
    expect(storage.pendingCount).toBe(0);
  });
});

describe("命名空间与后端探测", () => {
  it("SHA-256 命名空间稳定、按内容隔离", async () => {
    const a1 = await packageNamespace(new Uint8Array([1, 2, 3]));
    const a2 = await packageNamespace(new Uint8Array([1, 2, 3]));
    const b = await packageNamespace(new Uint8Array([1, 2, 4]));
    expect(a1).toMatch(/^pkg-[0-9a-f]{64}$/);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    await expect(packageNamespace("x" as never)).rejects.toThrow(TypeError);
  });

  it("memoryOnly 只用内存后端；不同包互不串档", async () => {
    const a = await openSandboxStorage(bytes("pkg-a"), { memoryOnly: true });
    const b = await openSandboxStorage(bytes("pkg-b"), { memoryOnly: true });
    expect(a.backend).toBe("memory");
    expect(a.namespace).not.toBe(b.namespace);
    a.write("/same-name", bytes("A"));
    await a.flush();
    expect(b.read("/same-name")).toBeUndefined();
  });

  it("默认顺序在 Node 中降级 OPFS→IDB→内存并可用内存后端", async () => {
    const storage = await openSandboxStorage(bytes("pkg-node"));
    expect(storage.backend).toBe("memory");
    storage.write("/x", bytes("x"));
    await storage.flush();
    expect(storage.read("/x")).toEqual(bytes("x"));
  });

  it("VirtualFileSystem 写穿沙盒存储：重建 VFS 后可读", async () => {
    const storage = await openSandboxStorage(bytes("pkg-vfs"), {
      memoryOnly: true,
    });
    const vfs = new VirtualFileSystem({ storage });
    vfs.writeFile("/gzwdzjs/植物大战僵尸.sav", bytes("300B"));
    await storage.flush();
    const rebuilt = new VirtualFileSystem({ storage });
    expect(rebuilt.readFile("/gzwdzjs/植物大战僵尸.sav")).toEqual(bytes("300B"));
    expect(rebuilt.exists("/gzwdzjs/植物大战僵尸.sav")).toBe(true);
  });
});

describe("OPFS 后端（假句柄）", () => {
  it("整快照写盘与重读往返", async () => {
    const files = new Map<string, { text: string }>();
    const writableFor = (key: string): {
      write(data: string): Promise<void>;
      close(): Promise<void>;
      abort(): Promise<void>;
    } => ({
      async write(data: string) {
        files.get(key)!.text = data;
      },
      async close() {},
      async abort() {},
    });
    const fileHandle = (key: string) => ({
      async getFile() {
        const entry = files.get(key);
        if (entry === undefined) throw new Error("NotFoundError");
        return {
          text: async () => entry.text,
        };
      },
      createWritable: async () => writableFor(key),
    });
    const dirHandle = (prefix: string) => ({
      getDirectoryHandle: async (name: string, opts?: { create?: boolean }) => {
        void opts;
        return dirHandle(`${prefix}/${name}`);
      },
      getFileHandle: async (name: string, opts?: { create?: boolean }) => {
        void opts;
        const key = `${prefix}/${name}`;
        if (!files.has(key)) files.set(key, { text: "" });
        return fileHandle(key);
      },
    });
    const backend = await OpfsSandboxStorageBackend.open({
      getDirectory: async () => dirHandle("") as never,
    });
    expect(backend.kind).toBe("opfs");
    await backend.save("pkg-opfs", new Map([["/a.sav", bytes("opfs-data")]]));
    const loaded = await backend.load("pkg-opfs");
    expect(loaded.get("/a.sav")).toEqual(bytes("opfs-data"));
    // 未知命名空间返回空 Map 而非抛错
    expect(await backend.load("pkg-missing")).toEqual(new Map());
  });
});

describe("LocalEmulatorClient 存档持久化", () => {
  it("Guest 经会话 VFS 写入的存档在重开同一包后可见（共享假后端）", async () => {
    const backend = new MemorySandboxStorageBackend();
    const makeVfs = async (packageBytes: Uint8Array) => {
      const namespace = await packageNamespace(packageBytes);
      const storage = new CachedSandboxStorage({
        backend: "memory",
        namespace,
        initial: await backend.load(namespace),
        save: (files) => backend.save(namespace, files),
      });
      return { storage, vfs: new VirtualFileSystem({ storage }), flush: () => storage.flush() };
    };

    const client = new LocalEmulatorClient(
      { onError: () => undefined },
      { createSessionVfs: makeVfs },
    );
    await client.load(demoBytes, { frameInstructionBudget: 200_000 });
    expect(client.sessionVfs?.storage.backend).toBe("memory");
    client.session!.vfs.writeFile("/save/demo.sav", bytes("DEMO-SAVE"));
    await client.load(demoBytes, { frameInstructionBudget: 200_000 });
    expect(client.session!.vfs.readFile("/save/demo.sav")).toEqual(
      bytes("DEMO-SAVE"),
    );
    client.dispose();
    await Promise.resolve();
  });

  it("落盘失败走 onError 通道而非静默吞掉", async () => {
    const errors: string[] = [];
    const backend = new FakeBackend();
    backend.alwaysFail = true;
    const ns = await packageNamespace(demoBytes);
    const client = new LocalEmulatorClient(
      { onError: (message) => errors.push(message) },
      {
        createSessionVfs: async () => {
          const storage = new CachedSandboxStorage({
            backend: "memory",
            namespace: ns,
            save: (files) => backend.save(ns, files),
          });
          return {
            storage,
            vfs: new VirtualFileSystem({ storage }),
            flush: () => storage.flush(),
          };
        },
      },
    );
    await client.load(demoBytes, { frameInstructionBudget: 200_000 });
    client.session!.vfs.writeFile("/pending.sav", bytes("x"));
    client.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors.some((m) => m.includes("存档落盘失败"))).toBe(true);
  });
});

describe("SessionWorkerHost 存档持久化", () => {
  it("Worker 路径注入持久化 VFS 并在 dispose 后落盘", async () => {
    const backend = new MemorySandboxStorageBackend();
    const messages: EmulatorResponse[] = [];
    let receivedVfs: VirtualFileSystem | undefined;
    const host = new SessionWorkerHost({
      post: (message) => messages.push(message),
      createSessionVfs: async (packageBytes) => {
        const namespace = await packageNamespace(packageBytes);
        const storage = new CachedSandboxStorage({
          backend: "memory",
          namespace,
          initial: await backend.load(namespace),
          save: (files) => backend.save(namespace, files),
        });
        return {
          storage,
          vfs: new VirtualFileSystem({ storage }),
          flush: () => storage.flush(),
        };
      },
      createSession: async (options) => {
        receivedVfs = options.vfs;
        const { MrpSession } = await import("@gausszhou/mrp");
        return MrpSession.create(options);
      },
    });

    await host.handleMessage({
      type: "load",
      requestId: 21,
      bytes: new Uint8Array(demoBytes).buffer,
      options: { frameInstructionBudget: 200_000 },
    });
    expect(messages.at(-1)).toMatchObject({ type: "loaded", requestId: 21 });
    expect(receivedVfs).toBeDefined();
    receivedVfs!.writeFile("/worker.sav", bytes("WORKER"));
    await host.handleMessage({ type: "dispose" });

    const namespace = await packageNamespace(demoBytes);
    const persisted = await backend.load(namespace);
    expect(persisted.get("/worker.sav")).toEqual(bytes("WORKER"));
    host.dispose();
  });
});
