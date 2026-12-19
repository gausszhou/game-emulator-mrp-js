/**
 * MRP 模拟器 —— 平台端口：音频输出。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 核心包通过本接口把 PCM 采样交给宿主（浏览器由 Web Audio 实现）。
 * 所有方法都应非阻塞；核心只负责语义与环形缓冲。
 */

export interface AudioFormat {
  /** 采样率（Hz），例如 8000 / 16000 / 44100。 */
  readonly sampleRate: number;
  /** 声道数（1 = 单声道，2 = 立体声交错）。 */
  readonly channels: number;
}

export interface AudioSink {
  /** 接收一段有符号 16 位 PCM 采样（宿主侧可再缓冲 / 重采样）。 */
  play(samples: Int16Array, format: AudioFormat): void;
  /** 停止当前播放并清空宿主缓冲。 */
  stop(): void;
  /** 设置音量，范围 [0, 1]。 */
  setVolume(volume: number): void;
}
