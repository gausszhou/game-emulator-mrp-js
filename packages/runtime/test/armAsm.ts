/**
 * MRP 模拟器 —— runtime 测试用微型 ARM 汇编器（直线程序 + 字面量池）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 * （第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 只生成测试需要的 ARM 指令（无分支标签）；函数调用通过 `mov r12, <符号>;
 * blx r12` 间接进行，符号在 `compile()` 时解析为 HLE API 桩地址或自定义地址。
 */

import type { AbiBridge } from "@gausszhou/mrp-core";

interface LoadLiteralInstruction {
  readonly kind: "load-literal";
  readonly rd: number;
  readonly literal: number;
}

interface CallSymbolInstruction {
  readonly kind: "call-symbol";
  readonly symbol: string;
}

type Word = number | LoadLiteralInstruction | CallSymbolInstruction;

const SP = 13;
const LR = 14;
const SCRATCH_REGISTER = 12;

export class ArmProgramBuilder {
  readonly base: number;
  readonly #words: Word[] = [];
  readonly #literals: Array<number | string> = [];

  constructor(base: number) {
    this.base = base >>> 0;
  }

  /** 下一条将要发出的指令地址（用于获取调用后的返回地址）。 */
  currentAddress(): number {
    return (this.base + this.#words.length * 4) >>> 0;
  }

  /** 代码区（指令字）结束地址；字面量池不包含在内，不能作为执行 until。 */
  codeEndAddress(): number {
    return (this.base + this.#words.length * 4) >>> 0;
  }

  emit(word: number): this {
    this.#words.push(word >>> 0);
    return this;
  }

  movReg(rd: number, rm: number): this {
    return this.emit((0xe1a0_0000 | (rd << 12) | rm) >>> 0);
  }

  addImm(rd: number, rn: number, imm8: number): this {
    return this.emit((0xe280_0000 | (rn << 16) | (rd << 12) | (imm8 & 0xff)) >>> 0);
  }

  subImm(rd: number, rn: number, imm8: number): this {
    return this.emit((0xe240_0000 | (rn << 16) | (rd << 12) | (imm8 & 0xff)) >>> 0);
  }

  addReg(rd: number, rn: number, rm: number): this {
    return this.emit((0xe080_0000 | (rn << 16) | (rd << 12) | rm) >>> 0);
  }

  ldrImm(rd: number, rn: number, imm12 = 0): this {
    return this.emit((0xe590_0000 | (rn << 16) | (rd << 12) | (imm12 & 0xfff)) >>> 0);
  }

  strImm(rd: number, rn: number, imm12 = 0): this {
    return this.emit((0xe580_0000 | (rn << 16) | (rd << 12) | (imm12 & 0xfff)) >>> 0);
  }

  ldrhImm(rd: number, rn: number, imm12 = 0): this {
    return this.emit(
      (0xe1d0_00b0 |
        (rn << 16) |
        (rd << 12) |
        (((imm12 >>> 4) & 0xf) << 8) |
        (imm12 & 0xf)) >>>
        0,
    );
  }

  bx(rm: number): this {
    return this.emit((0xe12f_ff10 | rm) >>> 0);
  }

  bxLr(): this {
    return this.bx(LR);
  }

  blx(rm: number): this {
    return this.emit((0xe12f_ff30 | rm) >>> 0);
  }

  /** 把 32 位常量或符号地址加载到寄存器（经 PC 相对字面量池）。 */
  mov(rd: number, value: number | string): this {
    const literal = this.#literals.length;
    this.#literals.push(value);
    this.#words.push({ kind: "load-literal", rd, literal });
    return this;
  }

  /**
   * 以常量 / 符号地址为参数调用 `symbol`（API 名或自定义符号）。
   *
   * 前 4 个参数放 R0–R3；超过 4 个参数时按 AAPCS 压栈（8 字节对齐由调用方
   * 约定；这里只做 4 字节步进，调用后恢复 SP）。
   */
  callWithArgs(symbol: string, args: readonly (number | string)[]): this {
    const extras = Math.max(0, args.length - 4);
    const stackBytes = extras > 0 ? (extras * 4 + 7) & ~7 : 0;
    if (stackBytes > 0) this.subImm(SP, SP, stackBytes);
    const registerArgs = Math.min(4, args.length);
    for (let index = 0; index < registerArgs; index += 1) {
      this.mov(index, args[index]!);
    }
    for (let index = 4; index < args.length; index += 1) {
      this.mov(SCRATCH_REGISTER, args[index]!);
      this.strImm(SCRATCH_REGISTER, SP, (index - 4) * 4);
    }
    this.mov(SCRATCH_REGISTER, symbol);
    this.blx(SCRATCH_REGISTER);
    if (stackBytes > 0) this.addImm(SP, SP, stackBytes);
    return this;
  }

  /** 调用符号，不设置参数（常用于 `bx` 前的收尾或直接使用已有寄存器）。 */
  call(symbol: string): this {
    this.mov(SCRATCH_REGISTER, symbol);
    return this.blx(SCRATCH_REGISTER);
  }

  compile(resolveSymbol: (name: string) => number): Uint8Array {
    const instructionCount = this.#words.length;
    const literalStart = instructionCount;
    const bytes = new Uint8Array((instructionCount + this.#literals.length) * 4);
    const view = new DataView(bytes.buffer);
    this.#words.forEach((word, index) => {
      let encoded: number;
      if (typeof word === "number") {
        encoded = word;
      } else if (word.kind === "load-literal") {
        const literalAddress = this.base + (literalStart + word.literal) * 4;
        const pc = this.base + index * 4 + 8;
        const delta = literalAddress - pc;
        if (delta % 4 !== 0 || Math.abs(delta) > 4095) {
          throw new Error(
            `字面量池超出 PC 相对范围：delta=${delta}（程序过长，请拆分）`,
          );
        }
        const up = delta >= 0 ? 0x0080_0000 : 0;
        encoded =
          (0xe59f_0000 | up | (word.rd << 12) | Math.abs(delta)) >>> 0;
      } else {
        const target = resolveSymbol(word.symbol);
        if (!Number.isInteger(target) || target < 0) {
          throw new Error(`无法解析符号 ${word.symbol}：${String(target)}`);
        }
        const pc = this.base + index * 4 + 8;
        const offset = target - pc;
        if (offset % 4 !== 0) {
          throw new Error(`BL 目标未 4 字节对齐：${word.symbol}`);
        }
        encoded = (0xeb00_0000 | ((offset >> 2) & 0xff_ffff)) >>> 0;
      }
      view.setUint32(index * 4, encoded, true);
    });
    this.#literals.forEach((value, index) => {
      const resolved = typeof value === "number" ? value : resolveSymbol(value);
      view.setUint32((literalStart + index) * 4, resolved >>> 0, true);
    });
    return bytes;
  }
}

