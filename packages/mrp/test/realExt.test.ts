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
 *   - 真实槽 125 的 `$` ram 文件解析、gzip 同步解压与 filelen+4 兼容输出；
 *   - 音频 / 震动槽 55–58 的 `RealExtAudioPort` 参数转发与容错（ADR-0026）。
 */

import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  CODE_SIZE,
  REAL_EXT_TABLE_BASE,
  RealExtRuntime,
  realExtensionSlotName,
} from "../src/index.ts";
import {
  FILE_INFO_HELPER_WORDS,
  FILE_WRITE_HELPER_WORDS,
  PATH_QUERY_HELPER_WORDS,
  buildFileAccessExtension,
} from "./fileExt.ts";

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

/** helper：调用真实固件槽 82 `mr_closeNetwork()` 并返回其结果。 */
const CLOSE_NETWORK_HELPER_WORDS = [
  0xe92d_4070, // push {r4, r5, r6, lr}
  0xe1a0_5002, // mov r5, r2
  0xe24f_4050, // sub r4, pc, #0x50 -> image+0
  0xe594_4000, // ldr r4, [r4]       ; table
  0xe594_4148, // ldr r4, [r4, #328] ; table[82] mr_closeNetwork
  0xe12f_ff34, // blx r4
  0xe8bd_8070, // pop {r4, r5, r6, pc}
];

/** helper：调用真实固件槽 1 `mr_free(input)`，用于验证登记指针的回收。 */
const FREE_INPUT_HELPER_WORDS = [
  0xe92d_4070, // push {r4, r5, r6, lr}
  0xe1a0_0002, // mov r0, r2
  0xe24f_4050, // sub r4, pc, #0x50 -> image+0
  0xe594_4000, // ldr r4, [r4]       ; table
  0xe594_4004, // ldr r4, [r4, #4]   ; table[1] mr_free
  0xe12f_ff34, // blx r4
  0xe8bd_8070, // pop {r4, r5, r6, pc}
];

/**
 * helper：保存事件输入指针，调用 `DrawPoint(10, 20, 0xF800)`，然后返回
 * 事件结构中的 param0（`*(r2+4)`），用于同时验证图形槽与事件 bridge。
 */
const DRAW_POINT_HELPER_WORDS = [
  0xe92d_4070, // push {r4, r5, r6, lr}
  0xe1a0_5002, // mov r5, r2
  0xe24f_4050, // sub r4, pc, #0x50 -> image+0
  0xe594_4000, // ldr r4, [r4]       ; table
  0xe594_41dc, // ldr r4, [r4, #0x1dc] ; table[119] DrawPoint
  0xe3a0_000a, // mov r0, #10
  0xe3a0_1014, // mov r1, #20
  0xe3a0_20f8, // mov r2, #0xF8
  0xe1a0_2402, // lsl r2, r2, #8 -> 0xF800
  0xe12f_ff34, // blx r4
  0xe595_0004, // ldr r0, [r5, #4]
  0xe8bd_8070, // pop {r4, r5, r6, pc}
];

/** helper：`mr_getCharBitmap('A', 1, width*, height*)`，并把宽高写到镜像 +0x70/+0x74。 */
const GET_CHAR_HELPER_WORDS = [
  0xe92d_4070, // push {r4, r5, r6, lr}
  0xe24f_504c, // sub r5, pc, #0x4c -> image+0
  0xe595_4000, // ldr r4, [r5]       ; table
  0xe594_4078, // ldr r4, [r4, #120] ; table[30]
  0xe3a0_0041, // mov r0, #'A'
  0xe3a0_1001, // mov r1, #1
  0xe285_2070, // add r2, r5, #0x70
  0xe285_3074, // add r3, r5, #0x74
  0xe12f_ff34, // blx r4
  0xe8bd_8070, // pop {r4, r5, r6, pc}
];

