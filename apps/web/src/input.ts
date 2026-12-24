/**
 * MRP 模拟器 —— 浏览器输入采集与按键映射。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 把键盘 / 指针事件转换为 `@gausszhou/mrp` 的 `InputEvent`：
 *   - `MRP_KEY` 定义合成 v1 按键码（返回 = 27、确认 = 13、方向键 37..40 等）；
 *   - `KEYMAP_PROFILES` 提供「默认方向键」与「WASD + J/K」两套键盘映射；
 *   - `InputQueue` 实现 `InputSource`，作为 DOM 事件与 `MrpSession` 之间的有界队列；
 *   - `attachKeyboardInput` / `attachCanvasPointerInput` 绑定 DOM 监听并返回解绑函数；
 *   - 虚拟按键面板使用同一 `MRP_KEY` 码，保证触屏 / 键盘 / 演练一致。
 */

import type {
  InputEvent,
  InputEventKind,
  InputSource,
} from "@gausszhou/mrp";

/** 合成 v1 按键码（与浏览器 `keyCode` 的常用值保持直观一致）。 */
export const MRP_KEY = {
  BACKSPACE: 8,
  TAB: 9,
  ENTER: 13,
  ESCAPE: 27,
  SPACE: 32,
  POUND: 35,
  STAR: 42,
  LEFT: 37,
  UP: 38,
  RIGHT: 39,
  DOWN: 40,
  DIGIT_0: 48,
  DIGIT_1: 49,
  DIGIT_2: 50,
  DIGIT_3: 51,
  DIGIT_4: 52,
  DIGIT_5: 53,
  DIGIT_6: 54,
  DIGIT_7: 55,
  DIGIT_8: 56,
  DIGIT_9: 57,
  SOFT_LEFT: 112,
  SOFT_RIGHT: 113,
} as const;

export type KeymapProfileId = "default" | "wasd";

export interface KeymapProfile {
  readonly id: KeymapProfileId;
  readonly label: string;
  /** `KeyboardEvent.code` → `MRP_KEY` 码。 */
  readonly mapping: Readonly<Record<string, number>>;
}

export const KEYMAP_PROFILES: Readonly<Record<KeymapProfileId, KeymapProfile>> = {
  default: {
    id: "default",
    label: "方向键 + Enter / Esc",
    mapping: {
      ArrowUp: MRP_KEY.UP,
      ArrowDown: MRP_KEY.DOWN,
      ArrowLeft: MRP_KEY.LEFT,
      ArrowRight: MRP_KEY.RIGHT,
      Enter: MRP_KEY.ENTER,
      Space: MRP_KEY.ENTER,
      Escape: MRP_KEY.ESCAPE,
      Backspace: MRP_KEY.BACKSPACE,
      Tab: MRP_KEY.TAB,
      F1: MRP_KEY.SOFT_LEFT,
      F2: MRP_KEY.SOFT_RIGHT,
    },
  },
  wasd: {
    id: "wasd",
    label: "WASD + J / K",
    mapping: {
      KeyW: MRP_KEY.UP,
      KeyS: MRP_KEY.DOWN,
      KeyA: MRP_KEY.LEFT,
      KeyD: MRP_KEY.RIGHT,
      KeyJ: MRP_KEY.ENTER,
      KeyK: MRP_KEY.ESCAPE,
      ArrowUp: MRP_KEY.UP,
      ArrowDown: MRP_KEY.DOWN,
      ArrowLeft: MRP_KEY.LEFT,
      ArrowRight: MRP_KEY.RIGHT,
      Enter: MRP_KEY.ENTER,
      Escape: MRP_KEY.ESCAPE,
      Backspace: MRP_KEY.BACKSPACE,
      F1: MRP_KEY.SOFT_LEFT,
      F2: MRP_KEY.SOFT_RIGHT,
    },
  },
};

const KEYCODE_ALIASES: Readonly<Record<string, number>> = {
  "*": MRP_KEY.STAR,
  "#": MRP_KEY.POUND,
  " ": MRP_KEY.SPACE,
  Enter: MRP_KEY.ENTER,
  Escape: MRP_KEY.ESCAPE,
  Backspace: MRP_KEY.BACKSPACE,
  Tab: MRP_KEY.TAB,
  ArrowLeft: MRP_KEY.LEFT,
  ArrowUp: MRP_KEY.UP,
  ArrowRight: MRP_KEY.RIGHT,
  ArrowDown: MRP_KEY.DOWN,
};

/**
 * 将浏览器键盘事件映射为 MRP 按键码；未映射返回 `undefined`。
 *
 * 先查 `keymap` 配置的 `code` 映射，再按 `Digit0..9` / `Numpad0..9` 映射数字，
 * 最后按 `key` 的别名与 ASCII 字母 / 数字兜底。
 */
