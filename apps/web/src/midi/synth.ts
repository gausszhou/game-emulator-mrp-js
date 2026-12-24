/**
 * MRP 模拟器 —— 离线 MIDI 合成（SMF 乐谱 → Float32 声道）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 真实功能机 MRP 的音乐全部以 SMF（`mr_playSound(MR_SOUND_MIDI, ...)`）下发，
 * 浏览器没有通用 MIDI 合成器，`decodeAudioData` 也不认 SMF。因此整段通道在
 * Web 宿主侧自行渲染：本文件把 `MidiScore` 合成成可直接交给
 * `AudioBufferSourceNode` 的 Float32 声道（见 ADR-0027）。
 *
 * 设计取舍（保持确定性、可测试、有界）：
 *   - **加法合成 + 波表**：按 GM 音色族选一组谐波幅度，预先算出 2048 点波表，
 *     逐音符查表并线性插值；不依赖任何宿主特性，Node 下可精确断言；
 *   - **确定性**：不使用随机数，同一乐谱任何时候渲染结果完全一致；
 *   - **有界**：渲染时长、复音数、输出帧数都有上限，避免恶意 / 超长样本撑爆内存；
 *     超限丢弃计入 `droppedByPolyphony`，不抛异常中断播放；
 *   - **不做混响 / 滤波 / 弯音**：功能机音源本身极简，这些特性对可听度贡献小，
 *     却会显著增加复杂度与不可测性（见 ADR-0027「被否决的备选」）。
 */

import { compareNotesByTime } from "./smf.ts";
import type { MidiNoteSpan, MidiScore } from "./smf.ts";

/** 合成器默认采样率；宿主会用 `AudioContext.sampleRate` 覆盖。 */
const DEFAULT_SAMPLE_RATE = 44_100;
/**
 * 默认最长渲染秒数（防止超长 / 恶意文件占用巨量内存）。
 *
 * 实测真实样本的音乐长度最长约 41 秒（PvZ 的第二个 MIDI），所以上限取 60 秒：
 * 低于 30 秒会把整曲从中间截断、循环听起来突兀。60 秒对应约 270 ms 渲染耗时
 * （见 ADR-0027），是单次卡顿的上限。
 */
const DEFAULT_MAX_SECONDS = 60;
/** 默认最大同时发声数。 */
const DEFAULT_MAX_VOICES = 32;
/** 默认总增益（留出余量避免削波）。 */
const DEFAULT_GAIN = 0.6;
/** 波表长度（2 的幂，便于用位掩码取模）。 */
const WAVETABLE_SIZE = 2048;
const WAVETABLE_MASK = WAVETABLE_SIZE - 1;

/** 音符包络的时间常数（秒）；短音符会按比例压缩。 */
const ATTACK_SECONDS = 0.012;
const DECAY_SECONDS = 0.08;
const RELEASE_SECONDS = 0.06;
const SUSTAIN_LEVEL = 0.72;

export interface MidiRenderOptions {
  /** 输出采样率，默认 44100。 */
  readonly sampleRate?: number;
  /** 最长渲染秒数，默认 60；超出部分截断。 */
  readonly maxSeconds?: number;
  /** 最大同时发声数，默认 32；超出丢弃新音符。 */
  readonly maxVoices?: number;
  /** 总增益（线性），默认 0.6。 */
  readonly gain?: number;
}

export interface MidiRenderResult {
  readonly sampleRate: number;
  readonly frames: number;
  /** 两条声道（左 / 右），长度均为 `frames`。 */
  readonly channels: readonly Float32Array[];
  readonly durationSeconds: number;
  /** 是否因 `maxSeconds` 截断。 */
  readonly truncated: boolean;
  /** 实际参与渲染的音符数。 */
  readonly renderedNotes: number;
  /** 因复音上限被丢弃的音符数。 */
  readonly droppedByPolyphony: number;
}

/**
 * 谐波幅度表（相对基频的倍数，索引 0 为基频）。
 *
 * 分组刻意做得很粗：功能机音源只有很窄的音色空间，听众能分辨的是「像钢琴 /
 * 像弦乐 / 像方波」，不是具体 GM 音色号。
 */
const TIMBRES: readonly (readonly number[])[] = [
  // 0 键盘 / 钢琴：基频 + 少量二次、三次谐波，接近三角波
  [1, 0.35, 0.12, 0.05],
  // 1 打击类（电颤琴 / 马林巴）：高次谐波突出
  [1, 0.05, 0.3, 0.02, 0.15],
  // 2 风琴：奇次谐波为主
  [1, 0.6, 0.05, 0.3, 0.02, 0.18],
  // 3 吉他 / 贝斯：锯齿感
  [1, 0.5, 0.33, 0.25, 0.2, 0.16],
  // 4 弦乐 / 合奏：谐波丰富但高次衰减快
  [1, 0.45, 0.28, 0.16, 0.1, 0.06, 0.04],
  // 5 铜管：接近方波
  [1, 0.7, 0.15, 0.4, 0.05, 0.2, 0.03, 0.12],
  // 6 簧管 / 管乐：略窄
  [1, 0.3, 0.22, 0.08, 0.06],
  // 7 合成主音 / 铺底：方波
  [1, 0.55, 0.1, 0.35, 0.08, 0.22],
];

