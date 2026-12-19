/**
 * MRP 模拟器 —— 性能基线统计辅助（纯函数）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

export interface TimingSummary {
  readonly count: number;
  readonly totalMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(fraction * sorted.length) - 1),
  );
  return sorted[index]!;
}

/**
 * 汇总一组毫秒耗时样本（最近秩百分位）。
 *
 * 空样本返回全 0；负数 / 非有限值被过滤（不参与统计）。
 */
export function summarizeTimings(samples: readonly number[]): TimingSummary {
  const values = samples.filter(
    (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
  if (values.length === 0) {
    return {
      count: 0,
      totalMs: 0,
      minMs: 0,
      maxMs: 0,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
    };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const totalMs = sorted.reduce((sum, value) => sum + value, 0);
  return {
    count: sorted.length,
    totalMs,
    minMs: sorted[0]!,
    maxMs: sorted[sorted.length - 1]!,
    meanMs: totalMs / sorted.length,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
  };
}
