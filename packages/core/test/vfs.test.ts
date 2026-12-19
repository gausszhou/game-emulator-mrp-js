/**
 * MRP 模拟器 —— 虚拟文件系统（VFS）测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import type { SandboxStorage } from "@gausszhou/mrp-pal";
import {
  normalizeVfsPath,
  VFS_MAX_PATH_LENGTH,
  VirtualFileSystem,
  VfsError,
} from "../src/index.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

class MemorySandboxStorage implements SandboxStorage {
  readonly files = new Map<string, Uint8Array>();
  writes = 0;
  removes = 0;

  constructor(seed: Record<string, string> = {}) {
    for (const [path, text] of Object.entries(seed)) {
      this.files.set(path, bytes(text));
    }
  }

  list(): readonly string[] {
    return [...this.files.keys()];
  }

  read(path: string): Uint8Array | undefined {
    const data = this.files.get(path);
    return data === undefined ? undefined : new Uint8Array(data);
  }

  write(path: string, data: Uint8Array): void {
    this.writes += 1;
    this.files.set(path, new Uint8Array(data));
  }

  remove(path: string): void {
    this.removes += 1;
    this.files.delete(path);
  }
}

describe("VFS 路径规范化", () => {
  it("统一斜杠、折叠空段与 .，解析 ..", () => {
    expect(normalizeVfsPath("/a//b/./c/")).toBe("/a/b/c");
    expect(normalizeVfsPath("\\dir\\file")).toBe("/dir/file");
    expect(normalizeVfsPath("a/../b")).toBe("/b");
    expect(normalizeVfsPath("a/b/../..")).toBe("/");
    expect(normalizeVfsPath("/")).toBe("/");
    expect(normalizeVfsPath("./")).toBe("/");
    expect(normalizeVfsPath("dir/")).toBe("/dir");
    expect(normalizeVfsPath("中文/文件.txt")).toBe("/中文/文件.txt");
  });

  it("拒绝越出根目录、空路径、NUL 与超长路径", () => {
    const capture = (input: string): VfsError => {
      try {
        normalizeVfsPath(input);
        throw new Error("预期抛出 VfsError");
      } catch (error) {
        expect(error).toBeInstanceOf(VfsError);
        return error as VfsError;
      }
    };
    expect(capture("/../x").code).toBe("PATH_ESCAPE");
    expect(capture("a/../../b").code).toBe("PATH_ESCAPE");
    expect(capture("..").code).toBe("PATH_ESCAPE");
    expect(capture("").code).toBe("INVALID_PATH");
    expect(capture("a\0b").code).toBe("INVALID_PATH");
    expect(capture(`/${"a".repeat(VFS_MAX_PATH_LENGTH)}`).code).toBe("PATH_TOO_LONG");
    expect(() => normalizeVfsPath(123 as never)).toThrow(TypeError);
  });
});

describe("VFS 内存字典", () => {
  it("读写、大小、存在性与删除", () => {
    const vfs = new VirtualFileSystem();
    expect(vfs.fileCount).toBe(0);
    expect(vfs.exists("/a.txt")).toBe(false);
    expect(vfs.readFile("/a.txt")).toBeUndefined();
    expect(vfs.size("/a.txt")).toBeUndefined();
    expect(vfs.deleteFile("/a.txt")).toBe(false);

    vfs.writeFile("a.txt", bytes("hello"));
    expect(vfs.exists("/a.txt")).toBe(true);
    expect(vfs.size("/a.txt")).toBe(5);
    expect(Array.from(vfs.readFile("/a.txt")!)).toEqual(Array.from(bytes("hello")));
    expect(Array.from(vfs.requireFile("\\a.txt"))).toEqual(Array.from(bytes("hello")));

    // 读 / 写都做防御性拷贝
    const copy = vfs.readFile("/a.txt")!;
    copy[0] = 0;
    expect(vfs.readFile("/a.txt")![0]).toBe("h".charCodeAt(0));
    const input = bytes("world!");
    vfs.writeFile("/b.bin", input);
    input[0] = 0;
    expect(vfs.readFile("/b.bin")![0]).toBe("w".charCodeAt(0));

    vfs.writeFile("/dir/c.txt", bytes("c"));
    vfs.writeFile("/dir/sub/d.txt", bytes("d"));
    expect(vfs.listFiles("/dir")).toEqual(["/dir/c.txt", "/dir/sub/d.txt"]);
    expect(vfs.listFiles("/")).toEqual(["/a.txt", "/b.bin", "/dir/c.txt", "/dir/sub/d.txt"]);
    expect(vfs.listFiles("/dir/sub")).toEqual(["/dir/sub/d.txt"]);
    expect(vfs.listFiles("/missing")).toEqual([]);

    expect(vfs.deleteFile("/dir/c.txt")).toBe(true);
    expect(vfs.deleteFile("/dir/c.txt")).toBe(false);
    expect(vfs.fileCount).toBe(3);
  });

  it("拒绝把根目录当作文件、拒绝非法参数与缺失文件", () => {
    const vfs = new VirtualFileSystem();
    expect(() => vfs.writeFile("/", bytes("x"))).toThrow(VfsError);
    expect(() => vfs.readFile("/")).toThrow(
      expect.objectContaining({ code: "IS_ROOT_DIRECTORY" }),
    );
    expect(() => vfs.requireFile("/missing")).toThrow(
      expect.objectContaining({ code: "NOT_FOUND" }),
    );
    expect(() => vfs.writeFile("/x", "not-bytes" as never)).toThrow(TypeError);
    expect(() => vfs.writeFile("/../x", bytes("x"))).toThrow(
      expect.objectContaining({ code: "PATH_ESCAPE" }),
    );
  });

  it("支持初始文件种子与嵌套路径", () => {
    const vfs = new VirtualFileSystem({
      files: { "data/a.txt": bytes("A"), "/data/b.txt": bytes("B") },
    });
    expect(vfs.listFiles("/data")).toEqual(["/data/a.txt", "/data/b.txt"]);
    expect(Array.from(vfs.requireFile("/data/a.txt"))).toEqual([65]);
    expect(() => new VirtualFileSystem({ files: { "/": bytes("root") } })).toThrow(
      VfsError,
    );
  });
});

describe("VFS 宿主沙盒存储适配器", () => {
  it("构造时预加载存储内容，写入 / 删除写穿并支持 flush", () => {
    const storage = new MemorySandboxStorage({
      "/persisted/one.txt": "1",
      "/persisted/two.txt": "2",
    });
    const vfs = new VirtualFileSystem({ storage });
    expect(vfs.fileCount).toBe(2);
    expect(vfs.listFiles("/persisted")).toEqual([
      "/persisted/one.txt",
      "/persisted/two.txt",
    ]);
    expect(storage.writes).toBe(0);

    vfs.writeFile("/persisted/three.txt", bytes("3"));
    expect(storage.writes).toBe(1);
    expect(new TextDecoder().decode(storage.files.get("/persisted/three.txt")!)).toBe("3");

    // 种子覆盖存储中同名内容，但不主动写回
    const seeded = new VirtualFileSystem({
      storage,
      files: { "/persisted/one.txt": bytes("override") },
    });
    expect(new TextDecoder().decode(seeded.requireFile("/persisted/one.txt"))).toBe(
      "override",
    );
    expect(new TextDecoder().decode(storage.files.get("/persisted/one.txt")!)).toBe("1");

    seeded.flush();
    expect(new TextDecoder().decode(storage.files.get("/persisted/one.txt")!)).toBe(
      "override",
    );

    expect(vfs.deleteFile("/persisted/two.txt")).toBe(true);
    expect(storage.removes).toBe(1);
    expect(storage.files.has("/persisted/two.txt")).toBe(false);
    expect(vfs.deleteFile("/persisted/two.txt")).toBe(false);
    expect(storage.removes).toBe(1);
  });

  it("无存储适配器时 flush 为 no-op，存储返回缺失文件被跳过", () => {
    const vfs = new VirtualFileSystem();
    vfs.writeFile("/x", bytes("x"));
    expect(() => vfs.flush()).not.toThrow();

    const storage: SandboxStorage = {
      list: () => ["/ok.txt", "/gone.txt", "/"],
      read: (path) => (path === "/ok.txt" ? bytes("ok") : undefined),
      write: () => undefined,
      remove: () => undefined,
    };
    const loaded = new VirtualFileSystem({ storage });
    expect(loaded.listFiles("/")).toEqual(["/ok.txt"]);
  });
});
