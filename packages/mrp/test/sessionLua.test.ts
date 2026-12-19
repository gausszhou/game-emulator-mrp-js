/**
 * MRP 模拟器 —— `MrpSession` 的 Lua 启动脚本路径测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { MrpSession } from "../src/index.ts";
import { encodeABC, encodeABx, encodeLuaChunk } from "./lua/chunkBuilder.ts";
import { buildSyntheticPackage } from "./pkg.ts";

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
});