export interface InstalledProgram {
  readonly start: number;
  readonly until: number;
  readonly bytes: Uint8Array;
  run(options?: { readonly instructionBudget?: number }): ReturnType<AbiBridge["runGuest"]>;
}

/** 编译并写入 Guest 内存；符号默认按 `bridge.apiAddress(name)` 解析。 */
export function installProgram(
  bridge: AbiBridge,
  builder: ArmProgramBuilder,
  extraSymbols: Readonly<Record<string, number>> = {},
): InstalledProgram {
  const bytes = builder.compile((name) => {
    const address = extraSymbols[name] ?? bridge.apiAddress(name);
    if (address === undefined) {
      throw new Error(`未知符号：${name}`);
    }
    return address;
  });
  bridge.cpu.writeMemory(builder.base, bytes);
  const start = builder.base;
  const until = builder.codeEndAddress();
  return {
    start,
    until,
    bytes,
    run(options = {}) {
      return bridge.runGuest(start, {
        until,
        ...(options.instructionBudget !== undefined
          ? { instructionBudget: options.instructionBudget }
          : {}),
      });
    },
  };
}

/** 把字符串写入 Guest 内存（追加结尾 NUL），返回起址。 */
export function writeGuestString(
  bridge: AbiBridge,
  address: number,
  text: string,
): number {
  const encoded = new TextEncoder().encode(text);
  const bytes = new Uint8Array(encoded.length + 1);
  bytes.set(encoded);
  bridge.cpu.writeMemory(address, bytes);
  return address;
}