export function keyCodeFromKeyboardEvent(
  event: { readonly code?: string; readonly key?: string },
  keymap: KeymapProfileId = "default",
): number | undefined {
  const profile = KEYMAP_PROFILES[keymap] ?? KEYMAP_PROFILES.default;
  const code = event.code ?? "";
  const mapped = profile.mapping[code];
  if (mapped !== undefined) return mapped;
  if (/^Digit(\d)$/.test(code)) {
    return MRP_KEY.DIGIT_0 + Number(code.slice(5));
  }
  if (/^Numpad(\d)$/.test(code)) {
    return MRP_KEY.DIGIT_0 + Number(code.slice(6));
  }
  if (/^Key([A-Z])$/.test(code)) {
    return code.charCodeAt(3);
  }
  const key = event.key ?? "";
  if (Object.hasOwn(KEYCODE_ALIASES, key)) return KEYCODE_ALIASES[key];
  if (key.length === 1) {
    const codePoint = key.toUpperCase().charCodeAt(0);
    if (
      (codePoint >= MRP_KEY.DIGIT_0 && codePoint <= MRP_KEY.DIGIT_9) ||
      (codePoint >= 65 && codePoint <= 90) ||
      codePoint === MRP_KEY.POUND ||
      codePoint === MRP_KEY.STAR
    ) {
      return codePoint;
    }
  }
  return undefined;
}

function validateEvent(event: InputEvent): InputEvent {
  if (typeof event !== "object" || event === null) {
    throw new TypeError("输入事件必须是对象");
  }
  if (
    event.kind !== "keydown" &&
    event.kind !== "keyup" &&
    event.kind !== "pointerdown" &&
    event.kind !== "pointerup" &&
    event.kind !== "pointermove"
  ) {
    throw new RangeError(`未知输入事件类型：${String(event.kind)}`);
  }
  for (const [label, value] of [
    ["code", event.code ?? 0],
    ["x", event.x ?? 0],
    ["y", event.y ?? 0],
  ] as const) {
    if (
      !Number.isInteger(value) ||
      value < 0 ||
      value > 0xffff_ffff
    ) {
      throw new RangeError(`${label} 必须是非负 32 位整数：${String(value)}`);
    }
  }
  return {
    kind: event.kind,
    ...(event.code !== undefined ? { code: event.code } : {}),
    ...(event.x !== undefined ? { x: event.x } : {}),
    ...(event.y !== undefined ? { y: event.y } : {}),
  };
}

/** 有界？不设上限的 FIFO 输入队列，实现 `pal` 的 `InputSource`。 */
export class InputQueue implements InputSource {
  readonly #queue: InputEvent[] = [];

  get size(): number {
    return this.#queue.length;
  }

  push(event: InputEvent): void {
    this.#queue.push(validateEvent(event));
  }

  pushKey(kind: "keydown" | "keyup", code: number): void {
    this.push({ kind, code });
  }

  pushPointer(
    kind: "pointerdown" | "pointerup" | "pointermove",
    x: number,
    y: number,
    code = 0,
  ): void {
    this.push({ kind, x, y, code });
  }

  poll(): readonly InputEvent[] {
    return this.#queue.splice(0);
  }

  clear(): void {
    this.#queue.length = 0;
  }
}

export interface RectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/**
 * 把浏览器 client 坐标换算为逻辑屏幕像素（原点左上，向下取整）。
 *
 * `clamp` 为 true（默认）时裁剪到屏幕范围内。
 */
export function mapClientToScreen(
  clientX: number,
  clientY: number,
  rect: RectLike,
  screenWidth: number,
  screenHeight: number,
  clamp = true,
): { readonly x: number; readonly y: number } {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
    throw new RangeError("指针坐标必须是有限数字");
  }
  if (
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return { x: 0, y: 0 };
  }
  let x = Math.floor(((clientX - rect.left) / rect.width) * screenWidth);
  let y = Math.floor(((clientY - rect.top) / rect.height) * screenHeight);
  if (clamp) {
    x = Math.min(screenWidth - 1, Math.max(0, x));
    y = Math.min(screenHeight - 1, Math.max(0, y));
  }
  return { x, y };
}

export interface KeyboardEventLike {
  readonly code?: string;
  readonly key?: string;
  readonly repeat?: boolean;
  readonly target?: KeyboardEventTargetLike | null;
  preventDefault?(): void;
}

export interface KeyboardEventTargetLike {
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
  closest?(selector: string): unknown;
}

export interface KeyboardTargetLike {
  addEventListener(
    type: "keydown" | "keyup",
    listener: (event: KeyboardEventLike) => void,
  ): void;
  removeEventListener(
    type: "keydown" | "keyup",
    listener: (event: KeyboardEventLike) => void,
  ): void;
}

