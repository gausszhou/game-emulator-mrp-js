/**
 * MRP 模拟器 —— 浏览器 rAF 帧调度器测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { createBrowserRafScheduler, createRafScheduler } from "../src/rafScheduler.ts";

class FakeRafHost {
  nextHandle = 10;
  readonly pending = new Map<number, (timestamp: number) => void>();
  requestAnimationFrame(callback: (timestamp: number) => void): number {
    const handle = this.nextHandle++;
    this.pending.set(handle, callback);
    return handle;
  }
  cancelAnimationFrame(handle: number): void {
    this.pending.delete(handle);
  }
  fire(timestamp: number): void {
    const callbacks = [...this.pending.values()];
    this.pending.clear();
    for (const callback of callbacks) callback(timestamp);
  }
}

describe("浏览器 rAF 帧调度器", () => {
  it("request 透传 rAF 并返回句柄，cancel 取消调度，时间戳原样回调", () => {
    const host = new FakeRafHost();
    const scheduler = createRafScheduler(host);
    const seen: number[] = [];
    const handle = scheduler.request((timestamp) => seen.push(timestamp));
    expect(handle).toBe(10);
    expect(host.pending.size).toBe(1);
    host.fire(123.5);
    expect(seen).toEqual([123.5]);
    const handle2 = scheduler.request(() => seen.push(-1));
    scheduler.cancel(handle2);
    expect(host.pending.size).toBe(0);
    host.fire(999);
    expect(seen).toEqual([123.5]);
  });

  it("拒绝非法宿主与回调；全局 rAF 缺失时给出可读错误", () => {
    expect(() => createRafScheduler({} as never)).toThrow(TypeError);
    expect(() => createRafScheduler(null as never)).toThrow(TypeError);
    const host = new FakeRafHost();
    const scheduler = createRafScheduler(host);
    expect(() => scheduler.request(undefined as never)).toThrow(TypeError);

    const scope = globalThis as unknown as {
      requestAnimationFrame?: unknown;
      cancelAnimationFrame?: unknown;
    };
    const originalRequest = scope.requestAnimationFrame;
    const originalCancel = scope.cancelAnimationFrame;
    try {
      delete scope.requestAnimationFrame;
      delete scope.cancelAnimationFrame;
      expect(() => createBrowserRafScheduler()).toThrow(/requestAnimationFrame/);
      const globalHost = new FakeRafHost();
      scope.requestAnimationFrame = globalHost.requestAnimationFrame.bind(globalHost);
      scope.cancelAnimationFrame = globalHost.cancelAnimationFrame.bind(globalHost);
      const browserScheduler = createBrowserRafScheduler();
      const timestamps: number[] = [];
      browserScheduler.request((timestamp) => timestamps.push(timestamp));
      globalHost.fire(42);
      expect(timestamps).toEqual([42]);
    } finally {
      scope.requestAnimationFrame = originalRequest;
      scope.cancelAnimationFrame = originalCancel;
    }
  });
});
