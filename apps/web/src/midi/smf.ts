/**
 * MRP 模拟器 —— 标准 MIDI 文件（SMF）解析与乐谱归一化。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 真实功能机 MRP 的 `mr_playSound(MR_SOUND_MIDI, ...)` 传入的是完整的 SMF
 * 字节流（实测样本均为 `MThd` 开头，见 ADR-0027）。浏览器没有通用 MIDI 合成器，
 * 因此必须先自己解析再合成：本文件只负责「字节 → 乐谱」，不产生任何声音，
 * 合成见 `synth.ts`。
 *
 * `.mrp` / `.ext` 是不可信输入，所以解析全程**有界**：
 *   - 所有 chunk 长度先校验再读取，越界立即抛 `MidiParseError`；
 *   - 轨数、事件数、渲染时长都有上限（`SmfLimits`），避免恶意文件撑爆内存；
 *   - 变长量（VLQ）最多 4 字节，超出即判非法；
 *   - running status 只在已有状态字节时生效，不会读到越界数据。
 */

/** MIDI 解析 / 归一化失败（不可信输入导致的非法结构）。 */
export class MidiParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MidiParseError";
  }
}

/** 解析与渲染的安全上限（全部可在调用处覆盖，用于测试与极端样本）。 */
export interface SmfLimits {
  /** 最多轨道数，默认 32。 */
  readonly maxTracks?: number;
  /** 最多 MIDI 事件总数（含 meta），默认 50000。 */
  readonly maxEvents?: number;
  /** 乐谱最长时长（秒），默认 180。超出部分截断而不是报错。 */
  readonly maxSeconds?: number;
}

const DEFAULT_MAX_TRACKS = 32;
const DEFAULT_MAX_EVENTS = 50_000;
const DEFAULT_MAX_SECONDS = 180;

/** 默认 tempo（120 BPM = 每四分音符 500000 微秒）。 */
const DEFAULT_TEMPO_US = 500_000;

/** 一条解析后的通道事件（时间以 tick 计，尚未映射到秒）。 */
export interface SmfChannelEvent {
  readonly kind: "noteOn" | "noteOff" | "control" | "program" | "pitchBend";
  readonly channel: number;
  readonly note: number;
  readonly velocity: number;
  readonly controller: number;
  readonly value: number;
  readonly program: number;
}

/** 一条 meta 事件（只保留会影响时间轴或时长诊断的）。 */
export interface SmfMetaEvent {
  readonly kind: "tempo" | "endOfTrack";
  readonly microsecondsPerQuarter: number;
}

interface SmfTickEvent {
  readonly ticks: number;
  readonly track: number;
  readonly channel: SmfChannelEvent | undefined;
  readonly meta: SmfMetaEvent | undefined;
}

export interface SmfDocument {
  readonly format: number;
  /** 每四分音符 tick 数；SMPTE 时为 undefined。 */
  readonly ticksPerQuarter: number | undefined;
  /** SMPTE 每秒帧数；PPQ 时为 undefined。 */
  readonly smpteFramesPerSecond: number | undefined;
  /** SMPTE 每帧 tick 数；PPQ 时为 undefined。 */
  readonly smpteTicksPerFrame: number | undefined;
  readonly events: readonly SmfTickEvent[];
}

/** 一个已配对的音符（时间已换算为秒）。 */
export interface MidiNoteSpan {
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly channel: number;
  readonly note: number;
  readonly velocity: number;
  /** 音符起始时该通道的音色号（0–127）。 */
  readonly program: number;
  /** 音符起始时该通道的 CC7 音量（0–127）。 */
  readonly volume: number;
  /** 音符起始时该通道的 CC10 声像（0–127，64 为居中）。 */
  readonly pan: number;
}

/** 归一化后的乐谱：合成器渲染所需的全部信息。 */
export interface MidiScore {
  readonly durationSeconds: number;
  readonly notes: readonly MidiNoteSpan[];
  /** 实际生效的渲染时长（受 `maxSeconds` 截断）。 */
  readonly limitedSeconds: number;
  readonly truncated: boolean;
}

