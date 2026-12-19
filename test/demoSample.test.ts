/**
 * MRP 模拟器 —— 浏览器演示样本（apps/web/public/samples/hello.mrp）无头验证。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 与 `apps/web` 浏览器验收使用同一个提交进仓库的合成样本，验证：
 * 载入 → 初始绘制 → 按键事件触发绘制 → 返回键退出。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MrpSession, type Clock } from "../packages/mrp/src/index.ts";

const samplePath = join(
  import.meta.dirname,
  "..",
  "apps",
  "web",
  "public",
  "samples",
  "hello.mrp",
);

class FakeClock implements Clock {
  value = 0;
  now(): number {
    return this.value;
  }
}

describe("浏览器演示样本 hello.mrp", () => {
  it("初始绘制、Enter 按键高亮与 Escape 退出均按合成约定工作", async () => {
    const packageBytes = new Uint8Array(readFileSync(samplePath));
    const session = await MrpSession.create({
      packageBytes,
      clock: new FakeClock(),
      frameInstructionBudget: 200_000,
    });
    try {
      expect(session.loader.main?.name).toBe("main.bin");
      expect(session.loader.extensions).toEqual([]);
      session.start();
      expect(session.state).toBe("running");

      const fb = session.runtime.framebuffer;
      expect(fb.width).toBe(240);
      expect(fb.height).toBe(320);
      expect(fb.getPixel(0, 0)).toBe(0x001f); // 蓝色背景
      expect(fb.getPixel(25, 25)).toBe(0xf800); // 左上红色块
      expect(fb.getPixel(135, 25)).toBe(0x07e0); // 右上绿色块
      expect(fb.getPixel(20, 100)).toBe(0xffff); // 白色边框左上角
      expect(fb.getPixel(209, 219)).toBe(0xffff); // 白色边框右下角
      expect(fb.getPixel(100, 110)).toBe(0x001f); // 边框内部背景
      expect(fb.getPixel(50, 150)).toBe(0x001f); // 黄色块尚未出现

      // 非 KEY_DOWN 事件（pointerdown）不触发高亮
      session.enqueueInput({ kind: "pointerdown", x: 50, y: 150 });
      const pointerFrame = session.step(5);
      expect(pointerFrame.dirtyRegion).toBeUndefined();
      expect(fb.getPixel(50, 150)).toBe(0x001f);

      // keydown Enter（13）：事件回调绘制黄色高亮块
      session.enqueueInput({ kind: "keydown", code: 13 });
      const keyFrame = session.step(10);
      expect(keyFrame.fault).toBeUndefined();
      expect(keyFrame.dirtyRegion).toEqual({ x: 20, y: 140, width: 80, height: 20 });
      expect(keyFrame.inputs).toHaveLength(1);
      expect(keyFrame.inputs[0]!.event).toEqual({
        kind: "keydown",
        code: 13,
      });
      expect(keyFrame.inputs[0]!.outcome).toEqual({
        status: "completed",
        result: 0, // 回调内 fillRect 返回 0，最终 R0 为 0
      });
      expect(fb.getPixel(25, 145)).toBe(0xffe0);
      expect(fb.getPixel(99, 159)).toBe(0xffe0);
      expect(fb.getPixel(100, 160)).toBe(0x001f);

      // keydown Escape（27）：回调高亮后调用 mr_exit(0) → 会话 stopped
      session.enqueueInput({ kind: "keydown", code: 27 });
      const exitFrame = session.step(20);
      expect(exitFrame.fault).toBeUndefined();
      expect(exitFrame.dirtyRegion).toEqual({ x: 20, y: 140, width: 80, height: 20 });
      expect(session.state).toBe("stopped");
      expect(session.exited).toBe(true);
      expect(session.exitCode).toBe(0);
      expect(session.bridge.recentCalls.at(-1)).toMatchObject({
        name: "mr_exit",
        result: 0,
      });
      expect(fb.getPixel(25, 145)).toBe(0xffe0);
      expect(session.frameCount).toBe(3);
      const trace = session.diagnostics().apiTrace;
      expect(trace.unknownCalls).toBe(0);
      expect(trace.failedCalls).toBe(0);
      expect(trace.usage.map((entry) => entry.name)).toEqual(
        expect.arrayContaining(["mr_clearScreen", "mr_eventRegister", "mr_fillRect", "mr_exit"]),
      );
    } finally {
      session.dispose();
    }
  });
});
