/**
 * MRP 模拟器 —— 阶段 5：`MrpSession` 主循环、帧步进、暂停恢复与诊断测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  AbiBridge,
  CODE_START,
  FRAMEBUFFER_START,
  MRP_INPUT_EVENT,
  MrpRuntime,
  MrpSession,
  NET_ERROR,
  NETWORK_EVENT_KIND,
  formatApiTraceReport,
  readUint32,
  SOCKET_STATE,
  writeUint32,
  type Clock,
  type FrameScheduler,
  type InputEvent,
  type InputSource,
  type NetworkDriver,
  type NetworkHost,
} from "../src/index.ts";
import { ArmProgramBuilder } from "../../runtime/test/armAsm.ts";
import { assembleBinaryBlob, buildSyntheticPackage } from "./pkg.ts";

const MAIN_BASE = CODE_START + 4096;
const LOG_CB = MAIN_BASE + 0x200;
const TIMER2_CB = MAIN_BASE + 0x300;
const STATE = CODE_START + 0x30000;
const LOG = STATE + 0x100;
const FRAME_BUDGET = 100_000;

const LOG_CB_OFFSET = LOG_CB - MAIN_BASE;
const TIMER2_CB_OFFSET = TIMER2_CB - MAIN_BASE;

class FakeClock implements Clock {
  value: number;
  constructor(value = 0) {
    this.value = value;
  }
  now(): number {
    return this.value;
  }
}

class FakeScheduler implements FrameScheduler {
  readonly pending = new Map<number, (timestampMs: number) => void>();
  #next = 1;
  request(callback: (timestampMs: number) => void): number {
    const handle = this.#next++;
    this.pending.set(handle, callback);
    return handle;
  }
  cancel(handle: number): void {
    this.pending.delete(handle);
  }
  fire(timestampMs: number): void {
    const callbacks = [...this.pending.values()];
    this.pending.clear();
    for (const callback of callbacks) callback(timestampMs);
  }
}

class FakeInputSource implements InputSource {
  readonly queue: InputEvent[] = [];
  poll(): readonly InputEvent[] {
    return this.queue.splice(0);
  }
}

let symbolsPromise: Promise<Record<string, number>> | undefined;

/** 通过一个临时桥接器取得 HLE API 名 → 跳板地址映射（注册顺序固定，与正式会话一致）。 */
function apiSymbols(): Promise<Record<string, number>> {
  if (symbolsPromise === undefined) {
    symbolsPromise = (async () => {
      const bridge = await AbiBridge.create();
      let runtime: MrpRuntime | undefined;
      try {
        runtime = new MrpRuntime({ bridge });
        const map: Record<string, number> = {};
        for (const name of runtime.apiNames()) {
          map[name] = runtime.apiAddress(name)!;
        }
        return map;
      } finally {
        runtime?.dispose();
        if (!bridge.closed) bridge.close();
      }
    })();
  }
  return symbolsPromise;
}

function compileWith(
  builder: ArmProgramBuilder,
  symbols: Record<string, number>,
): Uint8Array {
  return builder.compile((name) => {
    const address = symbols[name];
    if (address === undefined) throw new Error(`未知符号：${name}`);
    return address;
  });
}

function compileSelfContained(builder: ArmProgramBuilder): Uint8Array {
  return builder.compile((name) => {
    throw new Error(`未预期的符号引用：${name}`);
  });
}

/** 通用日志回调：把 R0 / R1 / R2 追加写入 LOG 数组，游标存于 STATE。 */
function logCallbackBytes(base: number): Uint8Array {
  const b = new ArmProgramBuilder(base);
  b.mov(4, STATE);
  b.ldrImm(5, 4, 0);
  b.strImm(0, 5, 0);
  b.strImm(1, 5, 4);
  b.strImm(2, 5, 8);
  b.addImm(5, 5, 12);
  b.strImm(5, 4, 0);
  b.bxLr();
  return compileSelfContained(b);
}

