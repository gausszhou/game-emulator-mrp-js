/**
 * MRP 模拟器 —— SMF 解析 / 归一化与离线 MIDI 合成测试（ADR-0027）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  buildMidiScore,
  MidiParseError,
  parseMidiScore,
  parseSmf,
  type MidiNoteSpan,
  type MidiScore,
} from "../src/midi/smf.ts";
import {
  midiNoteToFrequency,
  renderMidiScore,
} from "../src/midi/synth.ts";

/** 把非负整数编码成 SMF 变长量。 */
function varLen(value: number): number[] {
  const bytes = [value & 0x7f];
  let rest = value >>> 7;
  while (rest > 0) {
    bytes.unshift((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  return bytes;
}

/** 一个带 delta-time 的轨道事件。 */
function event(delta: number, ...bytes: number[]): number[] {
  return [...varLen(delta), ...bytes];
}

/** 组装 SMF 字节流；`tracks` 里每项是一条 MTrk 的完整事件序列。 */
function buildSmf(options: {
  readonly format?: number;
  readonly division?: number;
  readonly tracks: readonly (readonly number[])[];
}): Uint8Array {
  const format = options.format ?? 0;
  const division = options.division ?? 96;
  const bytes = [
    0x4d, 0x54, 0x68, 0x64, // "MThd"
    0, 0, 0, 6,
    (format >> 8) & 0xff, format & 0xff,
    (options.tracks.length >> 8) & 0xff, options.tracks.length & 0xff,
    (division >> 8) & 0xff, division & 0xff,
  ];
  for (const track of options.tracks) {
    const body = track.flat();
    bytes.push(
      0x4d, 0x54, 0x72, 0x6b, // "MTrk"
      (body.length >>> 24) & 0xff,
      (body.length >>> 16) & 0xff,
      (body.length >>> 8) & 0xff,
      body.length & 0xff,
      ...body,
    );
  }
  return Uint8Array.from(bytes);
}

/** 单轨顺序音：C4 与 E4，各 96 tick（默认 96 PPQ / 120 BPM = 1 拍 0.5 秒）。 */
const SIMPLE_SMF = buildSmf({
  tracks: [
    [
      ...event(0, 0x90, 60, 100), // noteOn C4
      ...event(96, 0x80, 60, 0), // noteOff C4（1 拍 = 0.5 秒）
      ...event(0, 0x90, 64, 80), // noteOn E4
      ...event(96, 0x80, 64, 0), // noteOff E4
      ...event(0, 0xff, 0x2f, 0x00), // endOfTrack
    ],
  ],
});

describe("SMF 解析（parseSmf / buildMidiScore）", () => {
  it("解析单轨乐谱并把 tick 换算成秒", () => {
    const document = parseSmf(SIMPLE_SMF);
    expect(document.format).toBe(0);
    expect(document.ticksPerQuarter).toBe(96);
    // 两个 noteOn + 两个 noteOff + endOfTrack
    expect(document.events).toHaveLength(5);

    const score = buildMidiScore(document);
    expect(score.truncated).toBe(false);
    expect(score.durationSeconds).toBeCloseTo(1, 6);
    expect(score.limitedSeconds).toBeCloseTo(1, 6);
    expect(score.notes).toHaveLength(2);
    const [first, second] = score.notes as [MidiNoteSpan, MidiNoteSpan];
    expect(first).toMatchObject({ channel: 0, note: 60, velocity: 100 });
    expect(first.startSeconds).toBeCloseTo(0, 6);
    expect(first.endSeconds).toBeCloseTo(0.5, 6);
    expect(second).toMatchObject({ note: 64, velocity: 80 });
    expect(second.startSeconds).toBeCloseTo(0.5, 6);
    expect(second.endSeconds).toBeCloseTo(1, 6);
  });

  it("tempo 变化改变时间轴，音色 / 音量 / 声像随音符快照", () => {
    const smf = buildSmf({
      tracks: [
        [
          ...event(0, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20), // 500000us = 120 BPM
          ...event(0, 0xc0, 0x19), // program 25
          ...event(0, 0xb0, 7, 64), // CC7 音量 64
          ...event(0, 0xb0, 10, 127), // CC10 声像 127（全右）
          ...event(0, 0x90, 60, 127),
          ...event(96, 0x80, 60, 0), // 前半拍 0.5 秒
          ...event(0, 0xff, 0x51, 0x03, 0x0f, 0x42, 0x40), // 1000000us = 60 BPM
          ...event(0, 0x90, 62, 127),
          ...event(96, 0x80, 62, 0), // 后半拍 1.0 秒
          ...event(0, 0xff, 0x2f, 0x00),
        ],
      ],
    });
    const score = parseMidiScore(smf);
    expect(score.notes).toHaveLength(2);
    const [first, second] = score.notes as [MidiNoteSpan, MidiNoteSpan];
    expect(first.endSeconds).toBeCloseTo(0.5, 6);
    expect(first).toMatchObject({ program: 25, volume: 64, pan: 127 });
    expect(second.startSeconds).toBeCloseTo(0.5, 6);
    expect(second.endSeconds).toBeCloseTo(1.5, 6);
  });

  it("running status 复用状态字节，速度为 0 的 noteOn 等同 noteOff", () => {
    const smf = buildSmf({
      tracks: [
        [
          ...event(0, 0x90, 60, 100),
          ...event(96, 60, 0), // running status + velocity 0 = noteOff
          ...event(0, 64, 100), // running status + noteOn E4
          ...event(96, 64, 0),
          ...event(0, 0xff, 0x2f, 0x00),
        ],
      ],
    });
    const score = parseMidiScore(smf);
    expect(score.notes).toHaveLength(2);
    expect(score.notes.map((note) => note.note)).toEqual([60, 64]);
    expect(score.durationSeconds).toBeCloseTo(1, 6);
  });

  it("轨道结束时未关闭的音符用末尾时刻补齐，不同轨道可同时发声", () => {
    const smf = buildSmf({
      format: 1,
      tracks: [
        [...event(0, 0xff, 0x2f, 0x00)],
        [
          ...event(0, 0x90, 67, 90),
          ...event(192, 0x90, 69, 90),
          ...event(96, 0xff, 0x2f, 0x00), // 两个音符都没有 noteOff
        ],
      ],
    });
    const score = parseMidiScore(smf);
    expect(score.notes).toHaveLength(2);
    expect(score.notes[0]).toMatchObject({ note: 67 });
    expect(score.notes[0]!.endSeconds).toBeCloseTo(1.5, 6);
    expect(score.notes[1]).toMatchObject({ note: 69 });
    expect(score.notes[1]!.startSeconds).toBeCloseTo(1, 6);
    expect(score.notes[1]!.endSeconds).toBeCloseTo(1.5, 6);
  });

  it("超出 maxSeconds 只标记 truncated 而不报错", () => {
    const score = parseMidiScore(SIMPLE_SMF, { maxSeconds: 0.25 });
    expect(score.durationSeconds).toBeCloseTo(1, 6);
    expect(score.limitedSeconds).toBeCloseTo(0.25, 6);
    expect(score.truncated).toBe(true);
  });

  it("未知 chunk 按声明长度跳过", () => {
    const base = buildSmf({
      tracks: [[...event(0, 0x90, 60, 100), ...event(96, 0x80, 60, 0)]],
    });
    const extra = Uint8Array.from([
      0x58, 0x46, 0x49, 0x48, // 未知 chunk "XFIH"
      0, 0, 0, 4,
      1, 2, 3, 4,
    ]);
    // 把未知 chunk 插到 MThd 之后（MThd chunk 固定 14 字节）。
    const merged = new Uint8Array(base.length + extra.length);
    merged.set(base.subarray(0, 14), 0);
    merged.set(extra, 14);
    merged.set(base.subarray(14), 14 + extra.length);
    expect(parseSmf(merged).events).toHaveLength(2);
  });
});

describe("SMF 畸形输入（不可信字节流必须有界失败）", () => {
  const expectReject = (bytes: Uint8Array, pattern: RegExp): void => {
    expect(() => parseSmf(bytes)).toThrow(MidiParseError);
    expect(() => parseSmf(bytes)).toThrow(pattern);
  };

  it("拒绝过短数据与非 MThd 魔数", () => {
    expectReject(Uint8Array.from([0x4d, 0x54, 0x68]), /数据过短/);
    const notMidi = buildSmf({ tracks: [[...event(0, 0xff, 0x2f, 0x00)]] });
    notMidi[0] = 0x00;
    expectReject(notMidi, /缺少 MThd 魔数/);
  });

  it("拒绝非法的 MThd 长度与 division", () => {
    const shortHeader = buildSmf({ tracks: [[...event(0, 0xff, 0x2f, 0x00)]] });
    new DataView(shortHeader.buffer).setUint32(4, 2);
    expectReject(shortHeader, /MThd 长度非法/);

    const overrun = buildSmf({ tracks: [[...event(0, 0xff, 0x2f, 0x00)]] });
    new DataView(overrun.buffer).setUint32(4, 9999);
    expectReject(overrun, /MThd 声明长度越过数据末尾/);

    expectReject(
      buildSmf({ division: 0, tracks: [[...event(0, 0xff, 0x2f, 0x00)]] }),
      /division 为 0/,
    );
    expectReject(
      buildSmf({ format: 3, tracks: [[...event(0, 0xff, 0x2f, 0x00)]] }),
      /不支持的 SMF 格式/,
    );
  });

  it("拒绝超过上限的轨道数与事件数", () => {
    const manyTracks = buildSmf({
      format: 1,
      tracks: [
        [...event(0, 0xff, 0x2f, 0x00)],
        [...event(0, 0xff, 0x2f, 0x00)],
        [...event(0, 0xff, 0x2f, 0x00)],
      ],
    });
    expect(() => parseSmf(manyTracks, { maxTracks: 2 })).toThrow(/超过上限 2/);
    const manyEvents = buildSmf({
      tracks: [
        [
          ...event(0, 0x90, 60, 100),
          ...event(1, 0x90, 61, 100),
          ...event(1, 0x90, 62, 100),
        ],
      ],
    });
    expect(() => parseSmf(manyEvents, { maxEvents: 2 })).toThrow(MidiParseError);
    expect(() => parseSmf(manyEvents, { maxEvents: 2 })).toThrow(/事件数超过上限/);
    expect(parseMidiScore(manyTracks).notes).toHaveLength(0);
  });

  it("拒绝越界 chunk 长度、缺失状态字节与未知状态", () => {
    const badChunk = buildSmf({ tracks: [[...event(0, 0xff, 0x2f, 0x00)]] });
    const view = new DataView(badChunk.buffer);
    view.setUint32(18, 0xffff); // MTrk 长度改到越过末尾
    expectReject(badChunk, /长度越过数据末尾/);

    expectReject(
      buildSmf({ tracks: [[60, 100]] }), // 起始即数据字节，无状态
      /缺少状态字节/,
    );
    expectReject(
      buildSmf({ tracks: [[...event(0, 0xff, 0x01, 0x00), ...event(0, 0xf5)]] }),
      /未知状态字节 0xf5/,
    );
  });

  it("拒绝超过 4 字节的变长量与越界的 meta / sysex 数据", () => {
    expectReject(
      buildSmf({ tracks: [[0xff, 0xff, 0xff, 0xff, 0xff, 0x00]] }),
      /变长量超过 4 字节/,
    );
    expectReject(
      buildSmf({ tracks: [[...event(0, 0xff, 0x01)]] }),
      /变长量读取越过轨道末尾/,
    );
    expectReject(
      buildSmf({ tracks: [[...event(0, 0xf0), 0x05, 0x01]] }),
      /sysex 数据越过末尾/,
    );
  });

  it("没有任何 MTrk 轨道时报错", () => {
    expectReject(
      Uint8Array.from([
        0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 0, 0, 96,
      ]),
      /没有任何 MTrk 轨道/,
    );
  });

  it("meta / sysex 取消 running status，后续裸数据字节被拒绝", () => {
    // SMF 规范：meta 事件与 sysex 都会取消 running status。若不取消，紧随其后的
    // 裸数据字节会被当成新的状态字节，语义静默错位（丢音符但不报错）。
    expectReject(
      buildSmf({
        tracks: [
          [
            ...event(0, 0x90, 60, 100),
            ...event(0, 0xff, 0x01, 0x00), // 空文本 meta
            ...event(0, 62, 100), // 依赖已失效的 running status
          ],
        ],
      }),
      /缺少状态字节/,
    );
    expectReject(
      buildSmf({
        tracks: [
          [
            ...event(0, 0x90, 60, 100),
            ...event(0, 0xf0, 0x01, 0x7f), // sysex
            ...event(0, 62, 100), // 同样不能再复用
          ],
        ],
      }),
      /缺少状态字节/,
    );
    // 对照：连续通道事件之间 running status 仍然有效。
    const withRunning = parseSmf(
      buildSmf({
        tracks: [
          [
            ...event(0, 0x90, 60, 100),
            ...event(0, 62, 100), // running status
            ...event(0, 60, 0),
            ...event(0, 62, 0),
          ],
        ],
      }),
    );
    expect(
      withRunning.events.map((event) =>
        event.channel === undefined ? "meta" : event.channel.kind,
      ),
    ).toEqual(["noteOn", "noteOn", "noteOff", "noteOff"]);
  });
});

describe("离线 MIDI 合成（renderMidiScore）", () => {
  /** 手写乐谱，避免测试依赖解析器的时间换算。 */
  function scoreOf(notes: readonly MidiNoteSpan[]): MidiScore {
    const duration = notes.reduce((max, note) => Math.max(max, note.endSeconds), 0);
    return {
      durationSeconds: duration,
      notes,
      limitedSeconds: duration,
      truncated: false,
    };
  }

  function note(overrides: Partial<MidiNoteSpan> = {}): MidiNoteSpan {
    return {
      startSeconds: 0,
      endSeconds: 0.5,
      channel: 0,
      note: 69,
      velocity: 127,
      program: 0,
      volume: 100,
      pan: 64,
      ...overrides,
    };
  }

  it("音符号换算频率（A4 = 69 = 440 Hz）", () => {
    expect(midiNoteToFrequency(69)).toBeCloseTo(440, 6);
    expect(midiNoteToFrequency(81)).toBeCloseTo(880, 6);
    expect(midiNoteToFrequency(57)).toBeCloseTo(220, 6);
  });

  it("按采样率渲染双声道，输出有界且确定性可复现", () => {
    const score = scoreOf([note(), note({ note: 72, startSeconds: 0.25, endSeconds: 0.75 })]);
    const opts = { sampleRate: 8000, gain: 0.5 };
    const first = renderMidiScore(score, opts);
    expect(first.sampleRate).toBe(8000);
    expect(first.frames).toBe(6000); // 0.75s * 8000
    expect(first.channels).toHaveLength(2);
    expect(first.channels[0]!.length).toBe(6000);
    expect(first.renderedNotes).toBe(2);
    expect(first.droppedByPolyphony).toBe(0);
    expect(first.truncated).toBe(false);

    let peak = 0;
    for (const sample of first.channels[0]!) peak = Math.max(peak, Math.abs(sample));
    expect(peak).toBeGreaterThan(0.1);
    expect(peak).toBeLessThanOrEqual(1);

    const second = renderMidiScore(score, opts);
    expect(Array.from(second.channels[0]!)).toEqual(Array.from(first.channels[0]!));
    expect(Array.from(second.channels[1]!)).toEqual(Array.from(first.channels[1]!));
  });

  it("声像把音符分到左右两条声道", () => {
    const left = renderMidiScore(scoreOf([note({ pan: 0 })]), { sampleRate: 8000 });
    const right = renderMidiScore(scoreOf([note({ pan: 127 })]), { sampleRate: 8000 });
    const energy = (channel: Float32Array): number =>
      channel.reduce((sum, sample) => sum + Math.abs(sample), 0);
    expect(energy(left.channels[0]!)).toBeGreaterThan(energy(left.channels[1]!) * 10);
    expect(energy(right.channels[1]!)).toBeGreaterThan(energy(right.channels[0]!) * 10);
  });

  it("空乐谱返回零帧，超长乐谱按 maxSeconds 截断", () => {
    const empty = renderMidiScore(scoreOf([]), { sampleRate: 8000 });
    expect(empty.frames).toBe(0);
    expect(empty.renderedNotes).toBe(0);
    expect(empty.channels[0]!.length).toBe(0);

    const long = renderMidiScore(scoreOf([note({ endSeconds: 5 })]), {
      sampleRate: 8000,
      maxSeconds: 1,
    });
    expect(long.frames).toBe(8000);
    expect(long.truncated).toBe(true);
  });

  it("复音上限丢弃新音符并计数，不抛错中断", () => {
    const notes = [
      note({ note: 60 }),
      note({ note: 64 }),
      note({ note: 67 }),
    ];
    const result = renderMidiScore(scoreOf(notes), {
      sampleRate: 8000,
      maxVoices: 1,
    });
    expect(result.renderedNotes).toBe(1);
    expect(result.droppedByPolyphony).toBe(2);
  });

  it("非法选项回落到默认值，非有限值不产生 NaN 样本", () => {
    const result = renderMidiScore(scoreOf([note()]), {
      sampleRate: Number.NaN,
      maxSeconds: Number.POSITIVE_INFINITY,
      maxVoices: Number.NaN,
      gain: Number.NaN,
    });
    expect(result.sampleRate).toBe(44100);
    expect(result.frames).toBe(22050);
    for (const sample of result.channels[0]!) expect(Number.isFinite(sample)).toBe(true);
  });

  it("静音音符（velocity 0）不产生样本", () => {
    const result = renderMidiScore(scoreOf([note({ velocity: 0 })]), {
      sampleRate: 8000,
    });
    expect(result.frames).toBe(4000); // 0.5 秒 @8 kHz：时长仍按乐谱给出
    expect(result.channels[0]!.every((sample) => sample === 0)).toBe(true);
  });
});
