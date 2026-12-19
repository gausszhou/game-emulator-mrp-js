/**
 * MRP 模拟器 —— Unicorn 原生错误码与统一错误类型。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

/** Unicorn 错误码（与上游 `uc_err` 一致）。 */
export const UNICORN_ERR = {
  OK: 0,
  NOMEM: 1,
  ARCH: 2,
  HANDLE: 3,
  MODE: 4,
  VERSION: 5,
  READ_UNMAPPED: 6,
  WRITE_UNMAPPED: 7,
  FETCH_UNMAPPED: 8,
  HOOK: 9,
  INSN_INVALID: 10,
  MAP: 11,
  WRITE_PROT: 12,
  READ_PROT: 13,
  FETCH_PROT: 14,
  ARG: 15,
  READ_UNALIGNED: 16,
  WRITE_UNALIGNED: 17,
  FETCH_UNALIGNED: 18,
  HOOK_EXIST: 19,
  RESOURCE: 20,
  EXCEPTION: 21,
  OVERFLOW: 22,
} as const;

const ERROR_NAMES: Record<number, string> = {
  0: "UC_ERR_OK",
  1: "UC_ERR_NOMEM",
  2: "UC_ERR_ARCH",
  3: "UC_ERR_HANDLE",
  4: "UC_ERR_MODE",
  5: "UC_ERR_VERSION",
  6: "UC_ERR_READ_UNMAPPED",
  7: "UC_ERR_WRITE_UNMAPPED",
  8: "UC_ERR_FETCH_UNMAPPED",
  9: "UC_ERR_HOOK",
  10: "UC_ERR_INSN_INVALID",
  11: "UC_ERR_MAP",
  12: "UC_ERR_WRITE_PROT",
  13: "UC_ERR_READ_PROT",
  14: "UC_ERR_FETCH_PROT",
  15: "UC_ERR_ARG",
  16: "UC_ERR_READ_UNALIGNED",
  17: "UC_ERR_WRITE_UNALIGNED",
  18: "UC_ERR_FETCH_UNALIGNED",
  19: "UC_ERR_HOOK_EXIST",
  20: "UC_ERR_RESOURCE",
  21: "UC_ERR_EXCEPTION",
  22: "UC_ERR_OVERFLOW",
};

/** 从 Unicorn Wasm 抛出的原生错误转换得到的结构化错误。 */
export class UnicornError extends Error {
  /** 触发失败的操作，例如 `uc_emu_start`。 */
  readonly operation: string;
  /** 上游错误码；无法解析时为 -1。 */
  readonly code: number;
  /** 可读错误码名，例如 `UC_ERR_READ_UNMAPPED`。 */
  readonly codeName: string;
  /** 上游错误说明（已去掉原生前缀）。 */
  readonly detail: string;

  constructor(operation: string, code: number, detail: string) {
    const codeName =
      ERROR_NAMES[code] ?? (code >= 0 ? `UC_ERR_${code}` : "UC_ERR_UNKNOWN");
    super(
      `${operation} 失败：${codeName}（code ${code}）${detail ? `：${detail}` : ""}`,
    );
    this.name = "UnicornError";
    this.operation = operation;
    this.code = code;
    this.codeName = codeName;
    this.detail = detail;
  }
}

/**
 * 将 Unicorn.js 抛出的一行式错误转换为 UnicornError。
 *
 * 上游封装的消息形如 `Unicorn.js: Function uc_emu_start failed with code 14:\nFetch from ...`，
 * 这里解析错误码并保留说明文字。
 */
export function wrapNativeError(operation: string, error: unknown): UnicornError {
  if (error instanceof UnicornError) return error;
  const raw = error instanceof Error ? error.message : String(error);
  const match = /failed with code (\d+)/.exec(raw);
  const code = match ? Number(match[1]) : -1;
  const detail =
    raw
      .split("\n")
      .slice(1)
      .join(" ")
      .trim() || raw;
  return new UnicornError(operation, code, detail);
}