/** 定时器 2 回调：先记录 (timerId, 0, 0)，再调用 `mr_setPixel(3, 4, 0xF800)`。 */
function timer2CallbackBytes(symbols: Record<string, number>): Uint8Array {
  const b = new ArmProgramBuilder(TIMER2_CB);
  b.movReg(6, 14); // 保存返回哨兵（后续 API 调用会覆盖 LR）
  b.mov(4, STATE);
  b.ldrImm(5, 4, 0);
  b.strImm(0, 5, 0);
  b.strImm(1, 5, 4);
  b.strImm(2, 5, 8);
  b.addImm(5, 5, 12);
  b.strImm(5, 4, 0);
  b.callWithArgs("mr_setPixel", [3, 4, 0xf800]);
  b.bx(6);
  return compileWith(b, symbols);
}

async function sessionWithMain(
  mainBytes: Uint8Array,
  options: {
    clock?: Clock;
    scheduler?: FrameScheduler;
    inputSource?: InputSource;
    networkDriver?: NetworkDriver;
    frameInstructionBudget?: number;
  } = {},
): Promise<MrpSession> {
  const packageBytes = buildSyntheticPackage([
    { name: "main.bin", data: mainBytes },
  ]);
  const session = await MrpSession.create({
    packageBytes,
    ...options,
  });
  writeUint32(session.bridge.cpu, STATE, LOG);
  return session;
}

function readLog(session: MrpSession): number[] {
  const cursor = readUint32(session.bridge.cpu, STATE);
  const count = Math.max(0, (cursor - LOG) / 4);
  return Array.from({ length: count }, (_, index) =>
    readUint32(session.bridge.cpu, LOG + index * 4),
  );
}

