/**
 * MRP 模拟器 —— `MrpSession` 的 Lua 启动脚本路径测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { MrpSession, VirtualFileSystem } from "../src/index.ts";
import {
  FILE_WRITE_HELPER_WORDS,
  buildFileAccessExtension,
} from "./fileExt.ts";
import { encodeABC, encodeABx, encodeLuaChunk } from "./lua/chunkBuilder.ts";
import { buildSyntheticPackage } from "./pkg.ts";

class MemoryStorage {
  readonly files = new Map<string, Uint8Array>();
  list(): readonly string[] {
    return [...this.files.keys()];
  }
  read(path: string): Uint8Array | undefined {
    const data = this.files.get(path);
    return data === undefined ? undefined : new Uint8Array(data);
  }
  write(path: string, data: Uint8Array): void {
    this.files.set(path, new Uint8Array(data));
  }
  remove(path: string): void {
    this.files.delete(path);
  }
}

const DRAW_EXT_IMAGE_SIZE = 0x80;

/** 在镜像 +8 调用 `_mr_c_function_new(helper, 20)`；helper 位于镜像 +0x40。 */
const DRAW_LOAD_ENTRY_WORDS = [
  0xe92d_4010, // push {r4, lr}
  0xe28f_002c, // add r0, pc, #0x2c -> image+0x40
  0xe24f_1018, // sub r1, pc, #0x18 -> image+0
  0xe591_1000, // ldr r1, [r1]
  0xe591_2064, // ldr r2, [r1, #100] ; table[25]
  0xe3a0_1014, // mov r1, #20
  0xe12f_ff32, // blx r2
  0xe8bd_8010, // pop {r4, pc}
];

/** helper：调用 `DrawPoint(10, 20, 0xF800)` 并返回事件结构 param0。 */
const DRAW_POINT_HELPER_WORDS = [
  0xe92d_4070, // push {r4, r5, r6, lr}
  0xe1a0_5002, // mov r5, r2
  0xe24f_4050, // sub r4, pc, #0x50 -> image+0
  0xe594_4000, // ldr r4, [r4]
  0xe594_41dc, // ldr r4, [r4, #0x1dc] ; table[119] DrawPoint
  0xe3a0_000a, // mov r0, #10
  0xe3a0_1014, // mov r1, #20
  0xe3a0_20f8, // mov r2, #0xF8
  0xe1a0_2402, // lsl r2, r2, #8 -> 0xF800
  0xe12f_ff34, // blx r4
  0xe595_0004, // ldr r0, [r5, #4]
  0xe8bd_8070, // pop {r4, r5, r6, pc}
];

function buildDrawExtension(): Uint8Array {
  const image = new Uint8Array(DRAW_EXT_IMAGE_SIZE);
  const view = new DataView(image.buffer);
  image.set(new TextEncoder().encode("MRPGCMAP"), 0);
  DRAW_LOAD_ENTRY_WORDS.forEach((word, index) => {
    view.setUint32(8 + index * 4, word, true);
  });
  DRAW_POINT_HELPER_WORDS.forEach((word, index) => {
    view.setUint32(0x40 + index * 4, word, true);
  });
  return image;
}

/**
 * 忙碌 helper：循环约 0x10000 次（约 13 万条 ARM 指令），用于验证启动阶段
 * 可使用独立预算，而进入帧循环后仍受帧预算限制。
 */
const BUSY_HELPER_WORDS = [
  0xe92d_4010, // push {r4, lr}
  0xe3a0_4010, // mov r4, #0x10
  0xe1a0_4604, // mov r4, r4, lsl #12 -> 0x10000
  0xe254_4001, // subs r4, r4, #1
  0x1aff_fffd, // bne loop
  0xe3a0_0000, // mov r0, #0
  0xe8bd_8010, // pop {r4, pc}
];

function buildBusyExtension(): Uint8Array {
  const image = new Uint8Array(DRAW_EXT_IMAGE_SIZE);
  const view = new DataView(image.buffer);
  image.set(new TextEncoder().encode("MRPGCMAP"), 0);
  DRAW_LOAD_ENTRY_WORDS.forEach((word, index) => {
    view.setUint32(8 + index * 4, word, true);
  });
  BUSY_HELPER_WORDS.forEach((word, index) => {
    view.setUint32(0x40 + index * 4, word, true);
  });
  return image;
}

/** 故障 helper：空指针解引用，用于验证真实扩展故障保留原始 PC / 寄存器现场。 */
const FAULT_HELPER_WORDS = [
  0xe92d_4010, // push {r4, lr}
  0xe3a0_0000, // mov r0, #0
  0xe590_0000, // ldr r0, [r0] -> UC_ERR_READ_UNMAPPED
  0xe8bd_8010, // pop {r4, pc}
];

