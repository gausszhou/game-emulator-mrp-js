/**
 * MRP 模拟器 —— core 测试用手写 ARM / Thumb 机器码辅助。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

/** 32 位小端字数组 → 字节数组。 */
export function armBytes(words: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  words.forEach((word, index) => view.setUint32(index * 4, word >>> 0, true));
  return bytes;
}

/** 16 位 Thumb 半字数组 → 字节数组（小端）。 */
export function thumbBytes(halfwords: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(halfwords.length * 2);
  const view = new DataView(bytes.buffer);
  halfwords.forEach((halfword, index) =>
    view.setUint16(index * 2, halfword & 0xffff, true),
  );
  return bytes;
}

// ------------------------------ ARM ------------------------------

export function armMovImm(rd: number, imm8: number): number {
  return (0xe3a0_0000 | (rd << 12) | (imm8 & 0xff)) >>> 0;
}

export function armAddImm(rd: number, rn: number, imm8: number): number {
  return (0xe280_0000 | (rn << 16) | (rd << 12) | (imm8 & 0xff)) >>> 0;
}

export function armAddReg(rd: number, rn: number, rm: number): number {
  return (0xe080_0000 | (rn << 16) | (rd << 12) | rm) >>> 0;
}

export function armMovReg(rd: number, rm: number): number {
  return (0xe1a0_0000 | (rd << 12) | rm) >>> 0;
}

export function armSubImm(rd: number, rn: number, imm8: number): number {
  return (0xe240_0000 | (rn << 16) | (rd << 12) | (imm8 & 0xff)) >>> 0;
}

export function armStrImm(rd: number, rn: number, imm12 = 0): number {
  return (0xe580_0000 | (rn << 16) | (rd << 12) | (imm12 & 0xfff)) >>> 0;
}

export function armLdrImm(rd: number, rn: number, imm12 = 0): number {
  return (0xe590_0000 | (rn << 16) | (rd << 12) | (imm12 & 0xfff)) >>> 0;
}

export function armBx(rm: number): number {
  return (0xe12f_ff10 | rm) >>> 0;
}

export const ARM_BX_LR = 0xe12f_ff1e;
export const ARM_B_SELF = 0xeaff_fffe;
export const ARM_NOP = 0xe1a0_0000;

/** `bl target`（from 为 BL 指令自身地址，必须与目标同为 ARM 4 字节对齐）。 */
export function armBl(from: number, target: number): number {
  const offset = target - (from + 8);
  if (offset % 4 !== 0) {
    throw new Error(`ARM BL 目标未 4 字节对齐：from=0x${from.toString(16)} target=0x${target.toString(16)}`);
  }
  const imm24 = (offset >> 2) & 0xffffff;
  return (0xeb00_0000 | imm24) >>> 0;
}

// ------------------------------ Thumb ------------------------------

export function thumbMovImm8(rd: number, imm8: number): number {
  return (0x2000 | (rd << 8) | (imm8 & 0xff)) & 0xffff;
}

export function thumbAddImm8(rd: number, imm8: number): number {
  return (0x3000 | (rd << 8) | (imm8 & 0xff)) & 0xffff;
}

/** Thumb ADD (register): `adds rd, rm`（T1，rd/rm < 8）。 */
export function thumbAddReg(rd: number, rm: number): number {
  return (0x1800 | (rm << 6) | (rd << 3)) & 0xffff;
}

/** Thumb `bx rm`。 */
export function thumbBx(rm: number): number {
  return (0x4700 | (rm << 3)) & 0xffff;
}

/** Thumb `blx rm`（跳转到 ARM 状态）。 */
export function thumbBlx(rm: number): number {
  return (0x4780 | (rm << 3)) & 0xffff;
}

export const THUMB_BX_LR = 0x4770;
