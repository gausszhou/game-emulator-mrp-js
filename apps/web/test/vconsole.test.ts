/**
 * MRP 模拟器 —— vConsole 按需挂载 / 隐藏测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

class FakeVConsole {
  static instances: FakeVConsole[] = [];
  readonly options: unknown;
  readonly showSwitch = vi.fn();
  readonly hideSwitch = vi.fn();
  readonly hide = vi.fn();

  constructor(options: unknown) {
    this.options = options;
    FakeVConsole.instances.push(this);
  }
}

beforeEach(() => {
  vi.resetModules();
  FakeVConsole.instances = [];
  vi.doMock("vconsole", () => ({ default: FakeVConsole }));
});

describe("syncVConsole", () => {
  it("默认关闭时不加载；开启后只创建一个实例，关闭时隐藏而不销毁", async () => {
    const { syncVConsole } = await import("../src/vconsole.ts");

    syncVConsole(false);
    await Promise.resolve();
    expect(FakeVConsole.instances).toHaveLength(0);

    syncVConsole(true);
    await vi.waitFor(() => expect(FakeVConsole.instances).toHaveLength(1));
    const instance = FakeVConsole.instances[0]!;
    expect(instance.options).toEqual({ theme: "light" });

    syncVConsole(false);
    expect(instance.hide).toHaveBeenCalledTimes(1);
    expect(instance.hideSwitch).toHaveBeenCalledTimes(1);

    syncVConsole(true);
    expect(instance.showSwitch).toHaveBeenCalledTimes(1);
    expect(FakeVConsole.instances).toHaveLength(1);
  });
});
