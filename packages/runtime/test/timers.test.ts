/**
 * MRP 模拟器 —— 定时器队列测试（阶段 4）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import type { Clock } from "@gausszhou/mrp-pal";
import { TimerQueue } from "../src/index.ts";

class FakeClock implements Clock {
  value: number;
  constructor(value = 0) {
    this.value = value;
  }
  now(): number {
    return this.value;
  }
}

describe("定时器队列", () => {
  it("按到期时刻与插入顺序触发回调（阶段 4 验收）", () => {
    const clock = new FakeClock(0);
    const queue = new TimerQueue(clock);
    const firedAt: string[] = [];
    const a = queue.schedule(
      10,
      () => {
        firedAt.push(`a@${clock.now()}`);
      },
      { label: "a" },
    );
    const b = queue.schedule(5, () => {
      firedAt.push(`b@${clock.now()}`);
    });
    const c = queue.schedule(10, () => {
      firedAt.push(`c@${clock.now()}`);
    });
    expect([a, b, c]).toEqual([1, 2, 3]);
    expect(queue.size).toBe(3);
    expect(queue.list().map((timer) => timer.label ?? timer.id)).toEqual([
      b,
      "a",
      c,
    ]);
    expect(queue.nextDueAt()).toBe(5);

    clock.value = 4;
    expect(queue.runDue()).toEqual([]);

    clock.value = 5;
    expect(queue.runDue().map((timer) => timer.id)).toEqual([b]);
    expect(firedAt).toEqual(["b@5"]);

    clock.value = 10;
    const due = queue.runDue();
    expect(due.map((timer) => timer.id)).toEqual([a, c]);
    expect(due[0]).toMatchObject({ dueAt: 10, intervalMs: 0, label: "a" });
    expect(firedAt).toEqual(["b@5", "a@10", "c@10"]);
    expect(queue.size).toBe(0);
    expect(queue.nextDueAt()).toBeUndefined();
  });

  it("周期定时器从触发时刻重排，不补发积压；回调中可取消自身", () => {
    const clock = new FakeClock(0);
    const queue = new TimerQueue(clock);
    const times: number[] = [];
    let id = 0;
    id = queue.schedule(
      10,
      () => {
        times.push(clock.now());
        if (times.length === 2) {
          expect(queue.cancel(id)).toBe(true);
        }
      },
      { intervalMs: 5 },
    );
    expect(queue.list()[0]).toMatchObject({ id, dueAt: 10, intervalMs: 5 });

    clock.value = 10;
    expect(queue.runDue().map((timer) => timer.dueAt)).toEqual([10]);
    expect(queue.list()[0]).toMatchObject({ id, dueAt: 15, intervalMs: 5 });

    clock.value = 14;
    expect(queue.runDue()).toEqual([]);

    // 时间大幅跳跃：只触发一次，下一次从当前时刻起算
    clock.value = 100;
    expect(queue.runDue().map((timer) => timer.dueAt)).toEqual([15]);
    expect(times).toEqual([10, 100]);
    expect(queue.size).toBe(0);
  });

  it("takeDue 只取不执行，runDue 才调用回调", () => {
    const clock = new FakeClock(3);
    const queue = new TimerQueue(clock);
    let calls = 0;
    queue.schedule(1, () => {
      calls += 1;
    });
    queue.schedule(0, () => {
      calls += 1;
    });
    const due = queue.takeDue(5);
    expect(due.map((timer) => timer.dueAt)).toEqual([3, 4]);
    expect(calls).toBe(0);
    expect(queue.size).toBe(0);

    queue.scheduleAt(1, () => {
      calls += 1;
    });
    const ran = queue.runDue(3);
    expect(ran).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it("取消、清空、nextDueAt 与稳定排序", () => {
    const clock = new FakeClock(0);
    const queue = new TimerQueue(clock);
    const order: number[] = [];
    const first = queue.scheduleAt(10, () => order.push(1));
    const second = queue.scheduleAt(10, () => order.push(2));
    const third = queue.scheduleAt(10, () => order.push(3));
    queue.scheduleAt(2, () => order.push(0));
    expect(queue.cancel(second)).toBe(true);
    expect(queue.cancel(second)).toBe(false);
    expect(queue.cancel(999)).toBe(false);
    expect(queue.list().map((timer) => timer.id)).toEqual([4, first, third]);
    expect(queue.size).toBe(3);
    queue.runDue(10);
    expect(order).toEqual([0, 1, 3]);
    expect(queue.clear()).toBe(0);

    queue.scheduleAt(5, () => undefined);
    queue.scheduleAt(6, () => undefined);
    expect(queue.clear()).toBe(2);
    expect(queue.size).toBe(0);
    expect(queue.nextDueAt()).toBeUndefined();
  });

  it("参数校验", () => {
    expect(() => new TimerQueue(undefined as never)).toThrow(TypeError);
    expect(() => new TimerQueue({} as never)).toThrow(TypeError);
    const clock = new FakeClock(0);
    const queue = new TimerQueue(clock);
    expect(() => queue.schedule(-1, () => undefined)).toThrow(RangeError);
    expect(() => queue.schedule(Number.NaN, () => undefined)).toThrow(RangeError);
    expect(() => queue.schedule(Infinity, () => undefined)).toThrow(RangeError);
    expect(() => queue.schedule(1, undefined as never)).toThrow(TypeError);
    expect(() =>
      queue.schedule(1, () => undefined, { intervalMs: -2 }),
    ).toThrow(RangeError);
    expect(() =>
      queue.schedule(1, () => undefined, { intervalMs: Number.NaN }),
    ).toThrow(RangeError);
    expect(() =>
      queue.schedule(1, () => undefined, { label: 7 as never }),
    ).toThrow(TypeError);
    expect(() => queue.scheduleAt(Number.POSITIVE_INFINITY, () => undefined)).toThrow(
      RangeError,
    );
    expect(() => queue.takeDue(Number.NaN)).toThrow(RangeError);
    expect(queue.size).toBe(0);
  });

  it("shift 整体平移未触发定时器的到期时刻（暂停 / 恢复）", () => {
    const clock = new FakeClock(0);
    const queue = new TimerQueue(clock);
    queue.scheduleAt(10, () => undefined);
    const periodic = queue.scheduleAt(20, () => undefined, { intervalMs: 5 });
    expect(queue.shift(100)).toBe(2);
    expect(queue.list().map((timer) => [timer.id, timer.dueAt])).toEqual([
      [1, 110],
      [periodic, 120],
    ]);
    expect(queue.takeDue(109)).toEqual([]);
    expect(queue.takeDue(110).map((timer) => timer.id)).toEqual([1]);
    expect(queue.shift(0)).toBe(1);
    expect(() => queue.shift(Number.NaN)).toThrow(RangeError);
    queue.clear();
    expect(queue.shift(50)).toBe(0);
  });
});
