/**
 * MRP 模拟器 —— 寄存器快照与 Guest 异常类型。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import {
  normalizeCodeAddress,
  type ArmMode,
  type UnicornCpu,
  type UnicornError,
} from "@gausszhou/mrp-unicorn";
import type { ApiCallRecord } from "./abi.ts";

const GENERAL_REGISTERS = [
  "r0",
  "r1",
  "r2",
  "r3",
  "r4",
  "r5",
  "r6",
  "r7",
  "r8",
  "r9",
  "r10",
  "r11",
  "r12",
] as const;

/** 异常 / 诊断时的 Guest 寄存器现场（PC 已清最低位）。 */
export interface RegisterSnapshot {
  readonly r0: number;
  readonly r1: number;
  readonly r2: number;
  readonly r3: number;
  readonly r4: number;
  readonly r5: number;
  readonly r6: number;
  readonly r7: number;
  readonly r8: number;
  readonly r9: number;
  readonly r10: number;
  readonly r11: number;
  readonly r12: number;
  readonly sp: number;
  readonly lr: number;
  readonly pc: number;
  readonly cpsr: number;
  readonly mode: ArmMode;
  readonly thumb: boolean;
}

/** 抓取当前寄存器现场。 */
export function captureRegisterSnapshot(cpu: UnicornCpu): RegisterSnapshot {
  const values: Record<string, number> = {};
  for (const name of GENERAL_REGISTERS) {
    values[name] = cpu.readRegister(name);
  }
  const sp = cpu.readRegister("sp");
  const lr = cpu.readRegister("lr");
  const pc = normalizeCodeAddress(cpu.readRegister("pc"));
  const cpsr = cpu.readRegister("cpsr");
  const thumb = (cpsr & 0x20) !== 0;
  const mode: ArmMode = thumb ? "thumb" : "arm";
  return {
    r0: values.r0!,
    r1: values.r1!,
    r2: values.r2!,
    r3: values.r3!,
    r4: values.r4!,
    r5: values.r5!,
    r6: values.r6!,
    r7: values.r7!,
    r8: values.r8!,
    r9: values.r9!,
    r10: values.r10!,
    r11: values.r11!,
    r12: values.r12!,
    sp,
    lr,
    pc,
    cpsr,
    mode,
    thumb,
  };
}

function hex(value: number): string {
  return `0x${(value >>> 0).toString(16).padStart(8, "0")}`;
}

/** 单行格式化寄存器快照（用于异常消息与诊断日志）。 */
export function formatRegisterSnapshot(snapshot: RegisterSnapshot): string {
  const registers = GENERAL_REGISTERS.map(
    (name) => `${name}=${hex(snapshot[name])}`,
  ).join(" ");
  return (
    `寄存器快照：pc=${hex(snapshot.pc)} mode=${snapshot.mode} lr=${hex(snapshot.lr)} ` +
    `sp=${hex(snapshot.sp)} cpsr=${hex(snapshot.cpsr)}\n  ${registers}`
  );
}

export interface GuestFaultDetails {
  readonly code?: number;
  readonly codeName?: string;
  readonly cause?: unknown;
}

/**
 * Guest 执行期异常的捕获结果：带错误码与寄存器快照。
 *
 * 零页访问、取指保护、非法指令、越界、非法入口 / 返回地址、
 * 以及重入期间的回调异常都会转换为本类型（或更具体的子类）。
 */
export class GuestFaultError extends Error {
  readonly code: number | undefined;
  readonly codeName: string;
  readonly snapshot: RegisterSnapshot;
  override readonly cause: unknown;

  constructor(
    message: string,
    details: GuestFaultDetails,
    snapshot: RegisterSnapshot,
  ) {
    super(`${message}\n${formatRegisterSnapshot(snapshot)}`);
    this.name = "GuestFaultError";
    this.code = details.code;
    this.codeName = details.codeName ?? "MRP_ERR_GUEST_FAULT";
    this.snapshot = snapshot;
    this.cause = details.cause;
  }
}

/** 由 UnicornError 构造带现场快照的 GuestFaultError。 */
export function guestFaultFromUnicornError(
  error: UnicornError,
  cpu: UnicornCpu,
  phase: string,
): GuestFaultError {
  return new GuestFaultError(
    `${phase}：${error.codeName}（code ${error.code}）：${error.detail}`,
    { code: error.code, codeName: error.codeName, cause: error },
    captureRegisterSnapshot(cpu),
  );
}

/**
 * 调用了跳板区未注册的槽位（未知系统 API）。
 *
 * 携带寄存器快照与最近 API 调用日志，便于直接定位缺失接口。
 */
export class UnknownApiError extends Error {
  readonly address: number;
  readonly index: number;
  readonly snapshot: RegisterSnapshot;
  readonly recentCalls: readonly ApiCallRecord[];

  constructor(
    address: number,
    index: number,
    snapshot: RegisterSnapshot,
    recentCalls: readonly ApiCallRecord[],
  ) {
    super(
      `未知系统 API：跳板地址 ${hex(address)}（槽位 ${index}）未注册\n` +
        `${formatRegisterSnapshot(snapshot)}\n` +
        `最近 API 调用 ${recentCalls.length} 条（见 recentCalls）`,
    );
    this.name = "UnknownApiError";
    this.address = address;
    this.index = index;
    this.snapshot = snapshot;
    this.recentCalls = recentCalls;
  }
}
