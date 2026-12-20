/**
 * MRP 模拟器 —— 功能机系统模式 / 直接模式的偏好读写。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 *
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 默认进入功能机系统模式（`os`）；只有显式保存过 `direct` 才进入直接模式。
 * 旧版本自动写入的 `mrp:os-mode` 不再读取，避免升级后沿用旧默认值。
 */

export type UiMode = "os" | "direct";

export const UI_MODE_STORAGE_KEY = "mrp:ui-mode";

export interface UiModeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function readUiMode(storage: UiModeStorage | undefined): UiMode {
  try {
    return storage?.getItem(UI_MODE_STORAGE_KEY) === "direct" ? "direct" : "os";
  } catch {
    return "os";
  }
}

export function writeUiMode(storage: UiModeStorage | undefined, mode: UiMode): void {
  try {
    storage?.setItem(UI_MODE_STORAGE_KEY, mode);
  } catch {
    // 隐私模式等场景下存储不可写；本次会话内仍保持内存中的模式。
  }
}

export function uiModeLabel(mode: UiMode): string {
  return mode === "os" ? "功能机系统模式" : "直接模式";
}