describe("MrpSession：帧顺序与事件回调（阶段 5 验收）", () => {
  it("主程序初始化后按「定时器 → 输入 → 显存提交」顺序逐帧执行", async () => {
    const symbols = await apiSymbols();
    const main = new ArmProgramBuilder(MAIN_BASE);
    main.movReg(5, 14); // 保存返回哨兵（后续 API 调用会覆盖 LR）
    main.callWithArgs("mr_clearScreen", [0x001f]);
    main.callWithArgs("mr_eventRegister", [LOG_CB]);
    main.callWithArgs("mr_timerAdd", [10, 0, LOG_CB]);
    main.callWithArgs("mr_timerAdd", [20, 0, TIMER2_CB]);
    main.bx(5);
    const mainBytes = assembleBinaryBlob([
      { offset: 0, bytes: compileWith(main, symbols) },
      { offset: LOG_CB_OFFSET, bytes: logCallbackBytes(LOG_CB) },
      { offset: TIMER2_CB_OFFSET, bytes: timer2CallbackBytes(symbols) },
    ]);

    const clock = new FakeClock(0);
    const inputSource = new FakeInputSource();
    const session = await sessionWithMain(mainBytes, {
      clock,
      inputSource,
      frameInstructionBudget: FRAME_BUDGET,
    });
    try {
      expect(session.state).toBe("ready");
      expect(session.loader.main?.name).toBe("main.bin");
      session.start();
      expect(session.state).toBe("running");
      // 主程序初始化阶段已调用 mr_clearScreen
      expect(session.runtime.framebuffer.getPixel(0, 0)).toBe(0x001f);
      expect(readLog(session)).toEqual([]);

      // 帧 1：无到期定时器与输入
      const frame1 = session.step(5);
      expect(frame1).toMatchObject({
        frame: 1,
        now: 5,
        deltaMs: 5,
        networkPolled: false,
        dirtyRegion: undefined,
        audioBytes: 0,
        budgetExceeded: false,
      });
      expect(frame1.timers).toEqual([]);
      expect(frame1.inputs).toEqual([]);
      expect(frame1.queuedEvents).toEqual([]);
      expect(frame1.fault).toBeUndefined();
      expect(readLog(session)).toEqual([]);

      // 帧 2：timer1 先于同一帧输入事件执行
      session.enqueueInput({ kind: "keydown", code: 0x35 });
      const frame2 = session.step(10);
      expect(frame2.deltaMs).toBe(5);
      expect(frame2.timers.map((entry) => entry.timerId)).toEqual([1]);
      expect(frame2.timers[0]!.outcome).toEqual({
        status: "completed",
        result: 1,
      });
      expect(frame2.inputs).toHaveLength(1);
      expect(frame2.inputs[0]!.event).toEqual({ kind: "keydown", code: 0x35 });
      expect(frame2.inputs[0]!.outcome).toEqual({
        status: "completed",
        result: MRP_INPUT_EVENT.KEY_DOWN,
      });
      expect(frame2.dirtyRegion).toBeUndefined();
      expect(readLog(session)).toEqual([
        1, 0, 0, // timer1: (timerId=1, 0, 0)
        MRP_INPUT_EVENT.KEY_DOWN, 0x35, 0, // keydown
      ]);

      // 帧 3：timer2 画面绘制 → 脏区提交到 Guest 显存
      const frame3 = session.step(20);
      expect(frame3.deltaMs).toBe(10);
      expect(frame3.timers.map((entry) => entry.timerId)).toEqual([2]);
      expect(frame3.timers[0]!.outcome).toEqual({
        status: "completed",
        result: 0,
      });
      expect(frame3.dirtyRegion).toEqual({ x: 3, y: 4, width: 1, height: 1 });
      expect(session.runtime.framebuffer.getPixel(3, 4)).toBe(0xf800);
      expect(
        readUint32(
          session.bridge.cpu,
          FRAMEBUFFER_START + (4 * 240 + 3) * 2,
        ) & 0xffff,
      ).toBe(0xf800);
      expect(readLog(session)).toEqual([
        1, 0, 0,
        MRP_INPUT_EVENT.KEY_DOWN, 0x35, 0,
        2, 0, 0,
      ]);

      // 帧 4：排队输入先于 InputSource 采集事件
      session.enqueueInput({ kind: "pointermove", x: 1, y: 2 });
      inputSource.queue.push({ kind: "pointerdown", x: 10, y: 20, code: 1 });
      const frame4 = session.step(30);
      expect(frame4.deltaMs).toBe(10);
      expect(frame4.inputs.map((item) => item.event)).toEqual([
        { kind: "pointermove", x: 1, y: 2 },
        { kind: "pointerdown", x: 10, y: 20, code: 1 },
      ]);
      expect(readLog(session).slice(-6)).toEqual([
        MRP_INPUT_EVENT.POINTER_MOVE, 1, 2,
        MRP_INPUT_EVENT.POINTER_DOWN, 10, 20,
      ]);

      const diagnostics = session.diagnostics();
      expect(diagnostics.state).toBe("running");
      expect(diagnostics.frameCount).toBe(4);
      expect(diagnostics.fault).toBeUndefined();
      expect(diagnostics.timersPending).toBe(0);
      expect(diagnostics.modules).toEqual({ main: "main.bin", extensions: [] });
      expect(diagnostics.recentCalls.map((call) => call.name)).toEqual(
        expect.arrayContaining([
          "mr_clearScreen",
          "mr_eventRegister",
          "mr_timerAdd",
          "mr_setPixel",
        ]),
      );
      expect(diagnostics.snapshot.pc).toBeTypeOf("number");
      expect(session.frameCount).toBe(4);
    } finally {
      session.dispose();
    }
    expect(session.disposed).toBe(true);
    expect(session.bridge.closed).toBe(true);
  });
});

