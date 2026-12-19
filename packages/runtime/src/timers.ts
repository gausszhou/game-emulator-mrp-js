/**
 * MRP 模拟器 —— 定时器队列（高精度单调时钟驱动）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 队列按 `(dueAt, 插入顺序)` 排序；宿主主循环每帧调用 `runDue(now)` 触发到期
 * 回调。周期性定时器在到期被取出时重新排定 `dueAt = now + intervalMs`
 * （从触发时刻起算，暂停 / 时间跳跃后不会补发大量积压回调）。
 * 回调中取消自身（或其它定时器）会作用于已重新入队的条目。
 */

import type { Clock } from "@gausszhou/mrp-pal";

export interface TimerScheduleOptions {
  /** 周期（毫秒）；省略或 0 表示一次性定时器。 */
  readonly intervalMs?: number;
  /** 调试标签（不参与调度）。 */
  readonly label?: string;
}

export interface TimerInfo {
  readonly id: number;
  readonly dueAt: number;
  /** 0 表示一次性。 */
  readonly intervalMs: number;
  readonly label?: string;
}

export interface DueTimer extends TimerInfo {
  readonly callback: () => void;
}

interface TimerEntry {
  readonly id: number;
  dueAt: number;
  readonly intervalMs: number;
  readonly label?: string;
  readonly callback: () => void;
  /** 插入 / 重排顺序，用于同一时刻的稳定排序。 */
  readonly order: number;
}

function assertFiniteNumber(value: number, label: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`${label} 必须是有限数字：${String(value)}`);
  }
}

export class TimerQueue {
  readonly #clock: Clock;
  readonly #entries: TimerEntry[] = [];
  #nextId = 1;
  #nextOrder = 1;

  constructor(clock: Clock) {
    if (
      typeof clock !== "object" ||
      clock === null ||
      typeof clock.now !== "function"
    ) {
      throw new TypeError("TimerQueue 需要提供 now() 的 Clock");
    }
    this.#clock = clock;
  }

  get clock(): Clock {
    return this.#clock;
  }

  /** 当前时钟读数（毫秒）。 */
  now(): number {
    const value = this.#clock.now();
    assertFiniteNumber(value, "Clock.now() 返回值");
    return value;
  }

  get size(): number {
    return this.#entries.length;
  }

  /** 已排定定时器（按 `(dueAt, 顺序)` 排序，不含回调）。 */
  list(): TimerInfo[] {
    return [...this.#entries]
      .sort((a, b) => a.dueAt - b.dueAt || a.order - b.order)
      .map((entry) => this.#info(entry));
  }

  /** 最近一个到期时刻；队列为空时返回 `undefined`。 */
  nextDueAt(): number | undefined {
    if (this.#entries.length === 0) return undefined;
    let earliest = Infinity;
    for (const entry of this.#entries) {
      if (entry.dueAt < earliest) earliest = entry.dueAt;
    }
    return earliest;
  }

  /** 在 `now + delayMs` 时刻触发 `callback`；返回定时器 ID（从 1 递增）。 */
  schedule(
    delayMs: number,
    callback: () => void,
    options: TimerScheduleOptions = {},
  ): number {
    assertFiniteNumber(delayMs, "delayMs");
    if (delayMs < 0) {
      throw new RangeError(`delayMs 不能为负数：${delayMs}`);
    }
    return this.#insert(this.now() + delayMs, callback, options);
  }

  /** 在绝对时刻 `dueAt` 触发 `callback`（用于确定性测试 / 恢复）。 */
  scheduleAt(
    dueAt: number,
    callback: () => void,
    options: TimerScheduleOptions = {},
  ): number {
    assertFiniteNumber(dueAt, "dueAt");
    return this.#insert(dueAt, callback, options);
  }

  /** 取消指定定时器；找到并移除返回 `true`。 */
  cancel(id: number): boolean {
    const index = this.#entries.findIndex((entry) => entry.id === id);
    if (index === -1) return false;
    this.#entries.splice(index, 1);
    return true;
  }

  /** 清空全部定时器；返回被移除的数量。 */
  clear(): number {
    const count = this.#entries.length;
    this.#entries.length = 0;
    return count;
  }

  /**
   * 把所有已排定定时器的 `dueAt` 平移 `offsetMs` 毫秒（用于暂停 / 恢复时
   * 抵消暂停期间流逝的时钟，避免恢复后一次性触发大量积压回调）。
   *
   * 仅平移队列中尚未触发的条目；返回被平移的条目数。
   */
  shift(offsetMs: number): number {
    assertFiniteNumber(offsetMs, "offsetMs");
    if (this.#entries.length === 0) return 0;
    for (const entry of this.#entries) {
      entry.dueAt += offsetMs;
    }
    return this.#entries.length;
  }

  /**
   * 取出所有 `dueAt <= now` 的到期定时器并按顺序返回（不执行回调）。
   *
   * 周期定时器会以同一 ID 重新排定到 `now + intervalMs`；
   * 新排定的条目不会出现在本次返回中，即使其新到期时刻仍不大于 `now`。
   */
  takeDue(now: number = this.now()): DueTimer[] {
    assertFiniteNumber(now, "now");
    const due = this.#entries
      .filter((entry) => entry.dueAt <= now)
      .sort((a, b) => a.dueAt - b.dueAt || a.order - b.order);
    if (due.length === 0) return [];
    const dueIds = new Set(due.map((entry) => entry.id));
    for (let index = this.#entries.length - 1; index >= 0; index -= 1) {
      if (dueIds.has(this.#entries[index]!.id)) {
        this.#entries.splice(index, 1);
      }
    }
    const fired: DueTimer[] = [];
    for (const entry of due) {
      fired.push(this.#info(entry));
      if (entry.intervalMs > 0) {
        this.#entries.push({
          ...entry,
          dueAt: now + entry.intervalMs,
          order: this.#nextOrder++,
        });
      }
    }
    return fired;
  }

  /**
   * 取出并依次执行到期回调，返回被触发的定时器列表。
   *
   * 回调抛出异常时该异常向上传播（已取出的其余条目不再执行，周期条目已重排）。
   */
  runDue(now: number = this.now()): DueTimer[] {
    const due = this.takeDue(now);
    for (const timer of due) {
      timer.callback();
    }
    return due;
  }

  #insert(
    dueAt: number,
    callback: () => void,
    options: TimerScheduleOptions,
  ): number {
    if (typeof callback !== "function") {
      throw new TypeError("定时器回调必须是函数");
    }
    const intervalMs = options.intervalMs ?? 0;
    assertFiniteNumber(intervalMs, "intervalMs");
    if (intervalMs < 0) {
      throw new RangeError(`intervalMs 不能为负数：${intervalMs}`);
    }
    if (options.label !== undefined && typeof options.label !== "string") {
      throw new TypeError("定时器 label 必须是字符串");
    }
    const id = this.#nextId++;
    this.#entries.push({
      id,
      dueAt,
      intervalMs,
      ...(options.label !== undefined ? { label: options.label } : {}),
      callback,
      order: this.#nextOrder++,
    });
    return id;
  }

  #info(entry: TimerEntry): DueTimer {
    return {
      id: entry.id,
      dueAt: entry.dueAt,
      intervalMs: entry.intervalMs,
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      callback: entry.callback,
    };
  }
}
