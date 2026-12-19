/**
 * MRP 模拟器 —— 帧率限制辅助测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { FRAME_RATE_CAPS, shouldTickFrame } from "../src/loop.ts";

describe("帧率限制", () => {
  it("首帧与 cap=0 不限帧；按间隔限帧", () => {
    expect(FRAME_RATE_CAPS).toEqual([15, 30, 60, 0]);
    expect(shouldTickFrame(undefined, 100, 60)).toBe(true);
    expect(shouldTickFrame(undefined, 100, 0)).toBe(true);
    expect(shouldTickFrame(0, 10, 0)).toBe(true);
    expect(shouldTickFrame(0, 16, 60)).toBe(true); // 16.67 留 1ms 容差
    expect(shouldTickFrame(0, 15, 60)).toBe(false);
    expect(shouldTickFrame(0, 33, 30)).toBe(true);
    expect(shouldTickFrame(0, 32, 30)).toBe(false);
    expect(shouldTickFrame(100, 50, 60)).toBe(true); // 时间戳回退
    expect(shouldTickFrame(0, Number.NaN, 60)).toBe(false);
    expect(shouldTickFrame(0, 70, 15)).toBe(true);
    expect(shouldTickFrame(0, 60, 15)).toBe(false);
  });
});