/**
 * 音符的时间排序（同日/同音高回退到音高）。
 *
 * 解析产物与合成入口都要用同一口径排序：合成器不信任调用方自造的乐谱，
 * 排序规则必须只有一份，否则两处漂移会让复音丢弃顺序变得不可预期。
 */
export function compareNotesByTime(
  a: MidiNoteSpan,
  b: MidiNoteSpan,
): number {
  return a.startSeconds - b.startSeconds || a.note - b.note;
}

function readUint16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) << 24) |
    ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) |
    (bytes[offset + 3] ?? 0)
  ) >>> 0;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let text = "";
  for (let index = 0; index < length; index += 1) {
    text += String.fromCharCode(bytes[offset + index] ?? 0);
  }
  return text;
}

/** 读取变长量；最多 4 字节，超出视为非法。 */
function readVarLen(
  bytes: Uint8Array,
  offset: number,
  end: number,
): { value: number; next: number } {
  let value = 0;
  let cursor = offset;
  for (let index = 0; index < 4; index += 1) {
    if (cursor >= end) {
      throw new MidiParseError(`变长量读取越过轨道末尾（偏移 ${cursor}）`);
    }
    const byte = bytes[cursor] ?? 0;
    value = (value << 7) | (byte & 0x7f);
    cursor += 1;
    if ((byte & 0x80) === 0) return { value, next: cursor };
  }
  throw new MidiParseError(`变长量超过 4 字节（偏移 ${offset}）`);
}

/**
 * 解析 SMF 字节流为按 tick 排序的事件表。
 *
 * 只接受 `MThd` 开头且轨道数 / 事件数在 `limits` 内的文件；其余情况抛
 * `MidiParseError`。未知 chunk 按长度跳过（符合 SMF 规范）。
 */
export function parseSmf(bytes: Uint8Array, limits: SmfLimits = {}): SmfDocument {
  const maxTracks = limits.maxTracks ?? DEFAULT_MAX_TRACKS;
  const maxEvents = limits.maxEvents ?? DEFAULT_MAX_EVENTS;
  if (bytes.length < 14) {
    throw new MidiParseError(`数据过短，不足 SMF 头（${bytes.length} 字节）`);
  }
  if (readAscii(bytes, 0, 4) !== "MThd") {
    throw new MidiParseError(
      `缺少 MThd 魔数（实际 ${JSON.stringify(readAscii(bytes, 0, 4))}）`,
    );
  }
  const headerLength = readUint32(bytes, 4);
  if (headerLength < 6) {
    throw new MidiParseError(`MThd 长度非法：${headerLength}`);
  }
  if (6 + headerLength > bytes.length) {
    throw new MidiParseError("MThd 声明长度越过数据末尾");
  }
  const format = readUint16(bytes, 8);
  const declaredTracks = readUint16(bytes, 10);
  const division = readUint16(bytes, 12);
  if (format > 2) {
    throw new MidiParseError(`不支持的 SMF 格式：${format}`);
  }
  if (declaredTracks > maxTracks) {
    throw new MidiParseError(
      `轨道数 ${declaredTracks} 超过上限 ${maxTracks}`,
    );
  }
  let ticksPerQuarter: number | undefined;
  let smpteFramesPerSecond: number | undefined;
  let smpteTicksPerFrame: number | undefined;
  if ((division & 0x8000) === 0) {
    ticksPerQuarter = division;
    if (ticksPerQuarter === 0) {
      throw new MidiParseError("division 为 0，无法换算时间");
    }
  } else {
    const frames = 256 - ((division >> 8) & 0xff);
    smpteFramesPerSecond = frames;
    smpteTicksPerFrame = division & 0xff;
    if (frames === 0 || smpteTicksPerFrame === 0) {
      throw new MidiParseError("SMPTE division 非法");
    }
  }

  const events: SmfTickEvent[] = [];
  let cursor = 8 + headerLength;
  let trackIndex = 0;
  let totalEvents = 0;

  while (cursor + 8 <= bytes.length) {
    const chunkType = readAscii(bytes, cursor, 4);
    const chunkLength = readUint32(bytes, cursor + 4);
    const bodyStart = cursor + 8;
    const bodyEnd = bodyStart + chunkLength;
    if (bodyEnd > bytes.length) {
      throw new MidiParseError(
        `chunk ${JSON.stringify(chunkType)} 长度越过数据末尾`,
      );
    }
    if (chunkType !== "MTrk") {
      cursor = bodyEnd;
      continue;
    }
    if (trackIndex >= maxTracks) {
      throw new MidiParseError(`MTrk 块数超过上限 ${maxTracks}`);
    }
    const trackEvents = parseTrack(
      bytes,
      bodyStart,
      bodyEnd,
      trackIndex,
      maxEvents - totalEvents,
    );
    totalEvents += trackEvents.length;
    events.push(...trackEvents);
    trackIndex += 1;
    cursor = bodyEnd;
  }

  if (trackIndex === 0) {
    throw new MidiParseError("没有任何 MTrk 轨道");
  }
  if (events.length > maxEvents) {
    throw new MidiParseError(`事件数超过上限 ${maxEvents}`);
  }
  // 按 tick 排序；同一 tick 保持轨道原始顺序（稳定排序保证同轨事件不被乱序）。
  events.sort((a, b) => a.ticks - b.ticks || a.track - b.track);
  return {
    format,
    ticksPerQuarter,
    smpteFramesPerSecond,
    smpteTicksPerFrame,
    events,
  };
}

