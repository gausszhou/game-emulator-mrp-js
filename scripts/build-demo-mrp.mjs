#!/usr/bin/env node
/**
 * MRP 模拟器 —— 合成演示 `.mrp` 生成器（浏览器验收用，不含任何商业内容）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 用法：pnpm demo:mrp [输出路径]（默认 apps/web/public/samples/hello.mrp）
 *
 * 生成的 `main.bin` 是一段 ARM 合成程序：
 *   - 初始化：mr_clearScreen(0x001F)、fillRect(20,20,80,60,0xF800)、
 *     fillRect(130,20,80,60,0x07E0)、drawRect(20,100,190,120,0xFFFF)、
 *     mr_eventRegister(callback)；随后返回哨兵；
 *   - 事件回调：KEY_DOWN 时绘制黄色块 fillRect(20,140,80,20,0xFFE0)；
 *     若按键码为 27（Escape/返回）则 mr_exit(0)；
 *   - HLE 桩地址来自 `@gausszhou/mrp-runtime` 的固定注册顺序
 *     （见 packages/runtime/README.md）；`tests/demoSample.test.ts` 会实际启动
 *     此样本验证地址与行为一致。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = resolve(
  process.cwd(),
  process.argv[2] ?? resolve(repoRoot, "apps/web/public/samples/hello.mrp"),
);

const CODE_START = 0x0010_0000;
const MAIN_BASE = CODE_START + 0x1000;
const CALLBACK_BASE = MAIN_BASE + 0x200;
const HLE = {
  clearScreen: 0x0001_0000 + 2 * 4,
  fillRect: 0x0001_0000 + 6 * 4,
  drawRect: 0x0001_0000 + 5 * 4,
  eventRegister: 0x0001_0000 + 19 * 4,
  exit: 0x0001_0000 + 18 * 4,
};

class ArmAsm {
  #words = [];
  #literals = [];
  #labels = new Map();

  constructor(base) {
    this.base = base >>> 0;
  }

  emit(word) {
    this.#words.push(word >>> 0);
    return this;
  }

  label(name) {
    this.#labels.set(name, this.#words.length);
    return this;
  }

  movImm(rd, imm8) {
    return this.emit(0xe3a0_0000 | (rd << 12) | (imm8 & 0xff));
  }

  movReg(rd, rm) {
    return this.emit(0xe1a0_0000 | (rd << 12) | rm);
  }

  cmpImm(rn, imm8) {
    return this.emit(0xe350_0000 | (rn << 16) | (imm8 & 0xff));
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

  /** 通过字面量池把 32 位常量加载到寄存器。 */
  ldrLit(rd, value) {
    const index = this.#literals.length;
    this.#literals.push(value >>> 0);
    this.#words.push({ loadLiteral: rd, literalIndex: index });
    return this;
  }

  bx(rm) {
    return this.emit(0xe12f_ff10 | rm);
  }

  blx(rm) {
    return this.emit(0xe12f_ff30 | rm);
  }

  /** 条件 BLX（cond: 0=EQ, 1=NE ...），arm `blx<cond> rm`。 */
  blxCond(cond, rm) {
    return this.emit(((cond & 0xf) << 28) | 0x012f_ff30 | rm);
  }

  /** 条件分支（cond: 0=EQ, 1=NE ...），偏移在 compile 时按标签解析。 */
  bCond(cond, label) {
    this.#words.push({ branch: cond & 0xf, label });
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
      } else if (word.loadLiteral !== undefined) {
        const literalIndex = instructionCount + word.literalIndex;
        const delta = (literalIndex - (index + 2)) * 4;
        if (delta < 0 || delta > 4095) {
          throw new Error(`字面量池超出范围：delta=${delta}`);
        }
        encoded = (0xe59f_0000 | (word.loadLiteral << 12) | delta) >>> 0;
      } else {
        const labelIndex = this.#labels.get(word.label);
        if (labelIndex === undefined) {
          throw new Error(`未定义标签：${word.label}`);
        }
        const offsetWords = labelIndex - (index + 2);
        encoded =
          ((word.branch << 28) | 0x0a00_0000 | (offsetWords & 0xff_ffff)) >>> 0;
      }
      view.setUint32(index * 4, encoded, true);
    });
    this.#literals.forEach((value, index) => {
      view.setUint32((instructionCount + index) * 4, value >>> 0, true);
    });
    return bytes;
  }
}

