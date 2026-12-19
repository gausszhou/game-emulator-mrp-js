/**
 * MRP 模拟器 —— 阶段 3 验收：合成 `.mrp` 样本解析、启动到入口与跨模块调用。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 通过 `@gausszhou/mrp` 门面导入，不执行任何商业 MRP 内容；样本在测试内合成。
 */

import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  AbiBridge,
  CODE_START,
  crc32,
  extractMrpToVfs,
  inspectMrp,
  MrpModuleLoader,
  parseMrp,
  SENTINEL_STOP_ADDRESS,
  STACK_TOP,
  VirtualFileSystem,
} from "../src/index.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function armBytes(words: readonly number[]): Uint8Array {
  const result = new Uint8Array(words.length * 4);
  const view = new DataView(result.buffer);
  words.forEach((word, index) => view.setUint32(index * 4, word >>> 0, true));
  return result;
}

function extBytes(code: Uint8Array): Uint8Array {
  const result = new Uint8Array(8 + code.length);
  "MRPGCMAP".split("").forEach((char, index) => {
    result[index] = char.charCodeAt(0);
  });
  result.set(code, 8);
  return result;
}

/** 构造最小合成 `.mrp`（240 字节头 + 索引表 + gzip 数据区块）。 */
function buildSyntheticMrp(entries: ReadonlyArray<{ name: string; data: Uint8Array }>): Uint8Array {
  const tableStart = 0xf0;
  const tableSize = entries.reduce((sum, entry) => sum + 4 + entry.name.length + 1 + 12, 0);
  const tableEnd = tableStart + tableSize;
  const payloads = entries.map((entry) => new Uint8Array(gzipSync(entry.data)));
  let cursor = tableEnd;
  const offsetList = entries.map((entry, index) => {
    const offset = cursor + 4 + entry.name.length + 1 + 4;
    cursor = offset + payloads[index]!.length;
    return offset;
  });
  const totalSize = cursor;
  const raw = new Uint8Array(totalSize);
  raw.set(bytes("MRPG"), 0);
  const view = new DataView(raw.buffer);
  view.setUint32(0x04, 287, true);
  view.setUint32(0x08, totalSize, true);
  view.setUint32(0x0c, tableStart, true);
  raw.set(bytes("synthetic.mrp"), 0x10);
  raw.set(bytes("Synthetic"), 0x1c);
  view.setUint32(0x44, 0x2026_0001, true);
  view.setUint32(0x48, 1, true);
  view.setUint32(0x4c, 1, true);
  view.setUint32(0x50, 10002, true);
  view.setUint16(0xcc, 240, true);
  view.setUint16(0xce, 320, true);
  raw[0xd0] = 1;

  let tableCursor = tableStart;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const nameLength = entry.name.length + 1;
    view.setUint32(tableCursor, nameLength, true);
    raw.set(bytes(entry.name), tableCursor + 4);
    tableCursor += 4 + nameLength;
    view.setUint32(tableCursor, offsetList[index]!, true);
    view.setUint32(tableCursor + 4, payloads[index]!.length, true);
    view.setUint32(tableCursor + 8, 0, true);
    tableCursor += 12;
  }
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const nameLength = entry.name.length + 1;
    const header = offsetList[index]! - 8 - nameLength;
    view.setUint32(header, nameLength, true);
    raw.set(bytes(entry.name), header + 4);
    view.setUint32(header + 4 + nameLength, payloads[index]!.length, true);
    raw.set(payloads[index]!, offsetList[index]!);
  }
  view.setUint32(0x54, 0, true);
  view.setUint32(0x54, crc32(raw, { start: 0x54, end: 0x58 }), true);
  return raw;
}

// 主程序 ARM 代码：从扩展目录取模块入口 + 导出表，调用模块后返回哨兵。
const MAIN = armBytes([
  0xe590_4000, // ldr r4, [r0]
  0xe590_0004, // ldr r0, [r0, #4]
  0xe1a0_500e, // mov r5, lr
  0xe12f_ff34, // blx r4
  0xe12f_ff15, // bx r5
]);

// 扩展模块 ARM 代码（R0 = 导出表）：保存 LR → 取导出表[0] → 调用 double(21) → 返回。
const EXTENSION = extBytes(
  armBytes([
    0xe1a0_400e, // mov r4, lr
    0xe590_1000, // ldr r1, [r0]
    0xe3a0_0015, // mov r0, #21
    0xe12f_ff31, // blx r1
    0xe12f_ff14, // bx r4
  ]),
);

describe("合成 MRP 样本：解析、启动与跨模块调用（阶段 3 验收）", () => {
  it("解析头部与文件列表，可诊断并解包到 VFS", async () => {
    const raw = buildSyntheticMrp([
      { name: "main.bin", data: MAIN },
      { name: "mod.ext", data: EXTENSION },
      { name: "readme.txt", data: bytes("synthetic fixture") },
    ]);
    const pkg = parseMrp(raw);
    expect(pkg.header.declaredFileSize).toBe(raw.length);
    expect(pkg.header.crc32Valid).toBe(true);
    expect(pkg.entries.map((entry) => entry.name)).toEqual([
      "main.bin",
      "mod.ext",
      "readme.txt",
    ]);

    const { text } = inspectMrp(raw);
    expect(text).toContain("MRP 包结构诊断");
    expect(text).toContain("名称=mod.ext");
    expect(text).toContain("gzip=是");

    const vfs = new VirtualFileSystem();
    await extractMrpToVfs(pkg, vfs);
    expect(new TextDecoder().decode(vfs.requireFile("/readme.txt"))).toBe(
      "synthetic fixture",
    );
    expect(vfs.requireFile("/main.bin")).toEqual(MAIN);
  });

  it("加载主程序与 .ext 模块，完成一次跨模块调用并返回哨兵", async () => {
    const raw = buildSyntheticMrp([
      { name: "main.bin", data: MAIN },
      { name: "mod.ext", data: EXTENSION },
    ]);
    const bridge = await AbiBridge.create();
    try {
      const double = bridge.registerApi(
        { name: "double", args: ["u32"], returns: "u32" },
        (_context, value) => (value * 2) >>> 0,
      );
      const loader = new MrpModuleLoader(bridge, parseMrp(raw));
      const main = await loader.loadMain();
      expect(main).toMatchObject({
        name: "main.bin",
        baseAddress: CODE_START + 4096,
        entryAddress: CODE_START + 4096,
      });
      const mod = await loader.loadExtension("mod.ext");
      expect(mod.index).toBe(0);
      expect(mod.entryAddress).toBe(mod.baseAddress + 8);
      expect(mod.exportCount).toBe(1);

      expect(bridge.cpu.readRegister("sp")).toBe(STACK_TOP);
      const run = loader.startMain();
      expect(run).toEqual({
        reason: "until",
        pc: SENTINEL_STOP_ADDRESS,
        mode: "thumb",
        thumb: true,
      });
      expect(bridge.cpu.readRegister("r0")).toBe(42);
      expect(bridge.recentCalls.at(-1)).toMatchObject({
        name: "double",
        address: double.address,
        args: [21],
        result: 42,
      });

      // 卸载扩展后目录槽位清零，模块不再可见
      expect(loader.unloadExtension("mod.ext")).toBe(true);
      expect(loader.extensions).toEqual([]);
    } finally {
      bridge.close();
    }
  });
});
