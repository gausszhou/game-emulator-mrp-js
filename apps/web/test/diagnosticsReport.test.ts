/**
 * MRP 模拟器 —— 诊断报告格式化测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import type { SessionDiagnostics } from "@gausszhou/mrp";
import { formatDiagnosticsReport } from "../src/diagnosticsReport.ts";

const snapshot = {
  r0: 0x1234,
  r1: 0,
  r2: 0,
  r3: 0,
  r4: 0,
  r5: 0,
  r6: 0,
  r7: 0,
  r8: 0,
  r9: 0,
  r10: 0,
  r11: 0,
  r12: 0,
  sp: 0x0100_0000,
  lr: 0x0001_ffff,
  pc: 0x0010_1000,
  cpsr: 0x4000_01d3,
  mode: "arm" as const,
  thumb: false,
};

const apiTrace = {
  totalCalls: 3,
  knownCalls: 2,
  unknownCalls: 1,
  failedCalls: 1,
  droppedRecords: 0,
  usage: [
    {
      name: "mr_clearScreen",
      calls: 2,
      failed: 1,
      lastSequence: 2,
      lastResult: 0,
    },
  ],
  unknownApis: [
    { address: 0x0001_0080, index: 32, calls: 1, firstSequence: 3, lastSequence: 3 },
  ],
  failures: [
    { name: "mr_clearScreen", message: "boom", count: 1, lastSequence: 2 },
  ],
};

describe("formatDiagnosticsReport", () => {
  it("Lua / 真实 ABI 路径输出真实扩展计数与扩展输出", () => {
    const diagnostics: SessionDiagnostics = {
      state: "running",
      frameCount: 120,
      exited: false,
      exitCode: undefined,
      recentCalls: [],
      heapLeaks: [],
      timersPending: 1,
      sockets: [],
      snapshot,
      guestCallStack: [],
      apiTrace,
      fault: undefined,
      modules: { main: "start.mr", extensions: ["mrc_loader.ext", "cfunction.ext"] },
      lua: {
        vmInstructions: 93,
        extensionImageLoads: 2,
        extensionGuestCalls: 46,
        extensionTimerRunning: true,
        firmwareTimerRunning: false,
        printedOutput: ["MEM-I:total:8388608", "cert error 25"],
        main: "start.mr",
        extensions: ["mrc_loader.ext", "cfunction.ext"],
      },
    };
    const text = formatDiagnosticsReport(diagnostics);
    expect(text).toContain("主程序: start.mr");
    expect(text).toContain("--- Lua / 真实 ABI ---");
    expect(text).toContain("Lua 指令: 93");
    expect(text).toContain("真实扩展加载: 2");
    expect(text).toContain("真实扩展调用: 46");
    expect(text).toContain("扩展定时器: 运行");
    expect(text).toContain("--- 扩展输出 ---");
    expect(text).toContain("MEM-I:total:8388608");
  });

  it("输出状态、故障、寄存器、API 调用、堆泄漏与 Socket", () => {
    const diagnostics: SessionDiagnostics = {
      state: "faulted",
      frameCount: 3,
      exited: false,
      exitCode: undefined,
      recentCalls: [
        {
          sequence: 1,
          address: 0x0001_0008,
          index: 2,
          name: "mr_clearScreen",
          args: [0x001f],
          result: 0,
        },
        {
          sequence: 2,
          address: 0x0001_0000,
          index: 0,
          name: "mrc_malloc",
          args: [0x20],
          error: "boom",
        },
        {
          sequence: 3,
          address: 0x0001_004c,
          index: 19,
          name: "mr_eventRegister",
          args: [],
        },
      ],
      heapLeaks: [
        {
          blockAddress: 0x0060_0000,
          payloadAddress: 0x0060_0008,
          payloadSize: 32,
          blockSize: 40,
          allocated: true,
        },
      ],
      timersPending: 2,
      sockets: [
        {
          id: 1,
          type: 1,
          protocol: 6,
          state: 2,
          remoteIp: 0xc0a8_0101,
          remotePort: 80,
          connectType: 0,
          rxAvailable: 5,
          txAvailable: 1,
          rxDroppedBytes: 0,
          lastError: 0,
        },
      ],
      snapshot,
      guestCallStack: [0x0010_1004, 0x0010_0200],
      apiTrace,
      fault: {
        kind: "guest-fault",
        message: "访存失败",
        codeName: "UC_ERR_READ_UNMAPPED",
        pc: 0x0010_1000,
        mode: "arm",
        snapshot,
      },
      modules: { main: "main.bin", extensions: ["mod.ext"] },
    };
    const text = formatDiagnosticsReport(diagnostics);
    expect(text).toContain("=== MRP 模拟器诊断报告 ===");
    expect(text).toContain("状态: faulted");
    expect(text).toContain("帧数: 3");
    expect(text).toContain("退出码: (无)");
    expect(text).toContain("主程序: main.bin");
    expect(text).toContain("扩展模块: mod.ext");
    expect(text).toContain("待触发定时器: 2");
    expect(text).toContain("--- 故障 ---");
    expect(text).toContain("故障代码: UC_ERR_READ_UNMAPPED");
    expect(text).toContain("故障位置: pc=0x00101000 mode=arm");
    expect(text).toContain("故障信息: 访存失败");
    expect(text).toContain("pc=0x00101000 mode=arm lr=0x0001ffff sp=0x01000000 cpsr=0x400001d3");
    expect(text).toContain("r0=0x00001234");
    expect(text).toContain("--- 疑似调用栈（栈上指向代码段的返回地址，2 个）---");
    expect(text).toContain("--- API 黑盒追踪（聚合）---");
    expect(text).toContain("总调用: 3（已知 API 2 / 缺失未注册跳板 1 / 失败 1）");
    expect(text).toContain("trampoline[32] @ 0x00010080: 调用 1 次");
    expect(text).toContain("mr_clearScreen: boom（1 次，最近 #2）");
    expect(text).toContain("0x00101004");
    expect(text).toContain("0x00100200");
    expect(text).toContain("#1 mr_clearScreen(0x0000001f) -> 0x00000000");
    expect(text).toContain("#2 mrc_malloc(0x00000020) error=boom");
    expect(text).toContain("#3 mr_eventRegister() -> (void)");
    expect(text).toContain("ptr=0x00600008 size=32 block=0x00600000 total=40");
    expect(text).toContain("#1 type=1 state=2 remote=0xc0a80101:80 rx=5 tx=1 err=0");
  });

  it("无故障 / 无调用 / 无泄漏 / 无 Socket 时输出占位", () => {
    const diagnostics: SessionDiagnostics = {
      state: "running",
      frameCount: 0,
      exited: false,
      exitCode: undefined,
      recentCalls: [],
      heapLeaks: [],
      timersPending: 0,
      sockets: [],
      snapshot,
      guestCallStack: [],
      apiTrace: {
        totalCalls: 0,
        knownCalls: 0,
        unknownCalls: 0,
        failedCalls: 0,
        droppedRecords: 0,
        usage: [],
        unknownApis: [],
        failures: [],
      },
      fault: undefined,
      modules: { main: "main.bin", extensions: [] },
    };
    const text = formatDiagnosticsReport(diagnostics);
    expect(text).toContain("--- 故障 ---\n(无)");
    expect(text).toContain("--- 最近 API 调用（0 条，旧→新）---\n(无)");
    expect(text).toContain("--- 堆泄漏（0 块）---\n(无)");
    expect(text).toContain("--- 疑似调用栈（栈上指向代码段的返回地址，0 个）---\n(无)");
    expect(text).toContain("--- Socket（0 个）---\n(无)");
    expect(text).toContain("扩展模块: (无)");
  });
});
