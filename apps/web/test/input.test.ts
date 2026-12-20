/**
 * MRP 模拟器 —— 浏览器输入映射与采集测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  attachCanvasPointerInput,
  attachKeyboardInput,
  createKeyPressEvents,
  InputQueue,
  isEditableKeyboardTarget,
  KEYMAP_PROFILES,
  keyCodeFromKeyboardEvent,
  mapClientToScreen,
  MRP_KEY,
  VIRTUAL_KEYPAD,
  type KeyboardEventLike,
  type KeyboardEventTargetLike,
  type KeyboardTargetLike,
  type PointerEventLike,
  type PointerTargetLike,
} from "../src/input.ts";

describe("键盘码映射", () => {
  it("默认映射覆盖方向键 / Enter / Esc / 数字 / 字母 / 符号", () => {
    expect(keyCodeFromKeyboardEvent({ code: "ArrowUp" })).toBe(38);
    expect(keyCodeFromKeyboardEvent({ code: "ArrowDown" })).toBe(40);
    expect(keyCodeFromKeyboardEvent({ code: "ArrowLeft" })).toBe(37);
    expect(keyCodeFromKeyboardEvent({ code: "ArrowRight" })).toBe(39);
    expect(keyCodeFromKeyboardEvent({ code: "Enter" })).toBe(13);
    expect(keyCodeFromKeyboardEvent({ code: "Escape" })).toBe(27);
    expect(keyCodeFromKeyboardEvent({ code: "F1" })).toBe(MRP_KEY.SOFT_LEFT);
    expect(keyCodeFromKeyboardEvent({ code: "Digit5" })).toBe(53);
    expect(keyCodeFromKeyboardEvent({ code: "Numpad7" })).toBe(55);
    expect(keyCodeFromKeyboardEvent({ code: "KeyA", key: "a" })).toBe(65);
    expect(keyCodeFromKeyboardEvent({ code: "KeyJ", key: "j" })).toBe(74);
    expect(keyCodeFromKeyboardEvent({ code: "Unknown", key: "*" })).toBe(42);
    expect(keyCodeFromKeyboardEvent({ code: "Unknown", key: "#" })).toBe(35);
    expect(keyCodeFromKeyboardEvent({ code: "Unknown", key: "?" })).toBeUndefined();
    expect(keyCodeFromKeyboardEvent({ code: "F12", key: "F12" })).toBeUndefined();
  });

  it("WASD 映射把方向与确认 / 返回映射到对应键", () => {
    expect(KEYMAP_PROFILES.wasd.label).toContain("WASD");
    expect(keyCodeFromKeyboardEvent({ code: "KeyW" }, "wasd")).toBe(38);
    expect(keyCodeFromKeyboardEvent({ code: "KeyA" }, "wasd")).toBe(37);
    expect(keyCodeFromKeyboardEvent({ code: "KeyS" }, "wasd")).toBe(40);
    expect(keyCodeFromKeyboardEvent({ code: "KeyD" }, "wasd")).toBe(39);
    expect(keyCodeFromKeyboardEvent({ code: "KeyJ" }, "wasd")).toBe(13);
    expect(keyCodeFromKeyboardEvent({ code: "KeyK" }, "wasd")).toBe(27);
    expect(keyCodeFromKeyboardEvent({ code: "KeyW" }, "default")).toBe(87);
  });
});

describe("InputQueue 与键盘绑定", () => {
  class FakeKeyTarget implements KeyboardTargetLike {
    readonly listeners = new Map<string, Set<(event: KeyboardEventLike) => void>>();
    addEventListener(
      type: "keydown" | "keyup",
      listener: (event: KeyboardEventLike) => void,
    ): void {
      const set = this.listeners.get(type) ?? new Set();
      set.add(listener);
      this.listeners.set(type, set);
    }
    removeEventListener(
      type: "keydown" | "keyup",
      listener: (event: KeyboardEventLike) => void,
    ): void {
      this.listeners.get(type)?.delete(listener);
    }
    dispatch(type: "keydown" | "keyup", event: KeyboardEventLike): void {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
    count(): number {
      let total = 0;
      for (const set of this.listeners.values()) total += set.size;
      return total;
    }
  }

  it("按下 / 抬起写入队列，忽略重复与修饰键，可阻止默认行为与解绑", () => {
    const queue = new InputQueue();
    const target = new FakeKeyTarget();
    const prevented: string[] = [];
    const handle = attachKeyboardInput(target, queue);
    target.dispatch("keydown", {
      code: "ArrowUp",
      preventDefault: () => prevented.push("down"),
    });
    target.dispatch("keydown", { code: "ArrowUp", repeat: true });
    target.dispatch("keydown", {
      code: "KeyA",
      key: "a",
      ctrlKey: true,
    } as KeyboardEventLike);
    target.dispatch("keydown", { code: "F12", key: "F12" });
    target.dispatch("keyup", { code: "ArrowUp" });
    expect(queue.poll()).toEqual([
      { kind: "keydown", code: 38 },
      { kind: "keyup", code: 38 },
    ]);
    expect(prevented).toEqual(["down"]);
    expect(queue.size).toBe(0);
    expect(handle.keymap).toBe("default");
    handle.setKeymap("wasd");
    expect(handle.keymap).toBe("wasd");
    target.dispatch("keydown", { code: "KeyW" });
    expect(queue.poll()).toEqual([{ kind: "keydown", code: 38 }]);
    handle.detach();
    expect(target.count()).toBe(0);
    target.dispatch("keydown", { code: "ArrowDown" });
    expect(queue.size).toBe(0);
  });

  it("输入框与 vConsole 内部的按键不进入 Guest 队列，也不阻止默认行为", () => {
    const queue = new InputQueue();
    const target = new FakeKeyTarget();
    const prevented: string[] = [];
    const handle = attachKeyboardInput(target, queue);
    const event = (code: string, node: KeyboardEventTargetLike): KeyboardEventLike => ({
      code,
      target: node,
      preventDefault: () => prevented.push(code),
    });
    const textInput = { tagName: "INPUT" };
    const textarea = { tagName: "TEXTAREA" };
    const editable = { tagName: "DIV", isContentEditable: true };
    const consoleChild = {
      tagName: "SPAN",
      closest: (selector: string) =>
        selector.includes("#__vconsole") ? { id: "__vconsole" } : null,
    };
    const body = { tagName: "BODY", closest: () => null };

    target.dispatch("keydown", event("Digit1", textInput));
    target.dispatch("keydown", event("Digit2", textarea));
    target.dispatch("keydown", event("Digit3", editable));
    target.dispatch("keydown", event("Digit4", consoleChild));
    target.dispatch("keyup", event("Digit1", textInput));
    expect(queue.size).toBe(0);
    expect(prevented).toEqual([]);

    target.dispatch("keydown", event("Digit5", body));
    expect(queue.poll()).toEqual([{ kind: "keydown", code: 53 }]);
    expect(prevented).toEqual(["Digit5"]);
    handle.detach();
  });

  it("宿主拦截回调可以消费按键且仍阻止浏览器默认行为", () => {
    const queue = new InputQueue();
    const target = new FakeKeyTarget();
    const prevented: string[] = [];
    const intercepted: string[] = [];
    const handle = attachKeyboardInput(target, queue, {
      preventDefault: true,
      interceptKey: (kind, code) => {
        intercepted.push(`${kind}:${code}`);
        // OS 桌面只消费方向键 / 确认键，其余键照常进入 Guest 队列。
        return code === MRP_KEY.DOWN || code === MRP_KEY.ENTER;
      },
    });
    target.dispatch("keydown", {
      code: "ArrowDown",
      preventDefault: () => prevented.push("down"),
    });
    target.dispatch("keydown", { code: "ArrowDown", repeat: true });
    target.dispatch("keyup", {
      code: "ArrowDown",
      preventDefault: () => prevented.push("up"),
    });
    target.dispatch("keydown", { code: "ArrowUp" });
    expect(queue.poll()).toEqual([{ kind: "keydown", code: 38 }]);
    expect(prevented).toEqual(["down", "up"]);
    expect(intercepted).toEqual([
      "keydown:40",
      "keydown:40",
      "keyup:40",
      "keydown:38",
    ]);
    handle.detach();
  });

  it("isEditableKeyboardTarget 识别表单控件、contenteditable 与 vConsole", () => {
    expect(isEditableKeyboardTarget(null)).toBe(false);
    expect(isEditableKeyboardTarget(undefined)).toBe(false);
    expect(isEditableKeyboardTarget({})).toBe(false);
    expect(isEditableKeyboardTarget({ tagName: "input" })).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: "SELECT" })).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: "DIV", isContentEditable: false })).toBe(false);
    expect(
      isEditableKeyboardTarget({
        tagName: "SPAN",
        closest: (selector) => (selector.includes("#__vconsole") ? {} : null),
      }),
    ).toBe(true);
  });

  it("队列校验事件参数并支持 pushKey / pushPointer / clear", () => {
    const queue = new InputQueue();
    queue.pushKey("keydown", MRP_KEY.ENTER);
    queue.pushPointer("pointerdown", 3, 4, 1);
    expect(queue.size).toBe(2);
    expect(queue.poll()).toEqual([
      { kind: "keydown", code: 13 },
      { kind: "pointerdown", x: 3, y: 4, code: 1 },
    ]);
    expect(() => queue.push({ kind: "bogus" as never })).toThrow(RangeError);
    expect(() => queue.push({ kind: "keydown", code: -1 })).toThrow(RangeError);
    expect(() => queue.push({ kind: "keydown", code: 1.5 })).toThrow(RangeError);
    expect(() => queue.push(null as never)).toThrow(TypeError);
    queue.pushKey("keyup", 1);
    queue.clear();
    expect(queue.size).toBe(0);
  });
});

describe("坐标换算与指针绑定", () => {
  const rect = { left: 10, top: 20, width: 200, height: 100 };

  it("把 client 坐标映射为逻辑屏幕像素并裁剪", () => {
    expect(mapClientToScreen(110, 70, rect, 240, 320)).toEqual({ x: 120, y: 160 });
    expect(mapClientToScreen(110, 70, rect, 240, 320, false)).toEqual({ x: 120, y: 160 });
    expect(mapClientToScreen(0, 0, rect, 240, 320)).toEqual({ x: 0, y: 0 });
    expect(mapClientToScreen(9999, 9999, rect, 240, 320)).toEqual({ x: 239, y: 319 });
    expect(mapClientToScreen(9999, 9999, rect, 240, 320, false)).toEqual({
      x: Math.floor(((9999 - 10) / 200) * 240),
      y: Math.floor(((9999 - 20) / 100) * 320),
    });
    expect(mapClientToScreen(50, 50, { left: 0, top: 0, width: 0, height: 0 }, 240, 320)).toEqual({
      x: 0,
      y: 0,
    });
    expect(() => mapClientToScreen(Number.NaN, 0, rect, 240, 320)).toThrow(RangeError);
  });

  class FakePointerTarget implements PointerTargetLike {
    readonly listeners = new Map<string, Set<(event: PointerEventLike) => void>>();
    captured: number[] = [];
    addEventListener(type: string, listener: (event: PointerEventLike) => void): void {
      const set = this.listeners.get(type) ?? new Set();
      set.add(listener);
      this.listeners.set(type, set);
    }
    removeEventListener(type: string, listener: (event: PointerEventLike) => void): void {
      this.listeners.get(type)?.delete(listener);
    }
    getBoundingClientRect() {
      return rect;
    }
    setPointerCapture(pointerId: number): void {
      this.captured.push(pointerId);
    }
    dispatch(type: string, event: PointerEventLike): void {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
    count(): number {
      let total = 0;
      for (const set of this.listeners.values()) total += set.size;
      return total;
    }
  }

  it("按下捕获指针并派发坐标，拖动 / 抬起按 Pointer Events 转换", () => {
    const queue = new InputQueue();
    const target = new FakePointerTarget();
    const detach = attachCanvasPointerInput(target, queue, {
      screenWidth: 240,
      screenHeight: 320,
    });
    target.dispatch("pointermove", { clientX: 110, clientY: 70, pointerId: 1 });
    expect(queue.size).toBe(0); // 未按下时忽略移动
    target.dispatch("pointerdown", { clientX: 110, clientY: 70, button: 0, pointerId: 1 });
    target.dispatch("pointermove", { clientX: 210, clientY: 120, pointerId: 1 });
    target.dispatch("pointerup", { clientX: 210, clientY: 120, button: 0, pointerId: 1 });
    expect(target.captured).toEqual([1]);
    expect(queue.poll()).toEqual([
      { kind: "pointerdown", x: 120, y: 160, code: 0 },
      { kind: "pointermove", x: 239, y: 319, code: 0 },
      { kind: "pointerup", x: 239, y: 319, code: 0 },
    ]);
    detach();
    expect(target.count()).toBe(0);
  });

  it("虚拟按键面板与按键事件对", () => {
    const ids = VIRTUAL_KEYPAD.map((key) => key.id);
    expect(ids).toEqual(
      expect.arrayContaining(["up", "down", "left", "right", "enter", "back", "soft-left", "soft-right"]),
    );
    expect(VIRTUAL_KEYPAD.find((key) => key.id === "back")?.keyCode).toBe(27);
    expect(VIRTUAL_KEYPAD.find((key) => key.id === "enter")?.keyCode).toBe(13);
    expect(createKeyPressEvents(MRP_KEY.LEFT)).toEqual([
      { kind: "keydown", code: 37 },
      { kind: "keyup", code: 37 },
    ]);
  });
});
