/**
 * MRP 模拟器 —— 宿主控制快捷键解析测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { resolveHostShortcut } from "../src/shortcuts.ts";

describe("宿主控制快捷键", () => {
  it("映射 Ctrl/Meta 组合键", () => {
    expect(resolveHostShortcut({ key: "Enter", ctrlKey: true })).toBe("toggle-run");
    expect(resolveHostShortcut({ key: "Enter", metaKey: true })).toBe("toggle-run");
    expect(resolveHostShortcut({ key: "Backspace", ctrlKey: true })).toBe("reset");
    expect(resolveHostShortcut({ key: "S", ctrlKey: true, shiftKey: true })).toBe(
      "screenshot",
    );
    expect(resolveHostShortcut({ key: "=", ctrlKey: true })).toBe("zoom-in");
    expect(resolveHostShortcut({ key: "+", ctrlKey: true })).toBe("zoom-in");
    expect(resolveHostShortcut({ key: "-", ctrlKey: true })).toBe("zoom-out");
    expect(resolveHostShortcut({ key: "_", metaKey: true })).toBe("zoom-out");
  });

  it("不带修饰键 / 带 Alt / 普通按键不触发宿主快捷键", () => {
    expect(resolveHostShortcut({ key: "Enter" })).toBeUndefined();
    expect(resolveHostShortcut({ key: "=" })).toBeUndefined();
    expect(resolveHostShortcut({ key: "Enter", ctrlKey: true, altKey: true })).toBeUndefined();
    expect(resolveHostShortcut({ key: "s", ctrlKey: true })).toBeUndefined();
    expect(resolveHostShortcut({ key: "a", ctrlKey: true })).toBeUndefined();
    expect(resolveHostShortcut({ ctrlKey: true })).toBeUndefined();
  });
});
