/**
 * MRP 模拟器 —— AAPCS 参数 / 返回值类型与系统 API 描述。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

/** 32 位参数类型：决定解出的 JS 数值按无符号还是有符号解释。 */
export type ApiArgType = "u32" | "i32" | "pointer";

/** 32 位返回值类型；`void` 不修改 R0。 */
export type ApiReturnType = "void" | "u32" | "i32" | "pointer";

/** 系统 API 签名描述（函数指针表中一个槽位）。 */
export interface ApiDescriptor {
  readonly name: string;
  /** 参数类型列表；前 4 个走 R0–R3，其余按小端 32 位字放在 [SP]。 */
  readonly args?: readonly ApiArgType[];
  /** 返回值类型，默认 `void`。 */
  readonly returns?: ApiReturnType;
}

/** 跳板槽位注册成功后返回的句柄。 */
export interface RegisteredApi {
  readonly index: number;
  /** Guest 可见的系统函数指针（`0x0001_0000 + index * 4`）。 */
  readonly address: number;
  readonly name: string;
  readonly descriptor: ApiDescriptor;
}

/** 黑盒追踪 / 诊断用的 API 调用记录。 */
export interface ApiCallRecord {
  readonly sequence: number;
  readonly address: number;
  readonly index: number;
  readonly name: string | null;
  readonly args: readonly number[];
  readonly result?: number;
  readonly error?: string;
}

const ARG_TYPES: readonly ApiArgType[] = ["u32", "i32", "pointer"];
const RETURN_TYPES: readonly ApiReturnType[] = [
  "void",
  "u32",
  "i32",
  "pointer",
];

/** 校验并规范化 API 描述。 */
export function validateApiDescriptor(descriptor: ApiDescriptor): {
  readonly name: string;
  readonly args: readonly ApiArgType[];
  readonly returns: ApiReturnType;
} {
  const name = descriptor.name;
  if (typeof name !== "string" || name.trim() === "") {
    throw new TypeError("API 描述必须包含非空的 name");
  }
  const args = descriptor.args ?? [];
  if (!Array.isArray(args)) {
    throw new TypeError(`API ${name} 的 args 必须是数组`);
  }
  for (const type of args) {
    if (!ARG_TYPES.includes(type)) {
      throw new TypeError(`API ${name} 使用了未知参数类型：${String(type)}`);
    }
  }
  const returns = descriptor.returns ?? "void";
  if (!RETURN_TYPES.includes(returns)) {
    throw new TypeError(`API ${name} 使用了未知返回类型：${String(returns)}`);
  }
  return { name, args: [...args], returns };
}

/** 按参数类型解释 32 位原始值。 */
export function decodeApiArgument(value: number, type: ApiArgType): number {
  return type === "i32" ? value | 0 : value >>> 0;
}
