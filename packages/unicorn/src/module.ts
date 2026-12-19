/**
 * MRP 模拟器 —— Unicorn Wasm 模块加载与版本信息。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import MUnicorn from "../vendor/unicorn_arm.cjs";
import type { NativeUnicornModule } from "./native.ts";

let modulePromise: Promise<NativeUnicornModule> | undefined;

/** 解析默认导出（兼容 CommonJS / ESM 两种互操作形态）。 */
function resolveModuleFactory(
  value: unknown,
): (arg?: Record<string, unknown>) => Promise<unknown> {
  if (typeof value === "function") {
    return value as (arg?: Record<string, unknown>) => Promise<unknown>;
  }
  if (typeof value === "object" && value !== null) {
    const nested = (value as { default?: unknown }).default;
    if (typeof nested === "function") {
      return nested as (arg?: Record<string, unknown>) => Promise<unknown>;
    }
  }
  throw new Error("Unicorn Wasm 模块导出不是可调用的工厂函数");
}

/**
 * 加载并缓存 Unicorn Wasm 模块（单例）。
 *
 * 同一模块可创建多个 Unicorn 实例；加载失败时清除缓存以便重试。
 */
export function loadUnicornModule(): Promise<NativeUnicornModule> {
  if (modulePromise === undefined) {
    const factory = resolveModuleFactory(MUnicorn);
    modulePromise = Promise.resolve()
      .then(() => factory())
      .then((module) => module as NativeUnicornModule)
      .catch((error: unknown) => {
        modulePromise = undefined;
        throw error;
      });
  }
  return modulePromise;
}

export interface UnicornVersion {
  /** 上游 `uc_version()` 的原始 32 位值。 */
  readonly raw: number;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** 形如 `2.1.4` 的版本号。 */
  readonly text: string;
}

/** 解析 `uc_version()` 返回的打包版本号。 */
export function parseUnicornVersion(raw: number): UnicornVersion {
  const major = (raw >>> 24) & 0xff;
  const minor = (raw >>> 16) & 0xff;
  const patch = (raw >>> 8) & 0xff;
  return {
    raw: raw >>> 0,
    major,
    minor,
    patch,
    text: `${major}.${minor}.${patch}`,
  };
}

/**
 * 读取当前加载的 Unicorn Engine 版本（预期为 2.1.4）。
 *
 * 上游封装的 `version()` 在严格模式下会因未声明局部变量抛 ReferenceError，
 * 因此改由模块导出的 VERSION_* 常量拼装原始版本号。
 */
export async function getUnicornVersion(): Promise<UnicornVersion> {
  const native = await loadUnicornModule();
  const major = native.VERSION_MAJOR;
  const minor = native.VERSION_MINOR;
  const patch = native.VERSION_PATCH;
  const extra = native.VERSION_EXTRA;
  if (
    typeof major !== "number" ||
    typeof minor !== "number" ||
    typeof patch !== "number"
  ) {
    throw new Error("Unicorn Wasm 模块缺少 VERSION_* 常量");
  }
  const raw =
    (((major & 0xff) << 24) |
      ((minor & 0xff) << 16) |
      ((patch & 0xff) << 8) |
      ((typeof extra === "number" ? extra : 0) & 0xff)) >>>
    0;
  return parseUnicornVersion(raw);
}