/**
 * GM 音色号（0–127）→ 谐波组：按 GM 的 16 个音色族（每族 8 个音色）粗映射。
 *
 * 族序：钢琴 / 色彩打击 / 风琴 / 吉他 / 贝斯 / 弦乐 / 合奏 / 铜管 /
 * 簧管 / 管乐 / 合成主音 / 合成铺底 / 合成效果 / 民族 / 打击 / 音效。
 */
const TIMBRE_BY_FAMILY: readonly number[] = [
  0, // 钢琴
  1, // 色彩打击
  2, // 风琴
  3, // 吉他
  3, // 贝斯（跟吉他同族，低频听感接近）
  4, // 弦乐
  4, // 合奏
  5, // 铜管
  6, // 簧管
  6, // 管乐
  7, // 合成主音
  7, // 合成铺底
  1, // 合成效果（偏清脆）
  3, // 民族乐器
  1, // 打击（有音高的那部分）
  7, // 音效
];

function timbreFor(program: number): readonly number[] {
  if (!Number.isFinite(program) || program < 0) return TIMBRES[0]!;
  const family = Math.min(15, Math.floor(program / 8));
  return TIMBRES[TIMBRE_BY_FAMILY[family] ?? 0]!;
}

/** 波表缓存：同一组谐波只算一次。 */
const wavetableCache = new Map<string, Float32Array>();

function wavetableFor(harmonics: readonly number[]): Float32Array {
  const key = harmonics.join(",");
  const cached = wavetableCache.get(key);
  if (cached !== undefined) return cached;
  let sum = 0;
  for (const amplitude of harmonics) sum += Math.abs(amplitude);
  const normalise = sum > 0 ? 1 / sum : 0;
  const table = new Float32Array(WAVETABLE_SIZE);
  for (let index = 0; index < WAVETABLE_SIZE; index += 1) {
    const phase = (index / WAVETABLE_SIZE) * Math.PI * 2;
    let value = 0;
    for (let harmonic = 0; harmonic < harmonics.length; harmonic += 1) {
      value += (harmonics[harmonic] ?? 0) * Math.sin(phase * (harmonic + 1));
    }
    table[index] = value * normalise;
  }
  wavetableCache.set(key, table);
  return table;
}

/** MIDI 音符号 → 频率（A4 = 69 = 440 Hz）。 */
export function midiNoteToFrequency(note: number): number {
  return 440 * 2 ** ((note - 69) / 12);
}

function clampFinite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * 把乐谱渲染为两条 Float32 声道。
 *
 * 返回的声道已按 `gain` 归一化，可直接写入 `AudioBuffer`。空乐谱返回零帧结果，
 * 由调用方决定是否当作「无可播放内容」。
 */
export function renderMidiScore(
  score: MidiScore,
  options: MidiRenderOptions = {},
): MidiRenderResult {
  const sampleRate = Math.max(
    1,
    Math.floor(clampFinite(options.sampleRate ?? DEFAULT_SAMPLE_RATE, DEFAULT_SAMPLE_RATE)),
  );
  const maxSeconds = Math.max(
    0,
    clampFinite(options.maxSeconds ?? DEFAULT_MAX_SECONDS, DEFAULT_MAX_SECONDS),
  );
  const maxVoices = Math.max(
    1,
    Math.floor(clampFinite(options.maxVoices ?? DEFAULT_MAX_VOICES, DEFAULT_MAX_VOICES)),
  );
  const gain = Math.max(0, clampFinite(options.gain ?? DEFAULT_GAIN, DEFAULT_GAIN));

  const scoreSeconds = Math.max(0, score.limitedSeconds);
  const seconds = Math.min(scoreSeconds, maxSeconds);
  const truncated = score.truncated || seconds < score.durationSeconds;
  const frames = Math.floor(seconds * sampleRate);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  if (frames === 0) {
    return {
      sampleRate,
      frames: 0,
      channels: [left, right],
      durationSeconds: 0,
      truncated,
      renderedNotes: 0,
      droppedByPolyphony: 0,
    };
  }

  // 包络的分段长度与声像都按采样率一次性算好，逐音符只做区间裁剪。
  const envelope: EnvelopeFrames = {
    attack: Math.max(1, Math.floor(ATTACK_SECONDS * sampleRate)),
    decay: Math.max(1, Math.floor(DECAY_SECONDS * sampleRate)),
    release: Math.max(1, Math.floor(RELEASE_SECONDS * sampleRate)),
  };

  // 按起始时间排序（parse 阶段已排好，这里再保证一次，防调用方自造乐谱）。
  const notes = [...score.notes].sort(compareNotesByTime);

  // 复音控制：记录仍在发声的音符结束帧，超出上限就丢弃新音符。
  const soundingEnds: number[] = [];
  let renderedNotes = 0;
  let droppedByPolyphony = 0;

  for (const note of notes) {
    const startFrame = Math.max(0, Math.round(note.startSeconds * sampleRate));
    if (startFrame >= frames) break;
    const rawEnd = Math.round(note.endSeconds * sampleRate);
    const endFrame = Math.min(frames, Math.max(startFrame + 1, rawEnd));
    if (endFrame <= startFrame) continue;

    // 释放掉已经结束的发声，腾出复音额度。
    for (let index = soundingEnds.length - 1; index >= 0; index -= 1) {
      if ((soundingEnds[index] ?? 0) <= startFrame) soundingEnds.splice(index, 1);
    }
    if (soundingEnds.length >= maxVoices) {
      droppedByPolyphony += 1;
      continue;
    }
    soundingEnds.push(endFrame);

    renderNote(note, { left, right }, sampleRate, startFrame, endFrame, envelope, gain);
    renderedNotes += 1;
  }

  // 简单峰值保护：整体缩放而不是硬截断，避免爆音。
  let peak = 0;
  for (let index = 0; index < frames; index += 1) {
    const magnitude = Math.max(Math.abs(left[index] ?? 0), Math.abs(right[index] ?? 0));
    if (magnitude > peak) peak = magnitude;
  }
  if (peak > 1) {
    const scale = 1 / peak;
    for (let index = 0; index < frames; index += 1) {
      left[index] = (left[index] ?? 0) * scale;
      right[index] = (right[index] ?? 0) * scale;
    }
  }

  return {
    sampleRate,
    frames,
    channels: [left, right],
    durationSeconds: frames / sampleRate,
    truncated,
    renderedNotes,
    droppedByPolyphony,
  };
}