function buildMainCode() {
  const asm = new ArmAsm(MAIN_BASE);
  asm.movReg(5, 14); // 保存返回哨兵
  asm.movImm(0, 0x1f);
  asm.ldrLit(12, HLE.clearScreen);
  asm.blx(12);

  // fillRect(20,20,80,60,0xF800)
  for (const [register, value] of [
    [0, 20],
    [1, 20],
    [2, 80],
    [3, 60],
  ]) {
    asm.movImm(register, value);
  }
  asm.subImm(13, 13, 8);
  asm.ldrLit(4, 0xf800);
  asm.strImm(4, 13, 0);
  asm.ldrLit(12, HLE.fillRect);
  asm.blx(12);
  asm.addImm(13, 13, 8);

  // fillRect(130,20,80,60,0x07E0)
  for (const [register, value] of [
    [0, 130],
    [1, 20],
    [2, 80],
    [3, 60],
  ]) {
    asm.movImm(register, value);
  }
  asm.subImm(13, 13, 8);
  asm.ldrLit(4, 0x07e0);
  asm.strImm(4, 13, 0);
  asm.ldrLit(12, HLE.fillRect);
  asm.blx(12);
  asm.addImm(13, 13, 8);

  // drawRect(20,100,190,120,0xFFFF)
  for (const [register, value] of [
    [0, 20],
    [1, 100],
    [2, 190],
    [3, 120],
  ]) {
    asm.movImm(register, value);
  }
  asm.subImm(13, 13, 8);
  asm.ldrLit(4, 0xffff);
  asm.strImm(4, 13, 0);
  asm.ldrLit(12, HLE.drawRect);
  asm.blx(12);
  asm.addImm(13, 13, 8);

  asm.ldrLit(0, CALLBACK_BASE);
  asm.ldrLit(12, HLE.eventRegister);
  asm.blx(12);
  asm.bx(5);
  return asm.compile();
}

function buildCallbackCode() {
  const asm = new ArmAsm(CALLBACK_BASE);
  asm.movReg(6, 14); // 保存回调返回哨兵
  asm.cmpImm(0, 1); // KEY_DOWN?
  asm.bCond(1, "return"); // NE → 直接返回
  asm.movReg(7, 1); // 保存按键码

  // fillRect(20,140,80,20,0xFFE0) 黄色高亮块
  for (const [register, value] of [
    [0, 20],
    [1, 140],
    [2, 80],
    [3, 20],
  ]) {
    asm.movImm(register, value);
  }
  asm.subImm(13, 13, 8);
  asm.ldrLit(4, 0xffe0);
  asm.strImm(4, 13, 0);
  asm.ldrLit(12, HLE.fillRect);
  asm.blx(12);
  asm.addImm(13, 13, 8);

  // key == 27（Escape/返回）→ mr_exit(0)
  asm.cmpImm(7, 27);
  asm.movImm(0, 0); // 不改变条件标志
  asm.ldrLit(12, HLE.exit);
  asm.blxCond(0, 12); // EQ
  asm.label("return");
  asm.bx(6);
  return asm.compile();
}

function buildMainBin() {
  const main = buildMainCode();
  const callback = buildCallbackCode();
  if (main.length > CALLBACK_BASE - MAIN_BASE) {
    throw new Error(`主程序过大（${main.length} 字节）覆盖了回调区`);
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

function buildMrp(entries) {
  const tableStart = 0xf0;
  const payloads = entries.map((entry) => new Uint8Array(gzipSync(entry.data)));
  const tableSize = entries.reduce(
    (sum, entry) => sum + 4 + entry.name.length + 1 + 12,
    0,
  );
  const tableEnd = tableStart + tableSize;
  let cursor = tableEnd;
  const offsets = entries.map((entry, index) => {
    const offset = cursor + 4 + entry.name.length + 1 + 4;
    cursor = offset + payloads[index].length;
    return offset;
  });
  const raw = new Uint8Array(cursor);
  const view = new DataView(raw.buffer);
  raw.set(new TextEncoder().encode("MRPG"), 0);
  view.setUint32(0x04, 287, true);
  view.setUint32(0x08, cursor, true);
  view.setUint32(0x0c, tableStart, true);
  raw.set(ascii("hello.mrp", 12), 0x10);
  raw.set(ascii("Hello MRP", 24), 0x1c);
  raw.set(ascii("GEN", 16), 0x34);
  view.setUint32(0x44, 0x2026_0003, true);
  view.setUint32(0x48, 1, true);
  view.setUint32(0x4c, 1, true);
  view.setUint32(0x50, 10002, true);
  raw.set(ascii("MRP Emulator Project", 40), 0x58);
  raw.set(ascii("Synthetic web demo: draw pattern, key highlights, Esc exits", 64), 0x80);
  view.setUint32(0xc0, 0x0300_2620, true);
  view.setUint32(0xc4, 1, true);
  view.setUint16(0xcc, 240, true);
  view.setUint16(0xce, 320, true);
  raw[0xd0] = 1;

  let tableCursor = tableStart;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const nameLength = entry.name.length + 1;
    view.setUint32(tableCursor, nameLength, true);
    raw.set(ascii(entry.name, nameLength), tableCursor + 4);
    tableCursor += 4 + nameLength;
    view.setUint32(tableCursor, offsets[index], true);
    view.setUint32(tableCursor + 4, payloads[index].length, true);
    view.setUint32(tableCursor + 8, 0, true);
    tableCursor += 12;
  }
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const nameLength = entry.name.length + 1;
    const header = offsets[index] - 8 - nameLength;
    view.setUint32(header, nameLength, true);
    raw.set(ascii(entry.name, nameLength), header + 4);
    view.setUint32(header + 4 + nameLength, payloads[index].length, true);
    raw.set(payloads[index], offsets[index]);
  }
  view.setUint32(0x54, 0, true);
  view.setUint32(0x54, crc32(raw), true);
  return raw;
}

const mainBin = buildMainBin();
const mrp = buildMrp([{ name: "main.bin", data: mainBin }]);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, mrp);
console.log(
  `已生成演示样本：${output}（${mrp.length} 字节，main.bin ${mainBin.length} 字节）`,
);