function parseTrack(
  bytes: Uint8Array,
  start: number,
  end: number,
  track: number,
  remainingEvents: number,
): SmfTickEvent[] {
  const events: SmfTickEvent[] = [];
  let cursor = start;
  let ticks = 0;
  let status: number | undefined;
  /**
   * 登记一条通道事件。`SmfChannelEvent` 的六个字段里多数在各类事件中为 0，
   * 逐处写字面量会让同一形状重复七次；这里集中填充默认值。
   */
  const pushChannel = (
    kind: SmfChannelEvent["kind"],
    channel: number,
    fields: Partial<SmfChannelEvent> = {},
  ): void => {
    events.push({
      ticks,
      track,
      meta: undefined,
      channel: {
        kind,
        channel,
        note: 0,
        velocity: 0,
        controller: 0,
        value: 0,
        program: 0,
        ...fields,
      },
    });
  };
  // delta-time 属于「每个事件」而不是「每个被保留的事件」：aftertouch / program /
  // sysex 等被丢弃的事件同样带 delta-time，用 events.length 判断会漏读变长量并让
  // 游标错位（真实样本里 immediately 就能触发）。因此单列 eventIndex 计数。
  let eventIndex = 0;
  while (cursor < end) {
    if (eventIndex >= remainingEvents) {
      throw new MidiParseError(`事件数超过上限（轨道 ${track}）`);
    }
    const delta = readVarLen(bytes, cursor, end);
    ticks += delta.value;
    cursor = delta.next;
    eventIndex += 1;
    if (cursor >= end) break;
    let byte = bytes[cursor] ?? 0;
    if ((byte & 0x80) !== 0) {
      status = byte;
      cursor += 1;
    } else if (status === undefined) {
      // 没有可用状态字节却读到裸数据字节：要么文件以数据字节开头，要么上一个
      // 事件是 meta / sysex（规范要求它们取消 running status）。两种都按非法处理。
      throw new MidiParseError(
        `轨道 ${track} 第 ${eventIndex} 个事件缺少状态字节（偏移 ${cursor}）`,
      );
    } else {
      // running status：复用上一个状态字节，当前字节是数据
    }
    const active = status ?? 0;
    const high = active & 0xf0;
    const channel = active & 0x0f;

    if (active === 0xff) {
      if (cursor >= end) {
        throw new MidiParseError(`轨道 ${track} 的 meta 事件缺少类型`);
      }
      const metaType = bytes[cursor] ?? 0;
      cursor += 1;
      const lengthRead = readVarLen(bytes, cursor, end);
      const length = lengthRead.value;
      cursor = lengthRead.next;
      if (cursor + length > end) {
        throw new MidiParseError(`轨道 ${track} 的 meta 数据越过末尾`);
      }
      if (metaType === 0x51 && length === 3) {
        const tempo =
          ((bytes[cursor] ?? 0) << 16) |
          ((bytes[cursor + 1] ?? 0) << 8) |
          (bytes[cursor + 2] ?? 0);
        events.push({
          ticks,
          track,
          channel: undefined,
          meta: {
            kind: "tempo",
            microsecondsPerQuarter: tempo > 0 ? tempo : DEFAULT_TEMPO_US,
          },
        });
      } else if (metaType === 0x2f) {
        events.push({
          ticks,
          track,
          channel: undefined,
          meta: { kind: "endOfTrack", microsecondsPerQuarter: 0 },
        });
      }
      cursor += length;
      // SMF 规范：meta 事件与 sysex 一样取消 running status。漏掉这一步时，
      // 紧随其后的裸数据字节会被当成新的状态字节，语义静默错位（不报错、只丢音符）。
      status = undefined;
      continue;
    }

    if (active === 0xf0 || active === 0xf7) {
      const lengthRead = readVarLen(bytes, cursor, end);
      cursor = lengthRead.next + lengthRead.value;
      if (cursor > end) {
        throw new MidiParseError(`轨道 ${track} 的 sysex 数据越过末尾`);
      }
      status = undefined;
      continue;
    }

    if (high === 0x80 || high === 0x90 || high === 0xa0 || high === 0xb0 || high === 0xe0) {
      if (cursor + 2 > end) {
        throw new MidiParseError(`轨道 ${track} 的事件数据越界`);
      }
      const data1 = bytes[cursor] ?? 0;
      const data2 = bytes[cursor + 1] ?? 0;
      cursor += 2;
      if (high === 0x90 && data2 > 0) {
        pushChannel("noteOn", channel, { note: data1, velocity: data2 });
      } else if (high === 0x80 || (high === 0x90 && data2 === 0)) {
        pushChannel("noteOff", channel, { note: data1 });
      } else if (high === 0xb0) {
        pushChannel("control", channel, { controller: data1, value: data2 });
      } else if (high === 0xe0) {
        // 14 位有符号，居中 8192
        pushChannel("pitchBend", channel, {
          value: (((data2 & 0x7f) << 7) | (data1 & 0x7f)) - 8192,
        });
      }
      // 0xa0 通道触后：解析后丢弃（不影响音高 / 音量模型）
      continue;
    }

    if (high === 0xc0 || high === 0xd0) {
      if (cursor + 1 > end) {
        throw new MidiParseError(`轨道 ${track} 的单字节事件越界`);
      }
      const data1 = bytes[cursor] ?? 0;
      cursor += 1;
      if (high === 0xc0) {
        pushChannel("program", channel, { program: data1 & 0x7f });
      }
      continue;
    }

    throw new MidiParseError(
      `轨道 ${track} 出现未知状态字节 0x${active.toString(16)}`,
    );
  }
  return events;
}