/** helper：按 AAPCS 调用 `DrawText(输入文本, 0, 0, 255, 0, 0, unicode=1, font=1)`。 */
const DRAW_TEXT_HELPER_WORDS = [
  0xe92d_4010, // push {r4, lr}
  0xe1a0_0002, // mov r0, r2       ; 输入文本指针
  0xe24f_4050, // sub r4, pc, #0x50 -> image+0
  0xe594_4000, // ldr r4, [r4]
  0xe594_41ec, // ldr r4, [r4, #0x1ec] ; table[123] DrawText
  0xe3a0_1000, // mov r1, #0       ; x
  0xe3a0_2000, // mov r2, #0       ; y
  0xe3a0_3001, // mov r3, #1       ; is_unicode
  0xe3a0_c001, // mov r12, #1      ; font
  0xe92d_100e, // push {r1, r2, r3, r12} ; g=0, b=0, unicode=1, font=1
  0xe3a0_30ff, // mov r3, #255     ; r
  0xe12f_ff34, // blx r4
  0xe28d_d010, // add sp, sp, #16
  0xe8bd_8010, // pop {r4, pc}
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

/**
 * helper：R2 作为地址、R3 作为长度，调用 `mr_TestCom1(0, 9, R2, R3)`。
 * 用于验证私有加载器在 cacheSync 阶段把最近读到的扩展镜像搬进目标地址。
 */
const CACHE_SYNC_HELPER_WORDS = [
  0xe92d_4010, // push {r4, lr}
  0xe3a0_0000, // mov r0, #0
  0xe3a0_1009, // mov r1, #9
  0xe24f_4054, // sub r4, pc, #0x54 -> image+0
  0xe594_4000, // ldr r4, [r4]       ; table
  0xe594_420c, // ldr r4, [r4, #0x20c] ; table[131] mr_TestCom1
  0xe12f_ff34, // blx r4
  0xe8bd_8010, // pop {r4, pc}
];

/** helper：保存输入指针到 r5；调用 mr_playSound(type=1, r5, r3, loop=1) 并返回结果。 */
const PLAY_SOUND_HELPER_WORDS = [
  0xe92d_4070, // push {r4, r5, r6, lr}
  0xe1a0_5002, // mov r5, r2
  0xe1a0_6003, // mov r6, r3
  0xe24f_4054, // sub r4, pc, #0x54 -> image+0
  0xe594_4000, // ldr r4, [r4]       ; table
  0xe594_40e4, // ldr r4, [r4, #228] ; table[57] mr_playSound
  0xe3a0_0001, // mov r0, #1         ; type = WAV
  0xe1a0_1005, // mov r1, r5         ; data
  0xe1a0_2006, // mov r2, r6         ; dataLen
  0xe3a0_3001, // mov r3, #1         ; loop
  0xe12f_ff34, // blx r4
  0xe8bd_8070, // pop {r4, r5, r6, pc}
];

/** helper：调用 mr_startShake(250) 后调用 mr_stopShake()，再调用 mr_stopSound(1)，返回 stopSound 结果。 */
const SHAKE_STOP_HELPER_WORDS = [
  0xe92d_4030, // push {r4, r5, lr}
  0xe24f_504c, // sub r5, pc, #0x4c -> image+0
  0xe595_4000, // ldr r4, [r5]       ; table
  0xe594_40dc, // ldr r4, [r4, #220] ; table[55] mr_startShake
  0xe3a0_00fa, // mov r0, #250
  0xe12f_ff34, // blx r4
  0xe595_4000, // ldr r4, [r5]       ; table
  0xe594_40e0, // ldr r4, [r4, #224] ; table[56] mr_stopShake
  0xe12f_ff34, // blx r4
  0xe595_4000, // ldr r4, [r5]       ; table
  0xe594_40e8, // ldr r4, [r4, #232] ; table[58] mr_stopSound
  0xe3a0_0001, // mov r0, #1
  0xe12f_ff34, // blx r4
  0xe8bd_8030, // pop {r4, r5, pc}
];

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

  it("按真实固件槽表登记网络槽 82 并提供假装成功的可调用实现", async () => {
    expect(realExtensionSlotName(81)).toBe("mr_initNetwork");
    expect(realExtensionSlotName(82)).toBe("mr_closeNetwork");
    const runtime = await RealExtRuntime.create({
      filesystem: { read: () => undefined },
    });
    try {
      const image = buildMinimalExt(CLOSE_NETWORK_HELPER_WORDS);
      runtime.loadExtension({ bytes: image, length: image.length }, 0);
      const call = runtime.callExtension({ bytes: new Uint8Array(0), length: 0 }, 0);
      // 未接入真实网络时假装成功，避免真实应用停在拨号失败提示。
      expect(call.returnValue >>> 0).toBe(0);
    } finally {
      runtime.close();
    }
  });

  it("guest mr_free 释放登记指针后回收指针区计数", async () => {
    const runtime = await RealExtRuntime.create({
      filesystem: { read: () => undefined },
      maxPointerBytes: 4,
    });
    try {
      const image = buildMinimalExt(FREE_INPUT_HELPER_WORDS);
      runtime.loadExtension({ bytes: image, length: image.length }, 0);
      const pointer = runtime.register(new Uint8Array(4));
      expect(runtime.registeredPointerBytes).toBe(4);
      runtime.callExtension({ pointer, length: 4 }, 0);
      expect(runtime.registeredPointerBytes).toBe(0);
      expect(() => runtime.register(new Uint8Array(4))).not.toThrow();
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

      // 真实 _mr_readFile 每次普通 pack 读取都会返回新的 guest 缓冲区。
      const repeatCall = runtime.callExtension(
        { bytes: new TextEncoder().encode("abc\0"), length: 4 },
        fileLengthPointer,
      );
      expect(repeatCall.returnValue).not.toBe(0);
      expect(repeatCall.returnValue).not.toBe(normalCall.returnValue);
      expect(runtime.resolve(repeatCall.returnValue, normalLength)).toEqual(normalPayload);
    } finally {
      runtime.close();
    }
  });

  it("真实图形槽写显存、生成脏区，并可派发事件", async () => {
    const runtime = await RealExtRuntime.create({
      filesystem: { read: () => undefined },
      screenWidth: 240,
      screenHeight: 320,
    });
    try {
      const image = buildMinimalExt(DRAW_POINT_HELPER_WORDS);
      runtime.loadExtension({ bytes: image, length: image.length }, 0);
      expect(runtime.takeFramebufferUpdate()).toBeUndefined();

      runtime.callExtension({ bytes: new Uint8Array(0), length: 0 }, 0);
      const update = runtime.takeFramebufferUpdate();
      expect(update).toBeDefined();
      expect(update).toMatchObject({ x: 10, y: 20, width: 1, height: 1 });
      expect(update?.pixels).toEqual(new Uint16Array([0xf800]));
      expect(runtime.takeFramebufferUpdate()).toBeUndefined();

      const eventCall = runtime.dispatchEvent(0, 17, 0);
      expect(eventCall?.returnValue).toBe(17);
      const eventUpdate = runtime.takeFramebufferUpdate();
      expect(eventUpdate).toMatchObject({ x: 10, y: 20, width: 1, height: 1 });
      expect(eventUpdate?.pixels[0]).toBe(0xf800);
    } finally {
      runtime.close();
    }
  });

  it("字形提供者可为 mr_getCharBitmap 生成宽度、高度与点阵", async () => {
    const bitmap = new Uint8Array(16).fill(0xaa);
    const runtime = await RealExtRuntime.create({
      filesystem: { read: () => undefined },
      glyphProvider: (character) =>
        character === 0x41
          ? { width: 8, height: 16, data: bitmap }
          : undefined,
    });
    try {
      const image = buildMinimalExt(GET_CHAR_HELPER_WORDS);
      runtime.loadExtension({ bytes: image, length: image.length }, 0);
      const call = runtime.callExtension(
        { bytes: new Uint8Array(0), length: 0 },
        0,
      );
      const base = runtime.lastLoadedExtension!.base;
      expect(runtime.readU32((base + 0x70) >>> 0)).toBe(8);
      expect(runtime.readU32((base + 0x74) >>> 0)).toBe(16);
      expect(call.returnValue).not.toBe(0);
      const glyph = runtime.readBytes(call.returnValue, 32);
      expect([...glyph.subarray(0, 16)]).toEqual(Array(16).fill(0xaa));
      expect([...glyph.subarray(16)]).toEqual(Array(16).fill(0));
    } finally {
      runtime.close();
    }
  });

  it("DrawText 使用字形提供者按 Unicode 文本绘制到真实显存", async () => {
    const bitmap = new Uint8Array(16).fill(0xff);
    const runtime = await RealExtRuntime.create({
      filesystem: { read: () => undefined },
      glyphProvider: (character) =>
        character === 0x41
          ? { width: 8, height: 16, data: bitmap }
          : undefined,
    });
    try {
      const image = buildMinimalExt(DRAW_TEXT_HELPER_WORDS);
      runtime.loadExtension({ bytes: image, length: image.length }, 0);
      const text = new Uint8Array([0x00, 0x41, 0x00, 0x00]);
      runtime.callExtension({ bytes: text, length: text.length }, 0);
      const update = runtime.takeFramebufferUpdate();
      expect(update).toMatchObject({ x: 0, y: 0, width: 8, height: 16 });
      expect(update?.pixels.length).toBe(8 * 16);
      expect([...update!.pixels]).toEqual(Array(8 * 16).fill(0xf800));
    } finally {
      runtime.close();
    }
  });

  it("mr_platEx(1204) 切换 / 查询工作目录，文件槽按路径写入文件系统", async () => {
    const files = new Map<string, Uint8Array>();
    const runtime = await RealExtRuntime.create({
      filesystem: {
        read: (name) => {
          const data = files.get(name);
          return data === undefined ? undefined : new Uint8Array(data);
        },
        write: (name, data) => {
          files.set(name, new Uint8Array(data));
          return true;
        },
        exists: (name) => files.has(name),
        remove: (name) => {
          files.delete(name);
        },
      },
    });
    try {
      const writeImage = buildFileAccessExtension(FILE_WRITE_HELPER_WORDS);
      runtime.loadExtension({ bytes: writeImage, length: writeImage.length }, 0);
      const name = new TextEncoder().encode("slot1.dat\0");
      const writeCall = runtime.callExtension(
        { bytes: name, length: name.length - 1 },
        1204,
      );
      expect(writeCall.returnValue).toBe(5);
      expect(files.get("saves/slot1.dat")).toEqual(
        new TextEncoder().encode("hello"),
      );

      // 越过驱动根目录的 `..` 不得落到文件系统。
      const escapedName = new TextEncoder().encode("../../evil\0");
      const escapedCall = runtime.callExtension(
        { bytes: escapedName, length: escapedName.length - 1 },
        1204,
      );
      expect(escapedCall.returnValue >>> 0).toBe(0xffff_ffff);
      expect(files.has("evil")).toBe(false);

      // 切到 A 盘的绝对路径应落到单独的 a/ 前缀。
      const driveName = new TextEncoder().encode("A:/x.dat\0");
      runtime.loadExtension({ bytes: writeImage, length: writeImage.length }, 0);
      const driveCall = runtime.callExtension(
        { bytes: driveName, length: driveName.length - 1 },
        1204,
      );
      expect(driveCall.returnValue).toBe(5);
      expect(files.get("a/x.dat")).toEqual(new TextEncoder().encode("hello"));

      // 查询当前路径；空输入回到 C 盘根目录。
      const queryImage = buildFileAccessExtension(PATH_QUERY_HELPER_WORDS);
      runtime.loadExtension({ bytes: queryImage, length: queryImage.length }, 0);
      const queryCall = runtime.callExtension(
        { bytes: new TextEncoder().encode("Y\0"), length: 2 },
        1204,
      );
      expect(queryCall.returnValue).toBe(0);
      expect(new TextDecoder().decode(queryCall.output)).toBe("c:/saves/");

      const resetCall = runtime.callExtension(
        { bytes: new Uint8Array([0]), length: 0 },
        1204,
      );
      expect(resetCall.returnValue).toBe(0);
      const rootQuery = runtime.callExtension(
        { bytes: new TextEncoder().encode("Y\0"), length: 2 },
        1204,
      );
      expect(new TextDecoder().decode(rootQuery.output)).toBe("c:/");

      // mr_fileInfo 也按当前工作目录解析（此处已在 C 盘根目录）。
      const infoImage = buildFileAccessExtension(FILE_INFO_HELPER_WORDS);
      runtime.loadExtension({ bytes: infoImage, length: infoImage.length }, 0);
      const missingName = new TextEncoder().encode("missing.dat\0");
      const missingCall = runtime.callExtension(
        { bytes: missingName, length: missingName.length - 1 },
        0,
      );
      expect(missingCall.returnValue).toBe(8);
    } finally {
      runtime.close();
    }
  });

  it("mr_platEx(1305) 返回盘符容量结构，未知盘符返回 MR_IGNORE", async () => {
    const runtime = await RealExtRuntime.create({
      filesystem: { read: () => undefined },
    });
    try {
      const image = buildFileAccessExtension(PATH_QUERY_HELPER_WORDS);
      runtime.loadExtension({ bytes: image, length: image.length }, 0);

      const call = runtime.callExtension(
        { bytes: new TextEncoder().encode("c:"), length: 2 },
        1305,
      );
      expect(call.returnValue).toBe(0);
      expect(call.output?.length).toBe(16);
      const output = call.output!;
      const view = new DataView(output.buffer, output.byteOffset, output.byteLength);
      expect([
        view.getUint32(0, true),
        view.getUint32(4, true),
        view.getUint32(8, true),
        view.getUint32(12, true),
      ]).toEqual([1874, 1024 * 1024, 1873, 1024 * 1024]);

      const unknown = runtime.callExtension(
        { bytes: new TextEncoder().encode("z:"), length: 2 },
        1305,
      );
      expect(unknown.returnValue).toBe(1);
      expect(unknown.output?.length ?? 0).toBe(0);
    } finally {
      runtime.close();
    }
  });

  it("私有加载器在 cacheSync 阶段把最近读到的 MRPGCMAP 镜像搬到目标地址", async () => {
    const extensionImage = new Uint8Array(0x40);
    extensionImage.set(new TextEncoder().encode("MRPGCMAP"), 0);
    extensionImage.fill(0x5a, 8);
    const runtime = await RealExtRuntime.create({
      filesystem: {
        read: (name) => (name === "graph.ext" ? extensionImage : undefined),
      },
    });
    try {
      const readImage = buildMinimalExt(READ_FILE_HELPER_WORDS);
      runtime.loadExtension({ bytes: readImage, length: readImage.length }, 0);
      const fileLengthPointer = runtime.register(new Uint8Array(4));
      runtime.callExtension(
        {
          bytes: new TextEncoder().encode("graph.ext\0"),
          length: 10,
        },
        fileLengthPointer,
      );
      expect(runtime.readU32(fileLengthPointer)).toBe(extensionImage.length);

      const cacheSyncImage = buildMinimalExt(CACHE_SYNC_HELPER_WORDS);
      runtime.loadExtension(
        { bytes: cacheSyncImage, length: cacheSyncImage.length },
        0,
      );

      const target = 0x4001_8800;
      runtime.writeU32(target, 0x0001_1000);
      runtime.writeU32((target + 4) >>> 0, 0x0000_2222);
      runtime.writeU32((target + 8) >>> 0, 0);
      runtime.writeU32((target + 12) >>> 0, 0);

      const call = runtime.callExtension(
        { pointer: target, length: extensionImage.length },
        0,
      );
      expect(call.returnValue).toBe(0);
      expect(runtime.readBytes((target + 8) >>> 0, extensionImage.length - 8)).toEqual(
        extensionImage.subarray(8),
      );

      // 正文已存在时不覆盖，避免破坏普通扩展。
      runtime.writeU32((target + 8) >>> 0, 0xdead_beef);
      runtime.callExtension(
        { pointer: target, length: extensionImage.length },
        0,
      );
      expect(runtime.readU32((target + 8) >>> 0)).toBe(0xdead_beef);
    } finally {
      runtime.close();
    }
  });

  it("音频端口把 mr_playSound 参数与数据转发给宿主，异常时返回 MR_FAILED", async () => {
    const seen: Array<{ type: number; data: number[]; loop: boolean }> = [];
    const runtime = await RealExtRuntime.create({
      filesystem: { read: () => undefined },
      audio: {
        playSound: (type, data, loop) => {
          seen.push({ type, data: [...data], loop });
          if (type === 1 && data.length === 4) return 0;
          throw new Error("boom");
        },
      },
    });
    try {
      const image = buildMinimalExt(PLAY_SOUND_HELPER_WORDS);
      runtime.loadExtension({ bytes: image, length: image.length }, 0);
      const sound = new Uint8Array([0x52, 0x49, 0x46, 0x46]); // "RIFF"
      const pointer = runtime.register(sound);
      const call = runtime.callExtension({ pointer, length: 4 }, sound.length);
      expect(call.returnValue | 0).toBe(0);
      expect(seen).toEqual([{ type: 1, data: [0x52, 0x49, 0x46, 0x46], loop: true }]);

      // 输入登记指针长度为 2 时 playSound 抛错 → 槽返回 -1，不中断 Guest。
      const shortPointer = runtime.register(new Uint8Array([1, 2]));
      const failed = runtime.callExtension({ pointer: shortPointer, length: 2 }, 2);
      expect(failed.returnValue | 0).toBe(-1);
    } finally {
      runtime.close();
    }
  });

  it("震动与停止声音槽转发到音频端口，未接端口时假装成功", async () => {
    const events: string[] = [];
    const runtime = await RealExtRuntime.create({
      filesystem: { read: () => undefined },
      audio: {
        startShake: (ms) => {
          events.push(`shake:${ms}`);
          return 0;
        },
        stopShake: () => {
          events.push("stopShake");
          return 0;
        },
        stopSound: (type) => {
          events.push(`stop:${type}`);
          return 0;
        },
      },
    });
    try {
      const image = buildMinimalExt(SHAKE_STOP_HELPER_WORDS);
      runtime.loadExtension({ bytes: image, length: image.length }, 0);
      const call = runtime.callExtension({ bytes: new Uint8Array(0), length: 0 }, 0);
      expect(call.returnValue | 0).toBe(0);
      expect(events).toEqual(["shake:250", "stopShake", "stop:1"]);
    } finally {
      runtime.close();
    }

    const bare = await RealExtRuntime.create({
      filesystem: { read: () => undefined },
    });
    try {
      const image = buildMinimalExt(SHAKE_STOP_HELPER_WORDS);
      bare.loadExtension({ bytes: image, length: image.length }, 0);
      const call = bare.callExtension({ bytes: new Uint8Array(0), length: 0 }, 0);
      expect(call.returnValue | 0).toBe(0);
    } finally {
      bare.close();
    }
  });
});
