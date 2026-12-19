/**
 * MRP 模拟器 —— API 黑盒追踪器（缺失 / 未实现接口与调用统计）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * `ApiTracer` 挂在 `AbiBridge` 的 `onApiCall` 回调上，对所有 API 调用（含未
 * 注册跳板触发的 `unknown-api` 记录与参数/返回地址错误）做**有界聚合**：
 *   - 已知 API：调用次数、失败次数、最近返回值 / 错误；
 *   - 缺失 API：按跳板下标 / 地址聚合（真实 MRP 直接调用未注册槽位时）：
 *     调用次数与首末序号；
 *   - 失败调用：按 `(API 名, 错误信息)` 聚合；
 *   - 聚合表有上限，溢出计入 `droppedRecords`，不随运行时长增长。
 *
 * 追踪器不保存完整调用流水（`bridge.recentCalls` 负责最近 N 条），因此可在
 * 每个会话中常驻开启。
 */

import type { ApiCallRecord } from "@gausszhou/mrp-core";

export const MAX_TRACE_FAILURES = 64;
export const MAX_TRACE_UNKNOWN = 256;

export interface ApiTraceUsage {
  readonly name: string;
  readonly calls: number;
  readonly failed: number;
  readonly lastSequence: number;
  readonly lastResult?: number;
  readonly lastError?: string;
}

export interface ApiTraceUnknown {
  readonly address: number;
  readonly index: number;
  readonly calls: number;
  readonly firstSequence: number;
  readonly lastSequence: number;
}

export interface ApiTraceFailure {
  readonly name: string;
  readonly message: string;
  readonly count: number;
  readonly lastSequence: number;
}

export interface ApiTraceReport {
  readonly totalCalls: number;
  readonly knownCalls: number;
  readonly unknownCalls: number;
  readonly failedCalls: number;
  /** 因聚合表上限未能记录的新条目数。 */
  readonly droppedRecords: number;
  readonly usage: readonly ApiTraceUsage[];
  readonly unknownApis: readonly ApiTraceUnknown[];
  readonly failures: readonly ApiTraceFailure[];
}

interface MutableUsage {
  readonly name: string;
  calls: number;
  failed: number;
  lastSequence: number;
  lastResult: number | undefined;
  lastError: string | undefined;
}

interface MutableUnknown {
  readonly address: number;
  readonly index: number;
  calls: number;
  readonly firstSequence: number;
  lastSequence: number;
}

interface MutableFailure {
  readonly name: string;
  readonly message: string;
  count: number;
  lastSequence: number;
}

function hex(value: number): string {
  return `0x${(value >>> 0).toString(16).padStart(8, "0")}`;
}

export class ApiTracer {
  #totalCalls = 0;
  #knownCalls = 0;
  #unknownCalls = 0;
  #failedCalls = 0;
  #droppedRecords = 0;
  readonly #usage = new Map<string, MutableUsage>();
  readonly #unknown = new Map<string, MutableUnknown>();
  readonly #failures = new Map<string, MutableFailure>();

  /** 记录一条桥接器 API 调用；非对象/缺字段记录被忽略。 */
  record(record: ApiCallRecord): void {
    this.#totalCalls += 1;
    if (record.name === null) {
      this.#unknownCalls += 1;
      const key = `${record.index}:${record.address}`;
      let unknown = this.#unknown.get(key);
      if (unknown === undefined) {
        if (this.#unknown.size >= MAX_TRACE_UNKNOWN) {
          this.#droppedRecords += 1;
          return;
        }
        unknown = {
          address: record.address >>> 0,
          index: record.index,
          calls: 0,
          firstSequence: record.sequence,
          lastSequence: record.sequence,
        };
        this.#unknown.set(key, unknown);
      }
      unknown.calls += 1;
      unknown.lastSequence = record.sequence;
      return;
    }
    this.#knownCalls += 1;
    let usage = this.#usage.get(record.name);
    if (usage === undefined) {
      usage = {
        name: record.name,
        calls: 0,
        failed: 0,
        lastSequence: record.sequence,
        lastResult: undefined,
        lastError: undefined,
      };
      this.#usage.set(record.name, usage);
    }
    usage.calls += 1;
    usage.lastSequence = record.sequence;
    if (record.error !== undefined) {
      this.#failedCalls += 1;
      usage.failed += 1;
      usage.lastError = record.error;
      const key = `${record.name}\u0000${record.error}`;
      let failure = this.#failures.get(key);
      if (failure === undefined) {
        if (this.#failures.size >= MAX_TRACE_FAILURES) {
          this.#droppedRecords += 1;
          return;
        }
        failure = {
          name: record.name,
          message: record.error,
          count: 0,
          lastSequence: record.sequence,
        };
        this.#failures.set(key, failure);
      }
      failure.count += 1;
      failure.lastSequence = record.sequence;
    } else {
      usage.lastResult = record.result;
      usage.lastError = undefined;
    }
  }