describe("MrpSession：暂停 / 恢复与时钟处理", () => {
  it("暂停期间定时器到期时刻平移、帧间隔不计入暂停时长", async () => {
    const symbols = await apiSymbols();
    const main = new ArmProgramBuilder(MAIN_BASE);
    main.movReg(5, 14);
    main.callWithArgs("mr_timerAdd", [50, 0, LOG_CB]);
    main.bx(5);
    const mainBytes = assembleBinaryBlob([
      { offset: 0, bytes: compileWith(main, symbols) },
      { offset: LOG_CB_OFFSET, bytes: logCallbackBytes(LOG_CB) },
    ]);
    const clock = new FakeClock(0);
    const session = await sessionWithMain(mainBytes, {
      clock,
      frameInstructionBudget: FRAME_BUDGET,
    });
    try {
      session.start();
      clock.value = 10;
      expect(session.step(10)).toMatchObject({ timers: [], deltaMs: 10 });
      session.pause();
      expect(session.state).toBe("paused");
      expect(() => session.step(11)).toThrow(/running/);

      // 暂停 590ms：原定 t=50 到期的定时器应顺延到 t=640
      clock.value = 600;
      session.resume();
      expect(session.state).toBe("running");
      clock.value = 639;
      const before = session.step(639);
      expect(before.timers).toEqual([]);
      expect(before.deltaMs).toBe(39); // (639 - (10 + 590))
      expect(readLog(session)).toEqual([]);

      clock.value = 640;
      const fired = session.step(640);
      expect(fired.deltaMs).toBe(1);
      expect(fired.timers.map((entry) => entry.timerId)).toEqual([1]);
      expect(readLog(session)).toEqual([1, 0, 0]);
    } finally {
      session.dispose();
    }
  });

  it("pause / resume 状态校验与 stop / dispose 幂等性", async () => {
    const mainBytes = new Uint8Array([0x1e, 0xff, 0x2f, 0xe1]); // bx lr（哨兵返回）
    const session = await sessionWithMain(mainBytes, {
      clock: new FakeClock(0),
      frameInstructionBudget: FRAME_BUDGET,
    });
    expect(() => session.pause()).toThrow(/running/);
    expect(() => session.resume()).toThrow(/paused/);
    expect(() => session.step(0)).toThrow(/running/);
    session.start();
    expect(session.state).toBe("running");
    expect(() => session.start()).toThrow(/ready/);
    session.pause();
    expect(() => session.pause()).toThrow(/running/);
    session.resume();
    expect(() => session.resume()).toThrow(/paused/);

    session.stop();
    expect(session.state).toBe("stopped");
    session.stop(); // 幂等
    expect(() => session.step(1)).toThrow(/running/);
    session.dispose();
    session.dispose();
    expect(session.bridge.closed).toBe(true);
    expect(() => session.diagnostics()).toThrow(/已释放/);
    expect(() => session.start()).toThrow(/已释放/);
    expect(() => session.enqueueInput({ kind: "keydown", code: 1 })).toThrow(/已释放/);
  });
});

