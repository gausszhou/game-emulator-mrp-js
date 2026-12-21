#!/usr/bin/env node
/**
 * MRP 模拟器 —— 性能基线合成样本生成器（`tests/fixtures/bench.mrp`）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 生成的 ARM 程序：
 *   - 主程序注册周期 16ms 的定时器（delay=0），随后返回哨兵；
 *   - 定时器回调每帧绘制 12 条横向矩形（每条 fillRect(0, y, 240, 2, color)），
 *     用于稳定测量 API 分发、绘制与显存回写耗时；
 *   - 每帧都会被主循环调用（合成样本使用的 HLE 桩地址与 hello.mrp 同源：
 *     fillRect = 0x0001_0018，timerAdd = 0x0001_0024）。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = resolve(
  process.cwd(),
  process.argv[2] ?? resolve(repoRoot, "tests/fixtures/bench.mrp"),
);

const CODE_START = 0x0010_0000;
const MAIN_BASE = CODE_START + 0x1000;
const CALLBACK_BASE = MAIN_BASE + 0x200;
const HLE = {
  fillRect: 0x0001_0000 + 6 * 4,
  timerAdd: 0x0001_0000 + 9 * 4,
};
const COLORS = [
  0xf800, 0xffe0, 0x07e0, 0x07ff, 0x001f, 0xf81f, 0xffff, 0xfd20, 0x8400,
  0x4208, 0x03e0, 0x0010,
];

class ArmAsm {
  #words = [];
  #literals = [];
  #literalIndex = new Map();

  base;
  constructor(base) {
    this.base = base >>> 0;
  }
  emit(word) {
    this.#words.push(word >>> 0);
    return this;
  }
  movImm(rd, imm8) {
    return this.emit(0xe3a0_0000 | (rd << 12) | (imm8 & 0xff));
  }
  movReg(rd, rm) {
    return this.emit(0xe1a0_0000 | (rd << 12) | rm);
  }
  addImm(rd, rn, imm8) {
    return this.emit(0xe280_0000 | (rn << 16) | (rd << 12) | (imm8 & 0xff));
  }
  subImm(rd, rn, imm8) {
    return this.emit(0xe240_0000 | (rn << 16) | (rd << 12) | (imm8 & 0xff));
  }
  strImm(rd, rn, imm12 = 0) {
    return this.emit(0xe580_0000 | (rn << 16) | (rd << 12) | (imm12 & 0xfff));
  }
  bx(rm) {
    return this.emit(0xe12f_ff10 | rm);
  }
  blx(rm) {
    return this.emit(0xe12f_ff30 | rm);
  }
  ldrLit(rd, value) {
    const key = value >>> 0;
    let index = this.#literalIndex.get(key);
    if (index === undefined) {
      index = this.#literals.length;
      this.#literals.push(key);
      this.#literalIndex.set(key, index);
    }
    this.#words.push({ loadLiteral: rd, literalIndex: index });
    return this;
  }
  compile() {
    const instructionCount = this.#words.length;
    const bytes = new Uint8Array((instructionCount + this.#literals.length) * 4);
    const view = new DataView(bytes.buffer);
    this.#words.forEach((word, index) => {
      let encoded;
      if (typeof word === "number") {
        encoded = word;
      } else {
        const literalIndex = instructionCount + word.literalIndex;
        const delta = (literalIndex - (index + 2)) * 4;
        if (delta < 0 || delta > 4095) {
          throw new Error(`字面量池超出范围：delta=${delta}`);
        }
        encoded = (0xe59f_0000 | (word.loadLiteral << 12) | delta) >>> 0;
      }
      view.setUint32(index * 4, encoded, true);
    });
    this.#literals.forEach((value, index) => {
      view.setUint32((instructionCount + index) * 4, value, true);
    });
    return bytes;
  }
}

function buildMainCode() {
  const asm = new ArmAsm(MAIN_BASE);
  asm.movReg(5, 14);
  asm.movImm(0, 0); // delay 0ms
  asm.movImm(1, 16); // interval 16ms
  asm.ldrLit(2, CALLBACK_BASE);
  asm.ldrLit(12, HLE.timerAdd);
  asm.blx(12);
  asm.bx(5);
  return asm.compile();
}

function buildCallbackCode() {
  const asm = new ArmAsm(CALLBACK_BASE);
  asm.movReg(6, 14);
  for (let index = 0; index < COLORS.length; index += 1) {
    const y = index * 8;
    asm.movImm(0, 0);
    asm.movImm(1, y);
    asm.movImm(2, 240);
    asm.movImm(3, 2);
    asm.subImm(13, 13, 8);
    asm.ldrLit(4, COLORS[index]);
    asm.strImm(4, 13, 0);
    asm.ldrLit(12, HLE.fillRect);
    asm.blx(12);
    asm.addImm(13, 13, 8);
  }
  asm.bx(6);
  return asm.compile();
}

function buildMainBin() {
  const main = buildMainCode();
  const callback = buildCallbackCode();
  if (main.length > CALLBACK_BASE - MAIN_BASE) {
    throw new Error("主程序覆盖了回调区");
  }
  const blob = new Uint8Array(CALLBACK_BASE - MAIN_BASE + callback.length);
  blob.set(main, 0);
  blob.set(callback, CALLBACK_BASE - MAIN_BASE);
  return blob;
}

function crc32(bytes) {
  let crc = 0xffff_ffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (0xedb8_8320 ^ (crc >>> 1)) >>> 0 : crc >>> 1;
    }
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function ascii(text, length) {
  const result = new Uint8Array(length);
  for (let index = 0; index < text.length && index < length; index += 1) {
    result[index] = text.charCodeAt(index) & 0x7f;
  }
  return result;
}

function buildMrp(mainBytes) {
  const tableStart = 0xf0;
  const name = "main.bin";
  const payload = new Uint8Array(gzipSync(mainBytes));
  const tableSize = 4 + name.length + 1 + 12;
  const dataHeader = tableStart + tableSize;
  const nameLength = name.length + 1;
  const offset = dataHeader + 4 + nameLength + 4;
  const totalSize = offset + payload.length;
  const raw = new Uint8Array(totalSize);
  const view = new DataView(raw.buffer);
  raw.set(new TextEncoder().encode("MRPG"), 0);
  view.setUint32(0x04, 287, true);
  view.setUint32(0x08, totalSize, true);
  view.setUint32(0x0c, tableStart, true);
  raw.set(ascii("bench.mrp", 12), 0x10);
  raw.set(ascii("MRP Bench", 24), 0x1c);
  view.setUint32(0x44, 0x2026_0004, true);
  view.setUint32(0x48, 1, true);
  view.setUint32(0x4c, 1, true);
  view.setUint32(0x50, 10002, true);
  raw.set(ascii("MRP Emulator Project", 40), 0x58);
  raw.set(ascii("Synthetic performance baseline: 12 bars per timer tick", 64), 0x80);
  view.setUint16(0xcc, 240, true);
  view.setUint16(0xce, 320, true);
  raw[0xd0] = 1;
  let cursor = tableStart;
  view.setUint32(cursor, nameLength, true);
  raw.set(ascii(name, nameLength), cursor + 4);
  cursor += 4 + nameLength;
  view.setUint32(cursor, offset, true);
  view.setUint32(cursor + 4, payload.length, true);
  view.setUint32(cursor + 8, 0, true);
  const header = offset - 8 - nameLength;
  view.setUint32(header, nameLength, true);
  raw.set(ascii(name, nameLength), header + 4);
  view.setUint32(header + 4 + nameLength, payload.length, true);
  raw.set(payload, offset);
  view.setUint32(0x54, 0, true);
  view.setUint32(0x54, crc32(raw), true);
  return raw;
}

const mainBin = buildMainBin();
const mrp = buildMrp(mainBin);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, mrp);
console.log(
  `已生成性能基线样本：${output}（${mrp.length} 字节，main.bin ${mainBin.length} 字节）`,
);