function buildFaultExtension(): Uint8Array {
  const image = new Uint8Array(DRAW_EXT_IMAGE_SIZE);
  const view = new DataView(image.buffer);
  image.set(new TextEncoder().encode("MRPGCMAP"), 0);
  DRAW_LOAD_ENTRY_WORDS.forEach((word, index) => {
    view.setUint32(8 + index * 4, word, true);
  });
  FAULT_HELPER_WORDS.forEach((word, index) => {
    view.setUint32(0x40 + index * 4, word, true);
  });
  return image;
}

function bytesAsLuaString(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}

function startPackage(code: readonly number[], constants: readonly { type: "string"; value: string }[] = []): Uint8Array {
  return buildSyntheticPackage([
    {
      name: "start.mr",
      data: encodeLuaChunk({
        maxStackSize: 2,
        constants,
        code,
      }),
    },
  ]);
}

describe("MrpSession：Lua / 真实 ABI 路径", () => {
  it("存在 start.mr 且无 main.bin/main.ext 时选择 Lua 路径并进入 running", async () => {
    const packageBytes = startPackage([encodeABC("RETURN", 0, 1, 0)]);
    let now = 0;
    const session = await MrpSession.create({
      packageBytes,
      clock: { now: () => now },
      frameInstructionBudget: 100_000,
    });
    try {
      expect(session.state).toBe("ready");
      expect(session.modules).toEqual({ main: "start.mr", extensions: [] });
      session.start();
      expect(session.state).toBe("running");
      expect(session.exited).toBe(false);
      expect(session.diagnostics().lua).toMatchObject({
        main: "start.mr",
        extensions: [],
        extensionImageLoads: 0,
        extensionGuestCalls: 0,
      });
      now += 16;
      const frame = session.step(now);
      expect(frame.frame).toBe(1);
      expect(frame.deltaMs).toBe(16);
      expect(frame.fault).toBeUndefined();
      expect(session.diagnostics().lua?.vmInstructions).toBeGreaterThan(0);
    } finally {
      session.dispose();
    }
  });

  it("Lua 路径不创建空闲合成 runtime，帧缓冲与 VFS 由活动后端统一暴露", async () => {
    const packageBytes = startPackage([encodeABC("RETURN", 0, 1, 0)]);
    const vfs = new VirtualFileSystem();
    let polled = false;
    const inputSource = {
      poll() {
        if (polled) return [];
        polled = true;
        return [{ kind: "pointermove" as const, x: 1, y: 2 }];
      },
    };
    const session = await MrpSession.create({
      packageBytes,
      clock: { now: () => 0 },
      frameInstructionBudget: 100_000,
      vfs,
      inputSource,
    });
    try {
      expect(session.state).toBe("ready");
      expect(session.framebuffer.width).toBe(240);
      expect(session.framebuffer.height).toBe(320);
      expect(session.vfs).toBe(vfs);
      expect(() => session.bridge).toThrow(/合成 AbiBridge/);
      expect(() => session.runtime).toThrow(/合成 MrpRuntime/);
      expect(() => session.loader).toThrow(/合成 MrpModuleLoader/);
      expect(session.diagnostics().lua).toMatchObject({
        main: "start.mr",
        extensions: [],
      });
      session.start();
      expect(session.state).toBe("running");
      const frame = session.step(16);
      expect(frame.fault).toBeUndefined();
      expect(frame.inputs.map((entry) => entry.event)).toEqual([
        { kind: "pointermove", x: 1, y: 2 },
      ]);
      expect(frame.inputs[0]?.outcome).toBeNull();
      expect(session.framebuffer.getPixel(0, 0)).toBe(0);
    } finally {
      session.dispose();
    }
  });

  it("start.mr 调用 Exit 时进入 stopped，而不是 faulted", async () => {
    const packageBytes = startPackage(
      [
        encodeABx("GETGLOBAL", 0, 0),
        encodeABC("CALL", 0, 1, 1),
        encodeABC("RETURN", 0, 1, 0),
      ],
      [{ type: "string", value: "Exit" }],
    );
    const session = await MrpSession.create({
      packageBytes,
      clock: { now: () => 0 },
      frameInstructionBudget: 100_000,
    });
    try {
      session.start();
      expect(session.state).toBe("stopped");
      expect(session.exited).toBe(true);
      expect(session.exitCode).toBe(0);
      expect(session.fault).toBeUndefined();
    } finally {
      session.dispose();
    }
  });

  it("start.mr 的 Lua 错误会记录为会话故障", async () => {
    const packageBytes = startPackage(
      [
        encodeABx("GETGLOBAL", 0, 0),
        encodeABC("CALL", 0, 1, 1),
        encodeABC("RETURN", 0, 1, 0),
      ],
      [{ type: "string", value: "missingGlobal" }],
    );
    const session = await MrpSession.create({
      packageBytes,
      clock: { now: () => 0 },
      frameInstructionBudget: 100_000,
    });
    try {
      session.start();
      expect(session.state).toBe("faulted");
      expect(session.fault?.kind).toBe("guest-fault");
      expect(session.fault?.message.length).toBeGreaterThan(0);
      expect(session.diagnostics().fault).toBe(session.fault);
    } finally {
      session.dispose();
    }
  });


  it("真实 .ext 故障保留恢复寄存器前的 PC 与快照", async () => {
    const extension = buildFaultExtension();
    const startMr = encodeLuaChunk({
      maxStackSize: 5,
      constants: [
        { type: "string", value: "_strCom" },
        { type: "number", value: 800 },
        { type: "string", value: bytesAsLuaString(extension) },
        { type: "number", value: 0 },
        { type: "number", value: 801 },
        { type: "string", value: "start" },
        { type: "number", value: 1 },
      ],
      code: [
        encodeABx("GETGLOBAL", 0, 0),
        encodeABx("LOADK", 1, 1),
        encodeABx("LOADK", 2, 2),
        encodeABx("LOADK", 3, 3),
        encodeABC("CALL", 0, 4, 1),
        encodeABx("GETGLOBAL", 0, 0),
        encodeABx("LOADK", 1, 4),
        encodeABx("LOADK", 2, 5),
        encodeABx("LOADK", 3, 6),
        encodeABC("CALL", 0, 4, 1),
        encodeABC("RETURN", 0, 1, 0),
      ],
    });
    const packageBytes = buildSyntheticPackage([
      { name: "start.mr", data: startMr },
      { name: "fault.ext", data: extension },
    ]);
    const session = await MrpSession.create({
      packageBytes,
      clock: { now: () => 0 },
      frameInstructionBudget: 100_000,
    });
    try {
      session.start();
      expect(session.state).toBe("faulted");
      const fault = session.fault;
      expect(fault?.kind).toBe("guest-fault");
      // fault.ext 被分配到 CODE_START (0x100000)，helper 位于 +0x40，故障在 ldr。
      expect(fault?.pc).toBe(0x0010_0048);
      expect(fault?.snapshot.pc).toBe(0x0010_0048);
      expect(fault?.mode).toBe("arm");
    } finally {
      session.dispose();
    }
  });

  it("Lua 会话把真实图形显存与输入事件接入会话帧和 Web 帧缓冲", async () => {
    const extension = buildDrawExtension();
    const startMr = encodeLuaChunk({
      maxStackSize: 5,
      constants: [
        { type: "string", value: "_strCom" },
        { type: "number", value: 800 },
        { type: "string", value: bytesAsLuaString(extension) },
        { type: "number", value: 0 },
      ],
      code: [
        encodeABx("GETGLOBAL", 0, 0),
        encodeABx("LOADK", 1, 1),
        encodeABx("LOADK", 2, 2),
        encodeABx("LOADK", 3, 3),
        encodeABC("CALL", 0, 4, 1),
        encodeABC("RETURN", 0, 1, 0),
      ],
    });
    const packageBytes = buildSyntheticPackage([
      { name: "start.mr", data: startMr },
      { name: "draw.ext", data: extension },
    ]);
    let now = 0;
    const session = await MrpSession.create({
      packageBytes,
      clock: { now: () => now },
      frameInstructionBudget: 100_000,
      width: 240,
      height: 320,
    });
    try {
      session.start();
      expect(session.state).toBe("running");
      expect(session.modules).toEqual({
        main: "start.mr",
        extensions: ["draw.ext"],
      });
      expect(session.diagnostics().lua).toMatchObject({
        extensionImageLoads: 1,
      });
      expect(session.framebuffer.getPixel(10, 20)).toBe(0);

      now += 16;
      const idleFrame = session.step(now);
      expect(idleFrame.fault).toBeUndefined();
      expect(idleFrame.inputs).toEqual([]);
      expect(idleFrame.dirtyRegion).toBeUndefined();

      session.enqueueInput(
        { kind: "keydown", code: 112 },
        { kind: "keyup", code: 112 },
      );
      now += 16;
      const inputFrame = session.step(now);
      expect(inputFrame.fault).toBeUndefined();
      expect(inputFrame.inputs).toHaveLength(2);
      expect(inputFrame.inputs[0]?.outcome).toEqual({
        status: "completed",
        result: 17,
      });
      expect(inputFrame.inputs[1]?.outcome).toEqual({
        status: "completed",
        result: 17,
      });
      expect(inputFrame.dirtyRegion).toMatchObject({
        x: 10,
        y: 20,
        width: 1,
        height: 1,
      });
      expect(session.framebuffer.getPixel(10, 20)).toBe(0xf800);
    } finally {
      session.dispose();
    }
  });

  it("启动阶段使用独立预算，进入帧循环后恢复帧预算", async () => {
    const extension = buildBusyExtension();
    const startMr = encodeLuaChunk({
      maxStackSize: 5,
      constants: [
        { type: "string", value: "_strCom" },
        { type: "number", value: 800 },
        { type: "string", value: bytesAsLuaString(extension) },
        { type: "number", value: 0 },
        { type: "number", value: 801 },
        { type: "string", value: "start" },
        { type: "number", value: 1 },
      ],
      code: [
        encodeABx("GETGLOBAL", 0, 0),
        encodeABx("LOADK", 1, 1),
        encodeABx("LOADK", 2, 2),
        encodeABx("LOADK", 3, 3),
        encodeABC("CALL", 0, 4, 1),
        encodeABx("GETGLOBAL", 0, 0),
        encodeABx("LOADK", 1, 4),
        encodeABx("LOADK", 2, 5),
        encodeABx("LOADK", 3, 6),
        encodeABC("CALL", 0, 4, 1),
        encodeABC("RETURN", 0, 1, 0),
      ],
    });
    const packageBytes = buildSyntheticPackage([
      { name: "start.mr", data: startMr },
      { name: "busy.ext", data: extension },
    ]);
    let now = 0;
    const session = await MrpSession.create({
      packageBytes,
      clock: { now: () => now },
      frameInstructionBudget: 100_000,
      startupInstructionBudget: 500_000,
    });
    try {
      session.start();
      expect(session.state).toBe("running");
      expect(session.fault).toBeUndefined();
      expect(session.diagnostics().lua?.extensionGuestCalls).toBeGreaterThan(0);

      // 帧循环中再次进入同一 helper，此时应受 100,000 帧预算限制。
      session.enqueueInput(
        { kind: "keydown", code: 112 },
        { kind: "keyup", code: 112 },
      );
      now += 16;
      const frame = session.step(now);
      expect(frame.fault?.kind).toBe("budget");
      expect(frame.budgetExceeded).toBe(true);
      expect(session.state).toBe("faulted");
    } finally {
      session.dispose();
    }
  });

  it("Lua 会话的真实文件槽写入会话 VFS 并持久化到沙盒存储", async () => {
    const extension = buildFileAccessExtension(FILE_WRITE_HELPER_WORDS);
    const startMr = encodeLuaChunk({
      maxStackSize: 5,
      constants: [
        { type: "string", value: "_strCom" },
        { type: "number", value: 800 },
        { type: "string", value: bytesAsLuaString(extension) },
        { type: "number", value: 0 },
        { type: "number", value: 801 },
        { type: "string", value: "slot1.dat\0" },
        { type: "number", value: 1204 },
      ],
      code: [
        encodeABx("GETGLOBAL", 0, 0),
        encodeABx("LOADK", 1, 1),
        encodeABx("LOADK", 2, 2),
        encodeABx("LOADK", 3, 3),
        encodeABC("CALL", 0, 4, 1),
        encodeABx("GETGLOBAL", 0, 0),
        encodeABx("LOADK", 1, 4),
        encodeABx("LOADK", 2, 5),
        encodeABx("LOADK", 3, 6),
        encodeABC("CALL", 0, 4, 1),
        encodeABC("RETURN", 0, 1, 0),
      ],
    });
    const packageBytes = buildSyntheticPackage([
      { name: "start.mr", data: startMr },
      { name: "write.ext", data: extension },
    ]);
    const storage = new MemoryStorage();
    const vfs = new VirtualFileSystem({ storage });
    const session = await MrpSession.create({
      packageBytes,
      clock: { now: () => 0 },
      frameInstructionBudget: 100_000,
      vfs,
    });
    try {
      session.start();
      expect(session.state).toBe("running");
      expect(session.fault).toBeUndefined();
      expect(session.vfs).toBe(vfs);
      const expected = new TextEncoder().encode("hello");
      expect(vfs.readFile("/saves/slot1.dat")).toEqual(expected);
      expect(storage.files.get("/saves/slot1.dat")).toEqual(expected);
    } finally {
      session.dispose();
    }

    // 同一份沙盒存储重建 VFS 后仍能读到文件，等价于下次会话加载存档。
    const nextVfs = new VirtualFileSystem({ storage });
    expect(nextVfs.readFile("/saves/slot1.dat")).toEqual(
      new TextEncoder().encode("hello"),
    );
  });
});
