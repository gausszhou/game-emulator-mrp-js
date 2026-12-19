/**
 * MRP 模拟器 —— `mrp-audio-processor.js` 的类型声明。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

export interface MrpAudioStats {
  readonly queuedFrames: number;
  readonly playedFrames: number;
  readonly underrunFrames: number;
  readonly overrunChunks: number;
  readonly overrunFrames: number;
  readonly maxFrames: number;
}

export class MrpAudioQueue {
  readonly maxFrames: number;
  queuedFrames: number;
  playedFrames: number;
  underrunFrames: number;
  overrunChunks: number;
  overrunFrames: number;
  constructor(maxFrames?: number);
  push(channels: readonly Float32Array[]): boolean;
  pull(frameCount: number, channelCount?: number): Float32Array[];
  clear(): void;
  stats(): MrpAudioStats;
}
