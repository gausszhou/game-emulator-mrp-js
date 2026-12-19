/**
 * MRP 模拟器 —— 性能基线统计辅助测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { summarizeTimings } from "../src/index.ts";

describe("summarizeTimings", () => {
  it("统计 count / 总和 / 最小最大 / 均值与最近秩百分位", () => {
    const summary = summarizeTimings([1, 2, 3, 4, 100]);
    expect(summary).toEqual({
      count: 5,
      totalMs: 110,
      minMs: 1,
      maxMs: 100,
      meanMs: 22,
      p50Ms: 3,
      p95Ms: 100,
      p99Ms: 100,
    });
    expect(summarizeTimings([5])).toMatchObject({
      count: 1,
      p50Ms: 5,
      p95Ms: 5,
      p99Ms: 5,
    });
    expect(summarizeTimings([2, 1, 3])).toMatchObject({
      count: 3,
      p50Ms: 2,
      totalMs: 6,
    });
    // 过滤负数 / NaN / Infinity
    expect(summarizeTimings([1, Number.NaN, -1, Number.POSITIVE_INFINITY, 3])).toMatchObject({
      count: 2,
      totalMs: 4,
      minMs: 1,
      maxMs: 3,
      meanMs: 2,
    });
    expect(summarizeTimings([])).toEqual({
      count: 0,
      totalMs: 0,
      minMs: 0,
      maxMs: 0,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
    });
  });
});