/** 每通道的演奏状态（音色 / 音量 / 声像）。 */
interface ChannelState {
  program: number;
  volume: number;
  pan: number;
}

/** 一个已收到 noteOn、尚未等到 noteOff 的音符起点。 */
interface OpenNote {
  readonly startSeconds: number;
  readonly velocity: number;
  readonly program: number;
  readonly volume: number;
  readonly pan: number;
}

/**
 * 把 tick 事件表归一化为「秒 + 已配对音符」的乐谱。
 *
 * 配对规则：同通道同音高的 noteOn 与 noteOff 按后进先出配对；轨道结束时仍未
 * 关闭的音符一律以**文件末尾**为结束时间补齐（避免悬空长音）。之所以不用「本轨
 * 末尾」：format 1 多轨里各轨结束时刻不同，而 tick → 秒的映射受全局 tempo 影响，
 * 逐轨换算要多维护一张 tick → 秒表。真实样本全是 format 0（单轨），两种口径等价，
 * 因此取更简单的一种；若将来出现多轨尾音明显拖长的样本，再补逐轨换算。
 */
export function buildMidiScore(
  document: SmfDocument,
  limits: SmfLimits = {},
): MidiScore {
  const maxSeconds = limits.maxSeconds ?? DEFAULT_MAX_SECONDS;

  const notes: MidiNoteSpan[] = [];
  /** 把一个已配对的音符压入乐谱；时长为 0 的丢弃。 */
  const pushSpan = (
    started: OpenNote,
    endSeconds: number,
    channel: number,
    note: number,
  ): void => {
    if (endSeconds <= started.startSeconds) return;
    notes.push({
      startSeconds: started.startSeconds,
      endSeconds,
      channel,
      note,
      velocity: started.velocity,
      program: started.program,
      volume: started.volume,
      pan: started.pan,
    });
  };

  const states = new Map<number, ChannelState>();
  const stateOf = (channel: number): ChannelState => {
    let state = states.get(channel);
    if (state === undefined) {
      state = { program: 0, volume: 100, pan: 64 };
      states.set(channel, state);
    }
    return state;
  };

  let tempoUs = DEFAULT_TEMPO_US;
  let seconds = 0;
  let lastTicks = 0;
  let truncated = false;

  const ticksToSeconds = (deltaTicks: number): number => {
    if (document.ticksPerQuarter !== undefined) {
      return (deltaTicks / document.ticksPerQuarter) * (tempoUs / 1_000_000);
    }
    const frames = document.smpteFramesPerSecond ?? 25;
    const perFrame = document.smpteTicksPerFrame ?? 40;
    return deltaTicks / (frames * perFrame);
  };

  // 逐事件推进时间轴；同时维护每通道状态与未关闭音符栈。
  const openNotes = new Map<string, OpenNote[]>();
  for (const event of document.events) {
    const delta = event.ticks - lastTicks;
    if (delta > 0) {
      seconds += ticksToSeconds(delta);
      lastTicks = event.ticks;
    }
    if (event.meta !== undefined) {
      if (event.meta.kind === "tempo") tempoUs = event.meta.microsecondsPerQuarter;
      continue;
    }
    const channel = event.channel;
    if (channel === undefined) continue;
    if (channel.kind === "program") {
      stateOf(channel.channel).program = channel.program;
      continue;
    }
    if (channel.kind === "control") {
      const state = stateOf(channel.channel);
      if (channel.controller === 7) state.volume = channel.value;
      else if (channel.controller === 10) state.pan = channel.value;
      continue;
    }
    if (channel.kind === "pitchBend") continue; // 音高弯曲不进乐谱模型（见 ADR-0027）
    const key = `${channel.channel}:${channel.note}`;
    if (channel.kind === "noteOn") {
      const state = stateOf(channel.channel);
      let stack = openNotes.get(key);
      if (stack === undefined) {
        stack = [];
        openNotes.set(key, stack);
      }
      stack.push({
        startSeconds: seconds,
        velocity: channel.velocity,
        program: state.program,
        volume: state.volume,
        pan: state.pan,
      });
      continue;
    }
    const stack = openNotes.get(key);
    const started = stack?.pop();
    if (started === undefined) continue;
    pushSpan(started, seconds, channel.channel, channel.note);
  }

  // 未关闭的音符：以文件末尾为结束时间补齐（见函数注释的口径说明）。
  for (const [key, stack] of openNotes) {
    const [channelText, noteText] = key.split(":");
    const channel = Number(channelText);
    const note = Number(noteText);
    for (const started of stack) pushSpan(started, seconds, channel, note);
  }

  notes.sort(compareNotesByTime);
  const rawDuration = notes.reduce(
    (max, note) => Math.max(max, note.endSeconds),
    0,
  );
  const durationSeconds = Math.max(rawDuration, seconds);
  const limitedSeconds = Math.min(durationSeconds, maxSeconds);
  if (limitedSeconds < durationSeconds) truncated = true;
  return {
    durationSeconds,
    notes,
    limitedSeconds,
    truncated,
  };
}

/** 便捷入口：解析并归一化，一步得到可渲染乐谱。 */
export function parseMidiScore(
  bytes: Uint8Array,
  limits: SmfLimits = {},
): MidiScore {
  return buildMidiScore(parseSmf(bytes, limits), limits);
}