export interface KeyboardInputOptions {
  readonly keymap?: KeymapProfileId;
  /** 是否阻止映射键的浏览器默认行为（方向键滚动 / 空格翻页），默认 true。 */
  readonly preventDefault?: boolean;
  /** 是否响应带修饰键的事件（Ctrl/Meta/Alt），默认 false。 */
  readonly allowModifiers?: boolean;
  /**
   * 宿主优先拦截回调：返回 true 表示该按键已被宿主（如 OS 模式桌面）消费，
   * 不再写入 Guest 输入队列。keydown / keyup 都会经过该回调。
   */
  readonly interceptKey?: (
    kind: "keydown" | "keyup",
    code: number,
    event: KeyboardEventLike,
  ) => boolean;
}

export interface KeyboardInputHandle {
  readonly keymap: KeymapProfileId;
  setKeymap(keymap: KeymapProfileId): void;
  detach(): void;
}

/** 绑定键盘事件到输入队列；返回可切换映射与解绑的句柄。 */
export function attachKeyboardInput(
  target: KeyboardTargetLike,
  queue: InputQueue,
  options: KeyboardInputOptions = {},
): KeyboardInputHandle {
  let keymap = options.keymap ?? "default";
  const preventDefault = options.preventDefault !== false;
  const allowModifiers = options.allowModifiers === true;
  const interceptKey = options.interceptKey;
  const onKeyDown = (event: KeyboardEventLike): void => {
    // 输入文字（设置表单、vConsole 命令框）时不能把按键拦截成 Guest 输入。
    if (isEditableKeyboardTarget(event.target)) return;
    if (!allowModifiers && hasModifier(event)) return;
    const code = keyCodeFromKeyboardEvent(event, keymap);
    if (code === undefined) return;
    if (preventDefault) event.preventDefault?.();
    if (event.repeat === true) {
      // 自动重复的 keydown 只交给宿主拦截（如 OS 桌面长按导航），不重复写入 Guest 队列。
      interceptKey?.("keydown", code, event);
      return;
    }
    if (interceptKey?.("keydown", code, event) === true) return;
    queue.push({ kind: "keydown", code });
  };
  const onKeyUp = (event: KeyboardEventLike): void => {
    if (isEditableKeyboardTarget(event.target)) return;
    const code = keyCodeFromKeyboardEvent(event, keymap);
    if (code === undefined) return;
    if (preventDefault) event.preventDefault?.();
    if (interceptKey?.("keyup", code, event) === true) return;
    queue.push({ kind: "keyup", code });
  };
  target.addEventListener("keydown", onKeyDown);
  target.addEventListener("keyup", onKeyUp);
  return {
    get keymap(): KeymapProfileId {
      return keymap;
    },
    setKeymap(next: KeymapProfileId): void {
      keymap = next;
    },
    detach(): void {
      target.removeEventListener("keydown", onKeyDown);
      target.removeEventListener("keyup", onKeyUp);
    },
  };
}

const EDITABLE_KEYBOARD_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);
/** 可编辑控件或 vConsole 内部的任意后代都算作“正在输入”。 */
const EDITABLE_KEYBOARD_SELECTOR =
  "input, textarea, select, [contenteditable], #__vconsole";

/**
 * 事件目标是否为正在输入的表单控件（含 contenteditable）或 vConsole 调试面板内部。
 *
 * 这些按键应当留给控件自身处理（输入文字、移动光标），不能拦截为 Guest 输入
 * 或宿主快捷键。目标可能不是元素（window / document / ShadowRoot），此时返回 false。
 */
export function isEditableKeyboardTarget(
  target: KeyboardEventTargetLike | null | undefined,
): boolean {
  if (typeof target !== "object" || target === null) return false;
  if (target.isContentEditable === true) return true;
  const tagName =
    typeof target.tagName === "string" ? target.tagName.toUpperCase() : "";
  if (EDITABLE_KEYBOARD_TAGS.has(tagName)) return true;
  if (typeof target.closest === "function") {
    try {
      return target.closest(EDITABLE_KEYBOARD_SELECTOR) !== null;
    } catch {
      // 非 DOM 元素的自造目标可能没有实现 closest；按非可编辑处理。
      return false;
    }
  }
  return false;
}

function hasModifier(event: KeyboardEventLike): boolean {
  const record = event as unknown as {
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
  };
  return record.ctrlKey === true || record.metaKey === true || record.altKey === true;
}

export interface PointerEventLike {
  readonly clientX: number;
  readonly clientY: number;
  readonly button?: number;
  readonly pointerId?: number;
  preventDefault?(): void;
}