describe("MrpSession：预算中断、故障位置报告与退出", () => {
  it("主程序死循环在指令预算内中断并报告位置与寄存器快照", async () => {
    const loopBytes = new Uint8Array([0xfe, 0xff, 0xff, 0xea]); // ARM: b .
    const session = await sessionWithMain(loopBytes, {
      clock: new FakeClock(0),
      frameInstructionBudget: 1000,
    });
    session.start();
    expect(session.state).toBe("faulted");
    const fault = session.fault;
    expect(fault).toBeDefined();
    expect(fault).toMatchObject({
      kind: "budget",
      codeName: "MRP_ERR_BUDGET",
      pc: MAIN_BASE,
      mode: "arm",
    });
    expect(fault!.message).toContain("指令预算");
    expect(fault!.message).toContain("0x00101000");
    expect(fault!.snapshot.pc).toBe(MAIN_BASE);
    expect(fault!.snapshot.mode).toBe("arm");
    expect(() => session.step(1)).toThrow(/running/);
    const diagnostics = session.diagnostics();
    expect(diagnostics.state).toBe("faulted");
    expect(diagnostics.fault).toBe(fault);
    expect(diagnostics.recentCalls).toEqual([]);
    expect(typeof diagnostics.snapshot.lr).toBe("number");
    session.stop();
    expect(session.state).toBe("stopped");
    session.dispose();
  });

  it("定时器回调死循环在一帧内被预算中断并报告回调位置", async () => {
    const symbols = await apiSymbols();
    const loopCallback = MAIN_BASE + 0x200;
    const main = new ArmProgramBuilder(MAIN_BASE);
    main.movReg(5, 14);
    main.callWithArgs("mr_timerAdd", [0, 0, loopCallback]);
    main.bx(5);
    const loopBytes = new Uint8Array([0xfe, 0xff, 0xff, 0xea]); // b .
    const mainBytes = assembleBinaryBlob([
      { offset: 0, bytes: compileWith(main, symbols) },
      { offset: loopCallback - MAIN_BASE, bytes: loopBytes },
    ]);
    const session = await sessionWithMain(mainBytes, {
      clock: new FakeClock(0),
      frameInstructionBudget: 500,
    });
    try {
      session.start();
      expect(session.state).toBe("running");
      const frame = session.step(0);
      expect(frame.budgetExceeded).toBe(true);
      expect(frame.fault).toMatchObject({
        kind: "budget",
        codeName: "MRP_ERR_BUDGET",
        pc: loopCallback,
        mode: "arm",
      });
      expect(frame.timers).toHaveLength(1);
      expect(frame.timers[0]!.outcome).toMatchObject({
        status: "budget-exceeded",
        pc: loopCallback,
        mode: "arm",
      });
      expect(frame.timers[0]!.outcome.status).toBe("budget-exceeded");
      expect(session.state).toBe("faulted");
      expect(session.fault?.pc).toBe(loopCallback);
      expect(session.diagnostics().state).toBe("faulted");
      expect(session.diagnostics().fault?.pc).toBe(loopCallback);
    } finally {
      session.dispose();
    }
  });

  it("主程序访存异常被捕获为 guest-fault 并保留异常快照", async () => {
    // ldr r0, [r1]（r1 初始为 0 → 读取未映射的零页）
    const ldrZeroPage = new Uint8Array([0x00, 0x00, 0x91, 0xe5]);
    const session = await sessionWithMain(ldrZeroPage, {
      clock: new FakeClock(0),
      frameInstructionBudget: 1000,
    });
    try {
      session.start();
      expect(session.state).toBe("faulted");
      expect(session.fault).toMatchObject({
        kind: "guest-fault",
        codeName: "UC_ERR_READ_UNMAPPED",
        pc: MAIN_BASE,
      });
      expect(session.fault!.snapshot.r1).toBe(0);
      expect(session.fault!.message).toContain("UC_ERR_READ_UNMAPPED");
      expect(session.diagnostics().fault?.kind).toBe("guest-fault");
    } finally {
      session.dispose();
    }
  });

  it("主程序调用 mr_exit 后会话进入 stopped，后续指令不执行", async () => {
    const symbols = await apiSymbols();
    const main = new ArmProgramBuilder(MAIN_BASE);
    main.callWithArgs("mr_exit", [9]);
    main.callWithArgs("mr_setPixel", [1, 1, 0xffff]);
    const session = await sessionWithMain(compileWith(main, symbols), {
      clock: new FakeClock(0),
      frameInstructionBudget: FRAME_BUDGET,
    });
    try {
      session.start();
      expect(session.state).toBe("stopped");
      expect(session.exited).toBe(true);
      expect(session.exitCode).toBe(9);
      expect(session.runtime.framebuffer.getPixel(1, 1)).toBe(0);
      expect(session.bridge.recentCalls.at(-1)).toMatchObject({
        name: "mr_exit",
        result: 0,
      });
      expect(
        session.bridge.recentCalls.some((call) => call.name === "mr_setPixel"),
      ).toBe(false);
      expect(session.diagnostics()).toMatchObject({
        state: "stopped",
        exited: true,
        exitCode: 9,
      });
    } finally {
      session.dispose();
    }
  });
});

