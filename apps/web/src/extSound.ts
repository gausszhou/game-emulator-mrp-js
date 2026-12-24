/**
 * MRP 模拟器 —— 真实 `.ext` 整段声音类型（`mr_playSound` 的 `type`）判定。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 枚举按仓库内只读参考桥接 `.tmp/resources_ref/vmrp-extracted/bridge.c`
 * （`MIDI/WAV/MP3/AMR/PCM` = 0..4）定义，见 ADR-0026。该参考与
 * `mrc_mrc_base.h` 的 `MR_SOUND_TYPE`（PCM=3、M4A=4、AMR=5）不一致，
 * 仓库已接入的桥接是前者，故跟随前者。
 *
 * 播放能力判定放在这里而不是 `audioOutput.ts` / `sessionHost.ts` 各自硬编码：
 * 主线程（`WebAudioSink`）与 Worker（端口假成功会误伤 Guest）必须用同一条规则。
 */

/** MIDI（SMF）整段声音；Web 宿主自行合成，见 ADR-0027。 */
export const EXT_SOUND_MIDI = 0;
/** WAV 整段声音。 */
export const EXT_SOUND_WAV = 1;
/** MP3 整段声音。 */
export const EXT_SOUND_MP3 = 2;
/** 8 kHz / 16 位 / 小端 / 单声道 PCM 整段声音。 */
export const EXT_SOUND_PCM = 4;

/**
 * 该类型能否被宿主播放。
 *
 * MIDI(0) 由宿主侧 SMF 合成器渲染（ADR-0027）后走整段通道；WAV / MP3 交给
 * `decodeAudioData`；PCM 按 8 kHz 单声道同步建缓冲。AMR(3) 与未知类型没有可用
 * 解码器，同步返回 `MR_FAILED`。
 */
export function isExtSoundPlayable(type: number): boolean {
  return (
    type === EXT_SOUND_MIDI ||
    type === EXT_SOUND_WAV ||
    type === EXT_SOUND_MP3 ||
    type === EXT_SOUND_PCM
  );
}
