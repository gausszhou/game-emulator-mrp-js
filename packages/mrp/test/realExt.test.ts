/**
 * MRP 模拟器 —— 真实 ABI 运行时（`RealExtRuntime`）加载 / 调用 / ram 文件测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 用自造的极小 ARM `.ext`（不依赖商业样本）验证：
 *   - 150 槽表与内部表中 mr_state 的安装；
 *   - `mr_c_function_new` 载荷加载、P/helper 写回；
 *   - 真实槽 125 的 `$` ram 文件解析、gzip 同步解压与 filelen+4 兼容输出。
 */

import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  CODE_SIZE,
  REAL_EXT_TABLE_BASE,
  RealExtRuntime,
} from "../src/index.ts";

const IMAGE_SIZE = 0x80;

/** 在镜像 +8 处的加载入口：调用 table[25] 后返回。helper 固定位于镜像 +0x40。 */
const LOAD_ENTRY_WORDS = [
  0xe92d_4010, // push {r4, lr}
  0xe28f_002c, // add r0, pc, #0x2c -> image+0x40（helper）
  0xe24f_1018, // sub r1, pc, #0x18 -> image+0
  0xe591_1000, // ldr r1, [r1]       ; table
  0xe591_2064, // ldr r2, [r1, #100] ; table[25] _mr_c_function_new
  0xe3a0_1014, // mov r1, #20
  0xe12f_ff32, // blx r2
  0xe8bd_8010, // pop {r4, pc}
];

const SIMPLE_HELPER_WORDS = [
  0xe3a0_0000, // mov r0, #0
  0xe12f_ff1e, // bx lr
];

/**
 * helper：把 callExtension 的 R2（输入字符串）作为文件名、R1（code）作为
 * filelen 输出指针，调用 table[125]。
 */
const READ_FILE_HELPER_WORDS = [
  0xe92d_4010, // push {r4, lr}
  0xe1a0_0002, // mov r0, r2
  0xe3a0_2000, // mov r2, #0
  0xe24f_3054, // sub r3, pc, #0x54 -> image+0
  0xe593_3000, // ldr r3, [r3]       ; table
  0xe593_41f4, // ldr r4, [r3, #500] ; table[125] _mr_readFile
  0xe12f_ff34, // blx r4
  0xe8bd_8010, // pop {r4, pc}
];

function buildMinimalExt(helperWords: readonly number[]): Uint8Array {
  const image = new Uint8Array(IMAGE_SIZE);
  const view = new DataView(image.buffer);
  image.set(new TextEncoder().encode("MRPGCMAP"), 0);
  LOAD_ENTRY_WORDS.forEach((word, index) => {
    view.setUint32(8 + index * 4, word, true);
  });
  helperWords.forEach((word, index) => {
    view.setUint32(0x40 + index * 4, word, true);
  });
  return image;
}

function buildRamFile(name: string, data: Uint8Array): Uint8Array {
  const nameBytes = new Uint8Array(name.length + 1);
  nameBytes.set(new TextEncoder().encode(name));
  const ram = new Uint8Array(12 + 4 + nameBytes.length + 4 + data.length);
  const view = new DataView(ram.buffer);
  view.setUint32(4, 4, true); // headerLen
  let position = 12;
  view.setUint32(position, nameBytes.length, true);
  position += 4;
  ram.set(nameBytes, position);
  position += nameBytes.length;
  view.setUint32(position, data.length, true);
  position += 4;
  ram.set(data, position);
  return ram;
}

