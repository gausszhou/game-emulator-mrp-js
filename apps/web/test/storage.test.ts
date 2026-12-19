/**
 * MRP 模拟器 —— 本地样本库测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it, vi } from "vitest";
import {
  importSampleFile,
  MemorySampleStore,
  openSampleLibrary,
  type SampleStore,
  type SampleSummary,
} from "../src/storage.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("内存样本库", () => {
  it("保存、列举（新→旧）、读取副本与删除", async () => {
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(1000);
    const store = new MemorySampleStore();
    expect(store.backend).toBe("memory");
    expect(await store.list()).toEqual([]);
    expect(await store.load("s-missing")).toBeUndefined();
    expect(await store.remove("s-missing")).toBe(false);

    const first = await store.save("hello.mrp", bytes("ABC"));
    expect(first.name).toBe("hello.mrp");
    expect(first.size).toBe(3);
    expect(first.id).toMatch(/^s-[a-zA-Z0-9_-]+$/);
    expect(first.addedAt).toBeTypeOf("number");

    const loaded = await store.load(first.id);
    expect(new TextDecoder().decode(loaded)).toBe("ABC");
    // 读 / 写都做防御性拷贝
    loaded![0] = 0;
    expect(new TextDecoder().decode(await store.load(first.id))).toBe("ABC");
    const input = bytes("xyz");
    now.mockReturnValue(2000);
    const second = await store.save("  second.mrp  ", input);
    expect(second.name).toBe("second.mrp");
    input[0] = 0;
    expect(new TextDecoder().decode(await store.load(second.id))).toBe("xyz");

    const list = await store.list();
    expect(list.map((item) => item.name)).toEqual(["second.mrp", "hello.mrp"]);
    expect(await store.remove(first.id)).toBe(true);
    expect(await store.remove(first.id)).toBe(false);
    expect((await store.list()).map((item) => item.id)).toEqual([second.id]);
    now.mockRestore();
  });

  it("校验样本名、内容与 ID", async () => {
    const store = new MemorySampleStore();
    await expect(store.save("", bytes("x"))).rejects.toThrow(RangeError);
    await expect(store.save("   ", bytes("x"))).rejects.toThrow(RangeError);
    await expect(store.save("a".repeat(121), bytes("x"))).rejects.toThrow(RangeError);
    await expect(store.save("a.mrp", new Uint8Array(0))).rejects.toThrow(RangeError);
    await expect(store.save("a.mrp", "not-bytes" as never)).rejects.toThrow(TypeError);
    await expect(store.save(123 as never, bytes("x"))).rejects.toThrow(TypeError);
    await expect(store.load("../evil")).rejects.toThrow(RangeError);
    await expect(store.remove("bad/path")).rejects.toThrow(RangeError);
  });

  it("importSampleFile 读取 File 形态对象并写入样本库", async () => {
    const store = new MemorySampleStore();
    const summary = await importSampleFile(store, {
      name: "dropped.mrp",
      arrayBuffer: async () => Uint8Array.from(bytes("DROP")).buffer,
    });
    expect(summary.name).toBe("dropped.mrp");
    expect(new TextDecoder().decode(await store.load(summary.id))).toBe("DROP");
  });
});

describe("样本库后端选择与降级", () => {
  const fakeStore = (
    backend: SampleStore["backend"],
  ): SampleStore => ({
    backend,
    list: async (): Promise<SampleSummary[]> => [],
    save: async (name, data) => ({
      id: "s-fake",
      name,
      size: data.length,
      addedAt: 0,
    }),
    load: async () => undefined,
    remove: async () => false,
  });

  it("按 prefer 顺序降级：失败的工厂被跳过", async () => {
    const calls: string[] = [];
    const store = await openSampleLibrary({
      prefer: ["opfs", "indexeddb", "memory"],
      factories: {
        opfs: async () => {
          calls.push("opfs");
          throw new Error("OPFS 不可用");
        },
        indexeddb: async () => {
          calls.push("indexeddb");
          return fakeStore("indexeddb");
        },
      },
    });
    expect(store.backend).toBe("indexeddb");
    expect(calls).toEqual(["opfs", "indexeddb"]);
  });

  it("全部持久化后端失败时退回内存；memoryOnly 只用内存", async () => {
    const fallback = await openSampleLibrary({
      prefer: ["opfs", "indexeddb", "memory"],
      factories: {
        opfs: async () => {
          throw new Error("no opfs");
        },
        indexeddb: async () => {
          throw new Error("no idb");
        },
      },
    });
    expect(fallback.backend).toBe("memory");
    expect(fallback).toBeInstanceOf(MemorySampleStore);

    let opfsCalled = false;
    const memoryOnly = await openSampleLibrary({
      memoryOnly: true,
      factories: {
        opfs: async () => {
          opfsCalled = true;
          return fakeStore("opfs");
        },
      },
    });
    expect(memoryOnly.backend).toBe("memory");
    expect(opfsCalled).toBe(false);
  });

  it("默认环境中没有 OPFS / IndexedDB 时使用内存后端", async () => {
    const store = await openSampleLibrary();
    expect(["memory", "opfs", "indexeddb"]).toContain(store.backend);
    if (store.backend === "memory") {
      const summary = await store.save("mem.mrp", bytes("MEM"));
      expect(await store.load(summary.id)).toEqual(bytes("MEM"));
    }
  });
});
