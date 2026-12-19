/**
 * MRP 模拟器 —— 主循环帧率限制辅助。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

/** 可选帧率上限（0 表示跟随 rAF 不额外限制）。 */
export const FRAME_RATE_CAPS = [15, 30, 60, 0] as const;
export type FrameRateCap = (typeof FRAME_RATE_CAPS)[number];

/**
 * 根据帧率上限判断是否应在本 rAF 时间戳发送一次模拟步进。
 *
 * `lastTickAt === undefined`（首帧）总是允许；`capFps === 0` 不限制。
 */
export function shouldTickFrame(
  lastTickAt: number | undefined,
  timestamp: number,
  capFps: number,
): boolean {
  if (!Number.isFinite(timestamp)) return false;
  if (capFps <= 0) return true;
  if (lastTickAt === undefined) return true;
  if (timestamp < lastTickAt) return true; // 时间戳回退（例如页面恢复）时允许
  // 留 1ms 容差，兼容 rAF 常见的 16.6ms 抖动
  return timestamp - lastTickAt >= 1000 / capFps - 1;
}