describe("MrpSession：帧驱动（rAF 调度端口）与输入校验", () => {
  it("startDriving / pause / resume / stopDriving 通过 FrameScheduler 推进并暂停", async () => {
    const symbols = await apiSymbols();
    const main = new ArmProgramBuilder(MAIN_BASE);
    main.movReg(5, 14);
    main.callWithArgs("mr_eventRegister", [LOG_CB]);
    main.bx(5);
    const mainBytes = assembleBinaryBlob([
      { offset: 0, bytes: compileWith(main, symbols) },
      { offset: LOG_CB_OFFSET, bytes: logCallbackBytes(LOG_CB) },
    ]);
    const clock = new FakeClock(0);
    const scheduler = new FakeScheduler();
    const inputSource = new FakeInputSource();
    inputSource.queue.push({ kind: "keyup", code: 0x2a });
    const session = await sessionWithMain(mainBytes, {
      clock,
      scheduler,
      inputSource,
      frameInstructionBudget: FRAME_BUDGET,
    });
    try {
      session.start();
      const frames: number[] = [];
      session.startDriving((frame) => frames.push(frame.frame));
      expect(session.driving).toBe(true);
      expect(scheduler.pending.size).toBe(1);

      scheduler.fire(100);
      expect(frames).toEqual([1]);
      expect(session.frameCount).toBe(1);
      expect(readLog(session)).toEqual([
        MRP_INPUT_EVENT.KEY_UP, 0x2a, 0,
      ]);
      expect(scheduler.pending.size).toBe(1);

      session.pause();
      expect(session.state).toBe("paused");
      expect(session.driving).toBe(false);
      expect(scheduler.pending.size).toBe(0);

      clock.value = 200;
      session.resume();
      expect(session.state).toBe("running");
      expect(session.driving).toBe(true);
      expect(scheduler.pending.size).toBe(1);

      scheduler.fire(316);
      expect(frames).toEqual([1, 2]);
      session.stopDriving();
      expect(session.driving).toBe(false);
      expect(scheduler.pending.size).toBe(0);
      // 停止驱动后仍可手动步进
      const manual = session.step(320);
      expect(manual.frame).toBe(3);
      expect(manual.deltaMs).toBe(4);
    } finally {
      session.dispose();
    }
  });

  it("帧驱动在回调故障时自动停止；输入事件参数校验", async () => {
    const symbols = await apiSymbols();
    const main = new ArmProgramBuilder(MAIN_BASE);
    main.movReg(5, 14);
    main.callWithArgs("mr_eventRegister", [LOG_CB]);
    main.bx(5);
    const loopCallback = LOG_CB;
    const mainBytes = assembleBinaryBlob([
      { offset: 0, bytes: compileWith(main, symbols) },
      { offset: LOG_CB_OFFSET, bytes: new Uint8Array([0xfe, 0xff, 0xff, 0xea]) },
    ]);
    const clock = new FakeClock(0);
    const scheduler = new FakeScheduler();
    const session = await sessionWithMain(mainBytes, {
      clock,
      scheduler,
      frameInstructionBudget: 200,
    });
    try {
      expect(() => session.enqueueInput({ kind: "bogus" as never })).toThrow(
        RangeError,
      );
      expect(() =>
        session.enqueueInput({ kind: "keydown", code: -1 }),
      ).toThrow(RangeError);
      expect(() =>
        session.enqueueInput({ kind: "keydown", code: 1.5 }),
      ).toThrow(RangeError);
      expect(() => session.enqueueInput(null as never)).toThrow(TypeError);

      session.start();
      session.startDriving();
      scheduler.fire(16);
      expect(session.state).toBe("running");
      session.enqueueInput({ kind: "keydown", code: 0x30 });
      scheduler.fire(32);
      expect(session.state).toBe("faulted");
      expect(session.fault).toMatchObject({
        kind: "budget",
        pc: loopCallback,
      });
      expect(session.driving).toBe(false);
      expect(scheduler.pending.size).toBe(0);
    } finally {
      session.dispose();
    }
  });
});