  /** 当前聚合快照（按次数 / 序号排序，返回副本）。 */
  report(): ApiTraceReport {
    return {
      totalCalls: this.#totalCalls,
      knownCalls: this.#knownCalls,
      unknownCalls: this.#unknownCalls,
      failedCalls: this.#failedCalls,
      droppedRecords: this.#droppedRecords,
      usage: [...this.#usage.values()]
        .map((entry) => ({
          name: entry.name,
          calls: entry.calls,
          failed: entry.failed,
          lastSequence: entry.lastSequence,
          ...(entry.lastResult !== undefined
            ? { lastResult: entry.lastResult }
            : {}),
          ...(entry.lastError !== undefined
            ? { lastError: entry.lastError }
            : {}),
        }))
        .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
      unknownApis: [...this.#unknown.values()]
        .map((entry) => ({ ...entry }))
        .sort((a, b) => a.index - b.index || a.address - b.address),
      failures: [...this.#failures.values()]
        .map((entry) => ({ ...entry }))
        .sort(
          (a, b) =>
            b.count - a.count ||
            a.name.localeCompare(b.name) ||
            a.message.localeCompare(b.message),
        ),
    };
  }

  /** 可读文本报告（用于 CLI / Issue / 诊断面板复制）。 */
  format(): string {
    return formatApiTraceReport(this.report());
  }

  /** 清空全部统计。 */
  reset(): void {
    this.#totalCalls = 0;
    this.#knownCalls = 0;
    this.#unknownCalls = 0;
    this.#failedCalls = 0;
    this.#droppedRecords = 0;
    this.#usage.clear();
    this.#unknown.clear();
    this.#failures.clear();
  }
}

/** 把追踪快照格式化为纯文本（中文，便于直接粘贴到 issue）。 */
export function formatApiTraceReport(report: ApiTraceReport): string {
  const lines: string[] = [
    "=== MRP API 黑盒追踪报告 ===",
    `总调用: ${report.totalCalls}（已知 API ${report.knownCalls} / 缺失未注册跳板 ${report.unknownCalls} / 失败 ${report.failedCalls}）`,
  ];
  if (report.droppedRecords > 0) {
    lines.push(`聚合表溢出丢弃条目: ${report.droppedRecords}`);
  }
  lines.push("", "--- 缺失 / 未实现 API（未注册跳板）---");
  if (report.unknownApis.length === 0) {
    lines.push("(无)");
  } else {
    for (const unknown of report.unknownApis) {
      lines.push(
        `trampoline[${unknown.index}] @ ${hex(unknown.address)}: 调用 ${unknown.calls} 次（首次 #${unknown.firstSequence}，最近 #${unknown.lastSequence}）`,
      );
    }
  }
  lines.push("", "--- 失败调用（异常记录）---");
  if (report.failures.length === 0) {
    lines.push("(无)");
  } else {
    for (const failure of report.failures) {
      lines.push(
        `${failure.name}: ${failure.message}（${failure.count} 次，最近 #${failure.lastSequence}）`,
      );
    }
  }
  lines.push("", "--- API 使用统计（按调用次数降序）---");
  if (report.usage.length === 0) {
    lines.push("(无)");
  } else {
    for (const usage of report.usage) {
      const outcome =
        usage.lastError !== undefined
          ? `lastError=${usage.lastError}`
          : usage.lastResult !== undefined
            ? `lastResult=${hex(usage.lastResult)}`
            : "lastResult=(void)";
      lines.push(
        `${usage.name}: calls=${usage.calls} failed=${usage.failed} ${outcome} lastSequence=#${usage.lastSequence}`,
      );
    }
  }
  return lines.join("\n");
}
