/**
 * MRP 模拟器 —— 虚拟文件系统（VFS）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * VFS 以规范化路径为键，使用内存字典保存文件，并可选地挂接宿主沙盒存储
 * 适配器（`SandboxStorage`）做写穿持久化。所有路径统一为以 `/` 开头的
 * 绝对路径；反斜杠会被归一化为 `/`，`..` 不得越出根目录。
 */

import type { SandboxStorage } from "@gausszhou/mrp-pal";

export const VFS_MAX_PATH_LENGTH = 1024;

export type VfsErrorCode =
  | "INVALID_PATH"
  | "PATH_TOO_LONG"
  | "PATH_ESCAPE"
  | "IS_ROOT_DIRECTORY"
  | "NOT_FOUND";

export class VfsError extends Error {
  readonly code: VfsErrorCode;

  constructor(message: string, code: VfsErrorCode, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VfsError";
    this.code = code;
  }
}

/**
 * 规范化 VFS 路径。
 *
 * - 反斜杠 `\` 转为 `/`；
 * - 相对路径自动补前导 `/`；
 * - 折叠空段与 `.`，`..` 回退一级；越出根目录抛出 `VfsError("PATH_ESCAPE")`；
 * - 拒绝空路径、含 NUL 的路径与超过 1024 字符的路径。
 */
export function normalizeVfsPath(input: string): string {
  if (typeof input !== "string") {
    throw new TypeError("VFS 路径必须是字符串");
  }
  if (input.length === 0) {
    throw new VfsError("VFS 路径不能为空", "INVALID_PATH");
  }
  if (input.length > VFS_MAX_PATH_LENGTH) {
    throw new VfsError(
      `VFS 路径过长（上限 ${VFS_MAX_PATH_LENGTH} 字符）`,
      "PATH_TOO_LONG",
    );
  }
  if (input.includes("\0")) {
    throw new VfsError("VFS 路径不能包含 NUL 字节", "INVALID_PATH");
  }

  const segments: string[] = [];
  for (const segment of input.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) {
        throw new VfsError(`VFS 路径越出根目录：${input}`, "PATH_ESCAPE");
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

export interface VirtualFileSystemOptions {
  /** 宿主沙盒存储适配器；提供后所有写删会写穿，构造时会预加载。 */
  readonly storage?: SandboxStorage;
  /** 初始文件（内存字典种子）；同名时覆盖存储中加载的内容。 */
  readonly files?:
    | Iterable<readonly [string, Uint8Array]>
    | Record<string, Uint8Array>;
}

function toEntries(
  files: NonNullable<VirtualFileSystemOptions["files"]>,
): Iterable<readonly [string, Uint8Array]> {
  if (typeof (files as Iterable<readonly [string, Uint8Array]>)[Symbol.iterator] === "function") {
    return files as Iterable<readonly [string, Uint8Array]>;
  }
  return Object.entries(files as Record<string, Uint8Array>);
}

export class VirtualFileSystem {
  readonly #files = new Map<string, Uint8Array>();
  readonly #storage: SandboxStorage | undefined;

  constructor(options: VirtualFileSystemOptions = {}) {
    this.#storage = options.storage;
    if (options.storage !== undefined) {
      for (const rawPath of options.storage.list()) {
        const path = normalizeVfsPath(rawPath);
        if (path === "/") continue;
        const data = options.storage.read(path);
        if (data !== undefined) {
          this.#files.set(path, new Uint8Array(data));
        }
      }
    }
    if (options.files !== undefined) {
      for (const [rawPath, data] of toEntries(options.files)) {
        const path = normalizeVfsPath(rawPath);
        if (path === "/") {
          throw new VfsError("不能用文件覆盖根目录", "IS_ROOT_DIRECTORY");
        }
        this.#files.set(path, new Uint8Array(data));
      }
    }
  }

  /** 当前内存中的文件数量。 */
  get fileCount(): number {
    return this.#files.size;
  }

  exists(path: string): boolean {
    const canonical = this.#canonicalFile(path);
    return this.#files.has(canonical);
  }

  /** 读取文件内容（副本）；不存在返回 `undefined`。 */
  readFile(path: string): Uint8Array | undefined {
    const canonical = this.#canonicalFile(path);
    const stored = this.#files.get(canonical);
    return stored === undefined ? undefined : new Uint8Array(stored);
  }

  /** 读取文件内容（副本）；不存在抛出 `VfsError("NOT_FOUND")`。 */
  requireFile(path: string): Uint8Array {
    const canonical = this.#canonicalFile(path);
    const stored = this.#files.get(canonical);
    if (stored === undefined) {
      throw new VfsError(`VFS 文件不存在：${canonical}`, "NOT_FOUND");
    }
    return new Uint8Array(stored);
  }

  /** 写入（覆盖）文件；提供存储适配器时先写穿再更新内存。 */
  writeFile(path: string, data: Uint8Array): void {
    if (!(data instanceof Uint8Array)) {
      throw new TypeError("VFS 文件内容必须是 Uint8Array");
    }
    const canonical = this.#canonicalFile(path);
    const stored = new Uint8Array(data);
    if (this.#storage !== undefined) {
      this.#storage.write(canonical, new Uint8Array(data));
    }
    this.#files.set(canonical, stored);
  }

  /** 删除文件；存在并删除返回 `true`。 */
  deleteFile(path: string): boolean {
    const canonical = this.#canonicalFile(path);
    if (!this.#files.has(canonical)) return false;
    if (this.#storage !== undefined) {
      this.#storage.remove(canonical);
    }
    this.#files.delete(canonical);
    return true;
  }

  /** 文件大小（字节）；不存在返回 `undefined`。 */
  size(path: string): number | undefined {
    const canonical = this.#canonicalFile(path);
    return this.#files.get(canonical)?.length;
  }

  /** 列出某目录（含所有层级）下的文件路径，按字典序排序。 */
  listFiles(prefix = "/"): string[] {
    const directory = normalizeVfsPath(prefix);
    const files: string[] = [];
    for (const path of this.#files.keys()) {
      if (directory === "/" || path.startsWith(`${directory}/`)) {
        files.push(path);
      }
    }
    return files.sort();
  }

  /** 把所有内存文件写入存储适配器（同步刷写）；无适配器时为 no-op。 */
  flush(): void {
    if (this.#storage === undefined) return;
    for (const [path, data] of this.#files) {
      this.#storage.write(path, new Uint8Array(data));
    }
  }

  #canonicalFile(path: string): string {
    const canonical = normalizeVfsPath(path);
    if (canonical === "/") {
      throw new VfsError("不能把根目录当作文件操作", "IS_ROOT_DIRECTORY");
    }
    return canonical;
  }
}