/** 包络（ADSR）三段的采样帧数，按采样率一次算好供全部音符复用。 */
interface EnvelopeFrames {
  readonly attack: number;
  readonly decay: number;
  readonly release: number;
}

/** 一对立体声声道的写入目标（原地累加）。 */
interface StereoBuffer {
  readonly left: Float32Array;
  readonly right: Float32Array;
}

/** 渲染单个音符并叠加进两条声道。 */
function renderNote(
  note: MidiNoteSpan,
  buffer: StereoBuffer,
  sampleRate: number,
  startFrame: number,
  endFrame: number,
  envelopeFrames: EnvelopeFrames,
  gain: number,
): void {
  const { left, right } = buffer;
  const table = wavetableFor(timbreFor(note.program));
  const frequency = midiNoteToFrequency(note.note);
  const increment = (frequency * WAVETABLE_SIZE) / sampleRate;
  const velocityGain = Math.max(0, Math.min(127, note.velocity)) / 127;
  const channelGain = Math.max(0, Math.min(127, note.volume)) / 127;
  const amplitude = velocityGain * channelGain * gain;
  if (amplitude <= 0) return;

  // 等功率声像（64 为居中）。
  const pan = Math.max(0, Math.min(127, note.pan)) / 127;
  const panAngle = (pan * Math.PI) / 2;
  const leftGain = Math.cos(panAngle) * amplitude;
  const rightGain = Math.sin(panAngle) * amplitude;

  const total = endFrame - startFrame;
  const attack = Math.min(envelopeFrames.attack, Math.floor(total * 0.2) || 1);
  const decay = Math.min(envelopeFrames.decay, Math.floor(total * 0.2) || 1);
  const release = Math.min(envelopeFrames.release, Math.floor(total * 0.3) || 1);

  let phase = 0;
  for (let offset = 0; offset < total; offset += 1) {
    const frame = startFrame + offset;
    // 包络：attack 线性上升 → decay 到 sustain → sustain → release 归零。
    let envelope: number;
    const releaseStart = total - release;
    if (offset < attack) {
      envelope = offset / attack;
    } else if (offset < attack + decay) {
      const progress = (offset - attack) / decay;
      envelope = 1 + (SUSTAIN_LEVEL - 1) * progress;
    } else if (offset >= releaseStart && release > 0) {
      const progress = (offset - releaseStart) / release;
      envelope = SUSTAIN_LEVEL * (1 - progress);
    } else {
      envelope = SUSTAIN_LEVEL;
    }
    if (envelope <= 0) {
      phase += increment;
      if (phase >= WAVETABLE_SIZE) phase -= WAVETABLE_SIZE;
      continue;
    }
    const tableIndex = phase | 0;
    const fraction = phase - tableIndex;
    const a = table[tableIndex & WAVETABLE_MASK] ?? 0;
    const b = table[(tableIndex + 1) & WAVETABLE_MASK] ?? 0;
    const sample = (a + (b - a) * fraction) * envelope;
    left[frame] = (left[frame] ?? 0) + sample * leftGain;
    right[frame] = (right[frame] ?? 0) + sample * rightGain;
    phase += increment;
    if (phase >= WAVETABLE_SIZE) phase -= WAVETABLE_SIZE;
  }
}