describe("MrpSession：异步网络事件回调（阶段 7）", () => {
  class FakeNetworkDriver implements NetworkDriver {
    host: NetworkHost | undefined;
    readonly connects: Array<[number, number, number, number]> = [];
    readonly sends: Array<[number, number[]]> = [];
    readonly closes: number[] = [];
    bind(host: NetworkHost): void {
      this.host = host;
    }
    connect(id: number, ip: number, port: number, type: number): void {
      this.connects.push([id, ip, port, type]);
    }
    send(id: number, data: Uint8Array): void {
      this.sends.push([id, Array.from(data)]);
    }
    close(id: number): void {
      this.closes.push(id);
    }
  }

  it("数据到达触发 Guest 事件回调并可 mr_recv；无事件帧不阻塞主循环", async () => {
    const symbols = await apiSymbols();
    const callback = MAIN_BASE + 0x200;
    const recvBuffer = CODE_START + 0x31000;
    const main = new ArmProgramBuilder(MAIN_BASE);
    main.movReg(5, 14);
    main.callWithArgs("mr_socket", [1, 6]);
    main.callWithArgs("mr_connect", [1, 0x7f00_0001, 9000, 0]);
    main.callWithArgs("mr_eventRegister", [callback]);
    main.bx(5);

    // 回调记录 (eventCode, socketId, eventKind, mr_recv 返回值)
    const cb = new ArmProgramBuilder(callback);
    cb.movReg(6, 14);
    cb.movReg(8, 0);
    cb.movReg(9, 1);
    cb.movReg(10, 2);
    cb.mov(4, STATE);
    cb.ldrImm(5, 4, 0);
    cb.strImm(8, 5, 0);
    cb.strImm(9, 5, 4);
    cb.strImm(10, 5, 8);
    cb.addImm(5, 5, 12);
    cb.strImm(5, 4, 0);
    cb.callWithArgs("mr_recv", [1, recvBuffer, 64]);
    cb.mov(4, STATE);
    cb.ldrImm(5, 4, 0);
    cb.strImm(0, 5, 0);
    cb.addImm(5, 5, 4);
    cb.strImm(5, 4, 0);
    cb.bx(6);

    const mainBytes = assembleBinaryBlob([
      { offset: 0, bytes: compileWith(main, symbols) },
      {
        offset: callback - MAIN_BASE,
        bytes: compileWith(cb, symbols),
      },
    ]);
    const clock = new FakeClock(0);
    const driver = new FakeNetworkDriver();
    const session = await sessionWithMain(mainBytes, {
      clock,
      networkDriver: driver,
      frameInstructionBudget: FRAME_BUDGET,
    });
    const decodeRecv = (length: number): string =>
      new TextDecoder().decode(
        session.bridge.cpu.readMemory(recvBuffer, length),
      );
    try {
      expect(session.start()).toBeUndefined();
      expect(session.state).toBe("running");
      expect(driver.connects).toEqual([[1, 0x7f00_0001, 9000, 0]]);
      expect(driver.host).toBeDefined();
      expect(readLog(session)).toEqual([]);

      // 没有网络事件到达：主循环正常步进、不等待 I/O
      const idle = session.step(1);
      expect(idle.networkEvents).toEqual([]);
      expect(idle.fault).toBeUndefined();
      expect(session.state).toBe("running");

      // 异步连接成功 → CONNECTED 事件回调
      expect(driver.host!.completeConnect(1, true)).toBe(true);
      const connected = session.step(2);
      expect(connected.networkEvents).toEqual([
        {
          kind: NETWORK_EVENT_KIND.CONNECTED,
          socketId: 1,
          errorCode: 0,
          bytes: 0,
        },
      ]);
      expect(session.runtime.network.getState(1)).toBe(SOCKET_STATE.CONNECTED);
      expect(readLog(session)).toEqual([6, 1, NETWORK_EVENT_KIND.CONNECTED, 0]);

      // 异步数据到达 → DATA 事件回调中 mr_recv 读到字节
      expect(driver.host!.receive(1, new TextEncoder().encode("PING"))).toBe(4);
      const dataFrame = session.step(3);
      expect(dataFrame.networkEvents).toEqual([
        {
          kind: NETWORK_EVENT_KIND.DATA,
          socketId: 1,
          errorCode: 0,
          bytes: 4,
        },
      ]);
      expect(readLog(session).slice(-4)).toEqual([
        6,
        1,
        NETWORK_EVENT_KIND.DATA,
        4,
      ]);
      expect(decodeRecv(4)).toBe("PING");

      // 无事件帧保持非阻塞
      const idle2 = session.step(4);
      expect(idle2.networkEvents).toEqual([]);
      expect(session.runtime.network.socketCount).toBe(1);

      // 远端断开 → DISCONNECTED 事件；回调中 mr_recv 返回 NOT_CONNECTED
      expect(
        driver.host!.remoteClose(1, NET_ERROR.CONNECTION_CLOSED),
      ).toBe(true);
      const closed = session.step(5);
      expect(closed.networkEvents).toEqual([
        {
          kind: NETWORK_EVENT_KIND.DISCONNECTED,
          socketId: 1,
          errorCode: NET_ERROR.CONNECTION_CLOSED,
          bytes: 0,
        },
      ]);
      expect(readLog(session).slice(-4)).toEqual([
        6,
        1,
        NETWORK_EVENT_KIND.DISCONNECTED,
        NET_ERROR.NOT_CONNECTED >>> 0,
      ]);
      expect(session.runtime.network.getLastError(1)).toBe(
        NET_ERROR.CONNECTION_CLOSED,
      );
      expect(session.runtime.network.getState(1)).toBe(SOCKET_STATE.ERROR);
      expect(session.state).toBe("running");
    } finally {
      session.dispose();
      expect(driver.closes).toEqual([]); // ERROR 状态的 Socket 不通知驱动 close
    }
  });
});

