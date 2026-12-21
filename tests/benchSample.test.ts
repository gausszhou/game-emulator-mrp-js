/**
 * MRP 模拟器 —— 性能基线合成样本（tests/fixtures/bench.mrp）验证。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MrpSession, type Clock } from "../packages/mrp/src/index.ts";

const benchPath = join(import.meta.dirname, "fixtures", "bench.mrp");

class FakeClock implements Clock {
  now(): number {
    return 0;
  }
}

describe("性能基线样本 bench.mrp", () => {
  it("16ms 周期定时器每帧绘制 12 条横条并产生对应 API 统计", async () => {
    const session = await MrpSession.create({
      packageBytes: new Uint8Array(readFileSync(benchPath)),
      clock: new FakeClock(),
      frameInstructionBudget: 200_000,
    });
    try {
      session.start();
      expect(session.state).toBe("running");
      expect(session.loader.main?.name).toBe("main.bin");
      expect(session.diagnostics().timersPending).toBe(1);
      expect(session.runtime.framebuffer.getPixel(10, 0)).toBe(0);

      const first = session.step(16.67);
      expect(first.timers).toHaveLength(1);
      expect(first.timers[0]!.outcome).toEqual({
        status: "completed",
        result: 0,
      });
      expect(first.dirtyRegion).toEqual({
        x: 0,
        y: 0,
        width: 240,
        height: 90,
      });
      expect(session.runtime.framebuffer.getPixel(10, 0)).toBe(0xf800);
      expect(session.runtime.framebuffer.getPixel(10, 1)).toBe(0xf800);
      expect(session.runtime.framebuffer.getPixel(10, 2)).toBe(0);
      expect(session.runtime.framebuffer.getPixel(10, 8)).toBe(0xffe0);
      expect(session.runtime.framebuffer.getPixel(10, 88)).toBe(0x0010);
      const trace = session.diagnostics().apiTrace;
      expect(trace.unknownCalls).toBe(0);
      expect(
        trace.usage.find((entry) => entry.name === "mr_fillRect")?.calls,
      ).toBe(12);
      expect(
        trace.usage.find((entry) => entry.name === "mr_timerAdd")?.calls,
      ).toBe(1);

      const second = session.step(33.34);
      expect(second.timers).toHaveLength(1);
      expect(second.frame).toBe(2);
      expect(
        session
          .diagnostics()
          .apiTrace.usage.find((entry) => entry.name === "mr_fillRect")?.calls,
      ).toBe(24);
      expect(
        session.diagnostics().apiTrace.usage.find(
          (entry) => entry.name === "mr_timerAdd",
        )?.calls,
      ).toBe(1);
    } finally {
      session.dispose();
    }
  });
});
