/**
 * MRP 模拟器 —— 宿主控制快捷键解析（与 Guest 按键映射独立）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 快捷键统一带 Ctrl/Meta 修饰键，避免与 Guest 的方向键 / 数字键冲突
 * （Guest 输入绑定会忽略带修饰键的事件）。
 */

export type HostShortcutAction =
  | "toggle-run"
  | "reset"
  | "screenshot"
  | "zoom-in"
  | "zoom-out";

export interface HostShortcutEventLike {
  readonly key?: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
}

/** 解析宿主控制快捷键；不匹配返回 `undefined`。 */
export function resolveHostShortcut(
  event: HostShortcutEventLike,
): HostShortcutAction | undefined {
  if (event.ctrlKey !== true && event.metaKey !== true) return undefined;
  if (event.altKey === true) return undefined;
  const key = event.key ?? "";
  const lower = key.toLowerCase();
  if (lower === "enter") return "toggle-run";
  if (key === "Backspace") return "reset";
  if ((lower === "s" || lower === "S") && event.shiftKey === true) {
    return "screenshot";
  }
  if (key === "=" || key === "+") return "zoom-in";
  if (key === "-" || key === "_") return "zoom-out";
  return undefined;
}