describe("RealExtRuntime", () => {
  it("安装 150 槽表、内部表并支持加载/调用最小 .ext", async () => {
    const runtime = await RealExtRuntime.create({
      filesystem: { read: () => undefined },
    });
    try {
      const table = new DataView(
        runtime.cpu.readMemory(REAL_EXT_TABLE_BASE, 150 * 4).buffer,
      );
      const internalTable = table.getUint32(23 * 4, true);
      const mrStateVariable = runtime.readU32(internalTable + 2 * 4);
      expect(runtime.readU32(mrStateVariable)).toBe(1); // MR_STATE_RUN
      expect(runtime.readU32(REAL_EXT_TABLE_BASE + 100 * 4)).not.toBe(0);

      const image = buildMinimalExt(SIMPLE_HELPER_WORDS);
      expect(runtime.loadExtension({ bytes: image, length: image.length }, 0)).toBe(0);
      const loaded = runtime.lastLoadedExtension;
      expect(loaded).toBeDefined();
      expect(runtime.currentFunctionPointer).toBeDefined();
      expect(runtime.currentHelper).toBe((loaded!.base + 0x40) >>> 0);
      expect(runtime.readU32((loaded!.base + 4) >>> 0)).toBe(runtime.currentFunctionPointer);

      const call = runtime.callExtension({ bytes: new Uint8Array(0), length: 0 }, 7);
      expect(call.returnValue).toBe(0);
      expect(call.output?.length ?? 0).toBe(0);

      const oversizedPointer = runtime.register(new Uint8Array(4));
      expect(() =>
        runtime.loadExtension({ pointer: oversizedPointer, length: CODE_SIZE + 1 }, 0),
      ).toThrow(/超过代码区上限/);
    } finally {
      runtime.close();
    }
  });

  it("ram 文件路径解压 gzip 并把返回指针写到 filelen+4", async () => {
    const normalPayload = new TextEncoder().encode("normal file");
    const ramPayload = new TextEncoder().encode("ram payload");
    const runtime = await RealExtRuntime.create({
      filesystem: { read: (name) => (name === "abc" ? normalPayload : undefined) },
    });
    try {
      const image = buildMinimalExt(READ_FILE_HELPER_WORDS);
      runtime.loadExtension({ bytes: image, length: image.length }, 0);

      const packNamePointer = runtime.readU32(REAL_EXT_TABLE_BASE + 100 * 4);
      runtime.writeBytes(packNamePointer, new TextEncoder().encode("$\0"));
      const ramPointerVariable = runtime.readU32(REAL_EXT_TABLE_BASE + 104 * 4);
      const ramLengthVariable = runtime.readU32(REAL_EXT_TABLE_BASE + 105 * 4);
      const compressed = new Uint8Array(gzipSync(Buffer.from(ramPayload)));
      const ram = buildRamFile("abc", compressed);
      const ramGuestPointer = runtime.register(ram);
      runtime.writeU32(ramPointerVariable, ramGuestPointer);
      runtime.writeU32(ramLengthVariable, ram.length);

      const fileLengthPointer = runtime.register(new Uint8Array(16));
      const outputPointerSentinel = 0xdead_beef;
      runtime.writeU32((fileLengthPointer + 4) >>> 0, outputPointerSentinel);
      const call = runtime.callExtension(
        { bytes: new TextEncoder().encode("abc\0"), length: 4 },
        fileLengthPointer,
      );
      const length = runtime.readU32(fileLengthPointer);
      const pointer = runtime.readU32((fileLengthPointer + 4) >>> 0);
      expect(length).toBe(ramPayload.length);
      expect(pointer).toBe(call.returnValue);
      expect(pointer).not.toBe(outputPointerSentinel);
      expect(runtime.resolve(pointer, length)).toEqual(ramPayload);

      // 普通 pack 读取不应使用 ram 路径的第二个输出字。
      runtime.writeBytes(packNamePointer, new TextEncoder().encode("app.mrp\0"));
      runtime.writeU32((fileLengthPointer + 4) >>> 0, outputPointerSentinel);
      const normalCall = runtime.callExtension(
        { bytes: new TextEncoder().encode("abc\0"), length: 4 },
        fileLengthPointer,
      );
      const normalLength = runtime.readU32(fileLengthPointer);
      expect(runtime.readU32((fileLengthPointer + 4) >>> 0)).toBe(outputPointerSentinel);
      expect(normalLength).toBe(normalPayload.length);
      expect(runtime.resolve(normalCall.returnValue, normalLength)).toEqual(normalPayload);
    } finally {
      runtime.close();
    }
  });
});
