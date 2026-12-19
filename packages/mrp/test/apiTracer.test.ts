/**
 * MRP 模拟器 —— API 黑盒追踪器测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  ApiTracer,
  MAX_TRACE_FAILURES,
  MAX_TRACE_UNKNOWN,
  formatApiTraceReport,
  type ApiCallRecord,
  type ApiTraceReport,
} from "../src/index.ts";

function call(record: Partial<ApiCallRecord> & Pick<ApiCallRecord, "sequence">): ApiCallRecord {
  return {
    sequence: record.sequence,
    address: record.address ?? 0x0001_0000,
    index: record.index ?? 0,
    name: record.name === undefined ? "mrc_malloc" : record.name,
    args: record.args ?? [],
    ...(record.result !== undefined ? { result: record.result } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}

describe("ApiTracer 聚合", () => {
  it("统计已知 / 缺失 / 失败调用并生成可读报告", () => {
    const tracer = new ApiTracer();
    tracer.record(call({ sequence: 1, name: "mrc_malloc", result: 0x0060_0000 }));
    tracer.record(call({ sequence: 2, name: "mr_clearScreen", index: 2, result: 0 }));
    tracer.record(
      call({ sequence: 3, name: "mr_clearScreen", index: 2, error: "bad args" }),
    );
    tracer.record(
      call({
        sequence: 4,
        name: null,
        index: 32,
        address: 0x0001_0080,
        error: "unknown-api",
      }),
    );
    tracer.record(
      call({
        sequence: 5,
        name: null,
        index: 33,
        address: 0x0001_0084,
        error: "unknown-api",
      }),
    );
    tracer.record(
      call({
        sequence: 6,
        name: null,
        index: 32,
        address: 0x0001_0080,
        error: "unknown-api",
      }),
    );

    const report = tracer.report();
    expect(report).toMatchObject({
      totalCalls: 6,
      knownCalls: 3,
      unknownCalls: 3,
      failedCalls: 1,
      droppedRecords: 0,
    });
    expect(report.usage.map((entry) => entry.name)).toEqual([
      "mr_clearScreen",
      "mrc_malloc",
    ]);
    expect(report.usage[0]).toMatchObject({
      name: "mr_clearScreen",
      calls: 2,
      failed: 1,
      lastSequence: 3,
      lastError: "bad args",
    });
    expect(report.usage[1]).toMatchObject({
      name: "mrc_malloc",
      calls: 1,
      failed: 0,
      lastResult: 0x0060_0000,
    });
    expect(report.unknownApis).toEqual([
      {
        address: 0x0001_0080,
        index: 32,
        calls: 2,
        firstSequence: 4,
        lastSequence: 6,
      },
      {
        address: 0x0001_0084,
        index: 33,
        calls: 1,
        firstSequence: 5,
        lastSequence: 5,
      },
    ]);
    expect(report.failures).toEqual([
      {
        name: "mr_clearScreen",
        message: "bad args",
        count: 1,
        lastSequence: 3,
      },
    ]);

    const text = formatApiTraceReport(report);
    expect(text).toContain("=== MRP API 黑盒追踪报告 ===");
    expect(text).toContain("总调用: 6（已知 API 3 / 缺失未注册跳板 3 / 失败 1）");
    expect(text).toContain("--- 缺失 / 未实现 API（未注册跳板）---");
    expect(text).toContain(
      "trampoline[32] @ 0x00010080: 调用 2 次（首次 #4，最近 #6）",
    );
    expect(text).toContain("mr_clearScreen: bad args（1 次，最近 #3）");
    expect(text).toContain("mr_clearScreen: calls=2 failed=1 lastError=bad args");
    expect(text).toContain("mrc_malloc: calls=1 failed=0 lastResult=0x00600000");
    expect(tracer.format()).toBe(text);
    // report() 返回副本，修改不影响内部状态
    (report.usage as unknown as Array<{ calls: number }>)[0]!.calls = 999;
    expect(tracer.report().usage[0]!.calls).toBe(2);
  });

  it("失败与未知条目聚合表有上限并计入 droppedRecords；reset 清空", () => {
    const tracer = new ApiTracer();
    for (let index = 0; index < MAX_TRACE_FAILURES + 10; index += 1) {
      tracer.record(
        call({
          sequence: index + 1,
          name: "mr_send",
          error: `failure-${index}`,
        }),
      );
    }
    let report = tracer.report();
    expect(report.failures).toHaveLength(MAX_TRACE_FAILURES);
    expect(report.droppedRecords).toBe(10);
    expect(report.knownCalls).toBe(MAX_TRACE_FAILURES + 10);
    expect(report.failedCalls).toBe(MAX_TRACE_FAILURES + 10);

    for (let index = 0; index < MAX_TRACE_UNKNOWN + 5; index += 1) {
      tracer.record(
        call({
          sequence: 1000 + index,
          name: null,
          index,
          address: 0x0001_0000 + index * 4,
          error: "unknown-api",
        }),
      );
    }
    report = tracer.report();
    expect(report.unknownApis).toHaveLength(MAX_TRACE_UNKNOWN);
    expect(report.droppedRecords).toBe(15);
    expect(report.unknownCalls).toBe(MAX_TRACE_UNKNOWN + 5);
    expect(formatApiTraceReport(report)).toContain("聚合表溢出丢弃条目: 15");

    tracer.reset();
    const empty: ApiTraceReport = tracer.report();
    expect(empty).toEqual({
      totalCalls: 0,
      knownCalls: 0,
      unknownCalls: 0,
      failedCalls: 0,
      droppedRecords: 0,
      usage: [],
      unknownApis: [],
      failures: [],
    });
    expect(tracer.format()).toContain("(无)");
  });
});
