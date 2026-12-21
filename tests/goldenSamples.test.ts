/**
 * MRP 模拟器 —— 合成样本 golden 测试（帧缓冲 / 事件 / 调用计数快照）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 样本内容与生成脚本均已提交（`tests/fixtures/*.mrp`、
 * `apps/web/public/samples/hello.mrp`）；哈希使用 RGB565 帧缓冲原始字节
 * （`framebuffer.snapshotBytes()`，小端）。
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MrpSession, type Clock } from "../packages/mrp/src/index.ts";

const root = join(import.meta.dirname, "..");
const clock: Clock = { now: () => 0 };

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("合成样本 golden", () => {
  it("hello.mrp：初始绘制 + Enter 高亮 + Escape 退出后的帧缓冲与事件序列", async () => {
    const session = await MrpSession.create({
      packageBytes: new Uint8Array(
        readFileSync(join(root, "apps", "web", "public", "samples", "hello.mrp")),
      ),
      clock,
      frameInstructionBudget: 200_000,
    });
    try {
      session.start();
      expect(session.state).toBe("running");
      expect(sha256(session.runtime.framebuffer.snapshotBytes())).toBe(
        "14a1f7b3c7a4f7cda76976139d9cb857453a438835d072b19d579139c7a7b5b0",
      );
      session.enqueueInput({ kind: "keydown", code: 13 });
      const frame1 = session.step(10);
      expect(frame1.dirtyRegion).toEqual({
        x: 20,
        y: 140,
        width: 80,
        height: 20,
      });
      expect(frame1.inputs.map((entry) => entry.event)).toEqual([
        { kind: "keydown", code: 13 },
      ]);
      expect(sha256(session.runtime.framebuffer.snapshotBytes())).toBe(
        "339eb540be6184da012f05da6b51bef7edae7acbd6818e27a461bc773b5f4cb4",
      );
      session.enqueueInput({ kind: "keydown", code: 27 });
      const frame2 = session.step(20);
      expect(frame2.dirtyRegion).toEqual({
        x: 20,
        y: 140,
        width: 80,
        height: 20,
      });
      expect(session.state).toBe("stopped");
      expect(session.exitCode).toBe(0);
      expect(session.frameCount).toBe(2);
      expect(session.diagnostics().apiTrace.totalCalls).toBe(8);
      expect(sha256(session.runtime.framebuffer.snapshotBytes())).toBe(
        "339eb540be6184da012f05da6b51bef7edae7acbd6818e27a461bc773b5f4cb4",
      );
    } finally {
      session.dispose();
    }
  });

  it("bench.mrp：两帧定时器绘制后的帧缓冲与 API 计数 golden", async () => {
    const session = await MrpSession.create({
      packageBytes: new Uint8Array(
        readFileSync(join(root, "tests", "fixtures", "bench.mrp")),
      ),
      clock,
      frameInstructionBudget: 200_000,
    });
    try {
      session.start();
      session.step(16.67);
      const frame = session.step(33.34);
      expect(frame.frame).toBe(2);
      expect(frame.dirtyRegion).toEqual({ x: 0, y: 0, width: 240, height: 90 });
      expect(session.frameCount).toBe(2);
      expect(session.diagnostics().apiTrace.totalCalls).toBe(25);
      expect(sha256(session.runtime.framebuffer.snapshotBytes())).toBe(
        "1f110337881c52001bc8ee8a93723d96491348d9e264bcbeb49328b820fb643a",
      );
    } finally {
      session.dispose();
    }
  });
});
