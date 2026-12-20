/**
 * MRP 模拟器 —— 仿功能机 OS 模式（桌面 / 应用列表 / 选项菜单）的纯逻辑。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 *
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本模块不触碰 DOM / Vue：把样本库映射成已安装应用、维护九宫格选择与
 * 软键菜单，供 `App.vue`、测试与后续其他宿主复用。
 */

import type { SampleSummary } from "../storage.ts";

/** 桌面九宫格列数。 */
export const OS_GRID_COLUMNS = 3;

export const OS_STORE_APP_KEY = "store:apps";
export const OS_STORE_APP_NAME = "应用商店";

export type OsAppSource =
  | { readonly kind: "store" }
  | { readonly kind: "sample"; readonly sampleId: string };

/** 桌面上可启动的一个应用（应用商店或样本库中的 `.mrp`）。 */
export interface OsApp {
  /** 稳定标识：`store:apps` 或 `sample:<id>`。 */
  readonly key: string;
  /** 桌面显示名（去掉 `.mrp` 后缀）。 */
  readonly name: string;
  /** 原始文件名，用于加载提示与错误信息。 */
  readonly fileName: string;
  readonly size?: number;
  readonly source: OsAppSource;
}

export type OsDirection = "up" | "down" | "left" | "right";

export type OsMenuActionId =
  | "open"
  | "import"
  | "delete"
  | "refresh"
  | "home"
  | "exit-os";

export interface OsMenuAction {
  readonly id: OsMenuActionId;
  readonly label: string;
  readonly danger?: boolean;
}

/** 去掉 `.mrp` 后缀作为桌面显示名；空文件名回退为“未命名应用”。 */
export function displayNameFromFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (trimmed.length === 0) return "未命名应用";
  const withoutExtension = trimmed.replace(/\.mrp$/i, "");
  return withoutExtension.length > 0 ? withoutExtension : trimmed;
}

/** 把样本库映射成 OS 应用列表：应用商店固定首位，其后是样本库（保持给定顺序）。 */
export function buildOsApps(samples: readonly SampleSummary[]): OsApp[] {
  return [
    {
      key: OS_STORE_APP_KEY,
      name: OS_STORE_APP_NAME,
      fileName: "",
      source: { kind: "store" },
    },
    ...samples.map((sample): OsApp => ({
      key: `sample:${sample.id}`,
      name: displayNameFromFileName(sample.name),
      fileName: sample.name,
      size: sample.size,
      source: { kind: "sample", sampleId: sample.id },
    })),
  ];
}

/** 九宫格方向键移动；支持首尾循环。空列表返回 0。 */
export function moveOsSelection(
  current: number,
  count: number,
  direction: OsDirection,
  columns: number = OS_GRID_COLUMNS,
): number {
  if (count <= 0) return 0;
  const safeColumns = Math.max(1, Math.floor(columns));
  const index = Math.min(count - 1, Math.max(0, Math.floor(current)));
  switch (direction) {
    case "left":
      return index === 0 ? count - 1 : index - 1;
    case "right":
      return index === count - 1 ? 0 : index + 1;
    case "up": {
      if (index - safeColumns >= 0) return index - safeColumns;
      const column = index % safeColumns;
      let target = count - 1;
      while (target >= 0 && target % safeColumns !== column) target -= 1;
      return target >= 0 && target !== index ? target : index;
    }
    case "down": {
      if (index + safeColumns < count) return index + safeColumns;
      const column = index % safeColumns;
      const target = column < count ? column : index;
      return target !== index ? target : index;
    }
  }
}

/** 软键菜单动作：打开 / 导入必选，删除仅在选中样本库应用时出现。 */
export function osMenuActionsFor(app: OsApp | undefined): OsMenuAction[] {
  const actions: OsMenuAction[] = [];
  if (app !== undefined) {
    actions.push({
      id: "open",
      label: app.source.kind === "store" ? "打开应用商店" : "打开应用",
    });
  }
  actions.push({ id: "import", label: "导入 .mrp" });
  if (app?.source.kind === "sample") {
    actions.push({ id: "delete", label: "删除应用", danger: true });
  }
  actions.push({ id: "refresh", label: "刷新列表" });
  actions.push({ id: "home", label: "返回主页" });
  actions.push({ id: "exit-os", label: "退出功能机系统模式" });
  return actions;
}

/** 菜单内上下移动（首尾循环）。 */
export function moveOsMenuSelection(
  current: number,
  count: number,
  direction: "up" | "down",
): number {
  if (count <= 0) return 0;
  const index = Math.min(count - 1, Math.max(0, Math.floor(current)));
  if (direction === "up") return index === 0 ? count - 1 : index - 1;
  return index === count - 1 ? 0 : index + 1;
}

/** 桌面图标的文字：CJK 取首字，拉丁字母取前两位并大写。 */
export function appGlyph(name: string): string {
  const compact = name.trim().replace(/\s+/g, "");
  if (compact.length === 0) return "?";
  const first = [...compact][0]!;
  if ((first.codePointAt(0) ?? 0) >= 0x2e80) return first;
  return [...compact].slice(0, 2).join("").toUpperCase();
}

/** 根据应用 key 生成稳定的色相（0–359），用于图标底色。 */
export function appHue(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return hash % 360;
}

/** 状态栏时钟 `HH:MM`。 */
export function formatOsClock(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

const OS_WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"] as const;

/** 主页日期 `M月D日 周X`。 */
export function formatOsDate(date: Date): string {
  return `${date.getMonth() + 1}月${date.getDate()}日 周${OS_WEEKDAYS[date.getDay()]}`;
}