export interface PointerTargetLike {
  addEventListener(
    type: "pointerdown" | "pointerup" | "pointermove" | "pointercancel",
    listener: (event: PointerEventLike) => void,
  ): void;
  removeEventListener(
    type: "pointerdown" | "pointerup" | "pointermove" | "pointercancel",
    listener: (event: PointerEventLike) => void,
  ): void;
  getBoundingClientRect(): RectLike;
  setPointerCapture?(pointerId: number): void;
}

export interface PointerInputOptions {
  readonly screenWidth: number;
  readonly screenHeight: number;
  /** 指针移动也产生 `pointermove`（默认仅在按下拖动期间产生）。 */
  readonly alwaysMove?: boolean;
  /** 返回 false 时忽略指针事件（功能机 OS 视图下抑制 Guest 指针，ADR-0024）。 */
  readonly enabled?: () => boolean;
}

/**
 * 绑定 Canvas 指针事件（鼠标 / 触摸统一为 Pointer Events）并换算为屏幕坐标。
 *
 * `pointerdown` 会尝试捕获指针，`pointerup` / `pointercancel` 释放；返回解绑函数。
 */
export function attachCanvasPointerInput(
  target: PointerTargetLike,
  queue: InputQueue,
  options: PointerInputOptions,
): () => void {
  const active = new Set<number>();
  const toScreen = (event: PointerEventLike): { x: number; y: number } => {
    const rect = target.getBoundingClientRect();
    return mapClientToScreen(
      event.clientX,
      event.clientY,
      rect,
      options.screenWidth,
      options.screenHeight,
    );
  };
  const onDown = (event: PointerEventLike): void => {
    if (options.enabled !== undefined && !options.enabled()) return;
    const pointerId = event.pointerId ?? 0;
    active.add(pointerId);
    target.setPointerCapture?.(pointerId);
    const { x, y } = toScreen(event);
    queue.pushPointer("pointerdown", x, y, event.button ?? 0);
    event.preventDefault?.();
  };
  const onMove = (event: PointerEventLike): void => {
    if (options.enabled !== undefined && !options.enabled()) return;
    if (!options.alwaysMove && !active.has(event.pointerId ?? 0)) return;
    const { x, y } = toScreen(event);
    queue.pushPointer("pointermove", x, y, 0);
  };
  const onUp = (event: PointerEventLike): void => {
    if (options.enabled !== undefined && !options.enabled()) return;
    const pointerId = event.pointerId ?? 0;
    active.delete(pointerId);
    const { x, y } = toScreen(event);
    queue.pushPointer("pointerup", x, y, event.button ?? 0);
    event.preventDefault?.();
  };
  target.addEventListener("pointerdown", onDown);
  target.addEventListener("pointermove", onMove);
  target.addEventListener("pointerup", onUp);
  target.addEventListener("pointercancel", onUp);
  return () => {
    target.removeEventListener("pointerdown", onDown);
    target.removeEventListener("pointermove", onMove);
    target.removeEventListener("pointerup", onUp);
    target.removeEventListener("pointercancel", onUp);
  };
}

export interface VirtualKeyDefinition {
  readonly id: string;
  readonly label: string;
  readonly keyCode: number;
  /** CSS grid 区域（可选提示）。 */
  readonly hint?: string;
}

/** 虚拟按键面板（触屏 / 鼠标点击）定义。 */
export const VIRTUAL_KEYPAD: readonly VirtualKeyDefinition[] = [
  { id: "soft-left", label: "左软键", keyCode: MRP_KEY.SOFT_LEFT },
  { id: "up", label: "▲", keyCode: MRP_KEY.UP },
  { id: "soft-right", label: "右软键", keyCode: MRP_KEY.SOFT_RIGHT },
  { id: "left", label: "◀", keyCode: MRP_KEY.LEFT },
  { id: "enter", label: "OK", keyCode: MRP_KEY.ENTER },
  { id: "right", label: "▶", keyCode: MRP_KEY.RIGHT },
  { id: "back", label: "返回", keyCode: MRP_KEY.ESCAPE },
  { id: "down", label: "▼", keyCode: MRP_KEY.DOWN },
  { id: "star", label: "*", keyCode: MRP_KEY.STAR },
] as const;

/** 创建单次按键的按下 / 抬起事件对（供虚拟按键或脚本注入使用）。 */
export function createKeyPressEvents(code: number): readonly InputEvent[] {
  return [
    { kind: "keydown", code },
    { kind: "keyup", code },
  ];
}

export function isInputEventKind(value: string): value is InputEventKind {
  return (
    value === "keydown" ||
    value === "keyup" ||
    value === "pointerdown" ||
    value === "pointerup" ||
    value === "pointermove"
  );
}