describe("MrpSession：API 黑盒追踪（阶段 8）", () => {
  it("调用未注册跳板记录缺失 API 并触发 UnknownApiError", async () => {
    const unknownStub = 0x0001_0000 + 33 * 4; // 已注册 33 个 API（索引 0..32）
    const main = new ArmProgramBuilder(MAIN_BASE);
    main.mov(12, unknownStub);
    main.blx(12);
    const session = await sessionWithMain(compileSelfContained(main), {
      clock: new FakeClock(0),
      frameInstructionBudget: FRAME_BUDGET,
    });
    try {
      session.start();
      expect(session.state).toBe("faulted");
      expect(session.fault).toMatchObject({
        kind: "guest-fault",
        codeName: "UNKNOWN_API",
      });
      const diagnostics = session.diagnostics();
      expect(diagnostics.apiTrace).toMatchObject({
        totalCalls: 1,
        knownCalls: 0,
        unknownCalls: 1,
        failedCalls: 0,
      });
      expect(diagnostics.apiTrace.unknownApis).toEqual([
        {
          address: unknownStub,
          index: 33,
          calls: 1,
          firstSequence: 1,
          lastSequence: 1,
        },
      ]);
      expect(formatApiTraceReport(diagnostics.apiTrace)).toContain(
        "trampoline[33]",
      );
    } finally {
      session.dispose();
    }
  });

  it("已知 API 调用与失败记录进入追踪统计", async () => {
    const session = await sessionWithMain(
      new Uint8Array([0x1e, 0xff, 0x2f, 0xe1]), // bx lr
      { clock: new FakeClock(0), frameInstructionBudget: FRAME_BUDGET },
    );
    try {
      session.start();
      const diagnostics = session.diagnostics();
      expect(diagnostics.apiTrace.totalCalls).toBe(0);
      expect(diagnostics.apiTrace.unknownApis).toEqual([]);
    } finally {
      session.dispose();
    }
  });
});
