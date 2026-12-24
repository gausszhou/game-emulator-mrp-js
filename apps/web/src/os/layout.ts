/**
 * MRP 模拟器 —— 仿功能机 OS 模式纯几何布局（ADR-0024）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 *
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本模块保持无 DOM / 无 zrender：只根据逻辑屏幕尺寸与快照算矩形和文字位置，
 * 供 `renderer.ts` 绘制、Node 单测断言与后续宿主复用。坐标均为逻辑像素，
 * 与 Guest 屏幕同尺寸；宿主通过 CSS 缩放整屏。
 */

import type {
  OsShellSnapshot,
  OsChromeSnapshot,
} from "./snapshot.ts";

export interface OsRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type OsTextRole = "small" | "normal" | "large" | "display";

export interface OsTextLayout {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly align: "left" | "center" | "right";
  readonly verticalAlign: "top" | "middle" | "bottom";
  readonly role: OsTextRole;
  readonly width?: number;
  readonly overflow?: "truncate" | "break" | "breakAll";
  readonly lineOverflow?: "truncate" | "break" | "breakAll";
  readonly lineCount?: number;
}

export const OS_LAYOUT = {
  statusBarHeight: 20,
  softbarHeight: 20,
  headingHeight: 22,
  hintHeight: 14,
  gridPaddingX: 8,
  gridPaddingTop: 6,
  gridGapX: 4,
  gridGapY: 6,
  gridColumns: 3,
  appCellHeight: 62,
  appIconSize: 32,
  storeRowHeight: 34,
  storePaddingX: 7,
  storeGapY: 3,
  menuMargin: 8,
  menuItemHeight: 22,
  menuTitleHeight: 18,
} as const;

function clampRect(rect: OsRect, width: number, height: number): OsRect {
  const x = Math.max(0, Math.min(rect.x, width));
  const y = Math.max(0, Math.min(rect.y, height));
  return {
    x,
    y,
    width: Math.max(0, Math.min(rect.width, width - x)),
    height: Math.max(0, Math.min(rect.height, height - y)),
  };
}

export interface OsStatusBarLayout {
  readonly bar: OsRect;
  readonly signalBars: readonly OsRect[];
  readonly online: boolean;
  readonly clock: OsTextLayout;
  readonly batteryFrame: OsRect;
  readonly batteryCap: OsRect;
  readonly batteryFill: OsRect;
}

export function layoutOsStatusBar(
  screen: { readonly width: number; readonly height: number },
  chrome: OsChromeSnapshot,
): OsStatusBarLayout {
  const barHeight = Math.min(OS_LAYOUT.statusBarHeight, screen.height);
  const signalBars: OsRect[] = [];
  const barHeights = [2, 4, 6, 8];
  for (let index = 0; index < 4; index += 1) {
    const h = barHeights[index]!;
    signalBars.push({
      x: 7 + index * 3,
      y: Math.max(0, (barHeight - h) / 2),
      width: 2,
      height: h,
    });
  }
  const batteryWidth = 16;
  const batteryHeight = 8;
  const batteryX = Math.max(0, screen.width - 7 - batteryWidth);
  const batteryY = Math.max(0, (barHeight - batteryHeight) / 2);
  return {
    bar: { x: 0, y: 0, width: screen.width, height: barHeight },
    signalBars,
    online: chrome.online,
    clock: {
      text: chrome.clock,
      x: screen.width - 7 - batteryWidth - 5,
      y: barHeight / 2,
      align: "right",
      verticalAlign: "middle",
      role: "small",
    },
    batteryFrame: { x: batteryX, y: batteryY, width: batteryWidth, height: batteryHeight },
    batteryCap: {
      x: batteryX + batteryWidth,
      y: batteryY + 2,
      width: 2,
      height: 4,
    },
    batteryFill: {
      x: batteryX + 1,
      y: batteryY + 1,
      width: Math.max(0, batteryWidth - 4),
      height: batteryHeight - 2,
    },
  };
}

export interface OsSoftkeyBarLayout {
  readonly bar: OsRect;
  readonly separator: OsRect;
  readonly leftHit: OsRect;
  readonly rightHit: OsRect;
  readonly left: OsTextLayout;
  readonly right: OsTextLayout;
}

export function layoutOsSoftkeyBar(
  screen: { readonly width: number; readonly height: number },
  chrome: OsChromeSnapshot,
): OsSoftkeyBarLayout {
  const barHeight = Math.min(OS_LAYOUT.softbarHeight, screen.height);
  const barY = Math.max(0, screen.height - barHeight);
  const half = Math.floor(screen.width / 2);
  return {
    bar: { x: 0, y: barY, width: screen.width, height: barHeight },
    separator: { x: 0, y: barY, width: screen.width, height: 1 },
    leftHit: { x: 0, y: barY, width: half, height: barHeight },
    rightHit: { x: half, y: barY, width: screen.width - half, height: barHeight },
    left: {
      text: chrome.softkeyLeft,
      x: 8,
      y: barY + barHeight / 2,
      align: "left",
      verticalAlign: "middle",
      role: "small",
      width: Math.max(0, half - 12),
      overflow: "truncate",
      lineOverflow: "truncate",
      lineCount: 1,
    },
    right: {
      text: chrome.softkeyRight,
      x: screen.width - 8,
      y: barY + barHeight / 2,
      align: "right",
      verticalAlign: "middle",
      role: "small",
      width: Math.max(0, screen.width - half - 12),
      overflow: "truncate",
      lineOverflow: "truncate",
      lineCount: 1,
    },
  };
}

export function osContentArea(
  screen: { readonly width: number; readonly height: number },
): OsRect {
  const top = Math.min(OS_LAYOUT.statusBarHeight, screen.height);
  const bottom = Math.max(
    top,
    screen.height - Math.min(OS_LAYOUT.softbarHeight, screen.height),
  );
  return { x: 0, y: top, width: screen.width, height: Math.max(0, bottom - top) };
}

export interface OsHomeLayout {
  readonly content: OsRect;
  readonly clock: OsTextLayout;
  readonly date: OsTextLayout;
  readonly hint: OsTextLayout;
}

export function layoutOsHome(snapshot: OsShellSnapshot): OsHomeLayout {
  const content = osContentArea(snapshot.screen);
  const home = snapshot.home;
  const centerY = content.y + content.height / 2;
  return {
    content,
    clock: {
      text: home?.clock ?? snapshot.chrome.clock,
      x: snapshot.screen.width / 2,
      y: centerY - 14,
      align: "center",
      verticalAlign: "middle",
      role: "display",
    },
    date: {
      text: home?.date ?? "",
      x: snapshot.screen.width / 2,
      y: centerY + 14,
      align: "center",
      verticalAlign: "middle",
      role: "normal",
    },
    hint: {
      text: home?.hint ?? "按左软键 / OK 进入应用列表",
      x: snapshot.screen.width / 2,
      y: centerY + 34,
      align: "center",
      verticalAlign: "middle",
      role: "small",
    },
  };
}

export interface OsAppCellLayout {
  readonly index: number;
  readonly cell: OsRect;
  readonly highlight: OsRect;
  readonly icon: OsRect;
  readonly glyph: OsTextLayout;
  readonly name: OsTextLayout;
  readonly selected: boolean;
}

export interface OsAppsLayout {
  readonly content: OsRect;
  readonly heading: OsRect;
  readonly title: OsTextLayout;
  readonly subtitle: OsTextLayout;
  readonly cells: readonly OsAppCellLayout[];
  readonly emptyHint?: OsTextLayout;
}

export function layoutOsApps(snapshot: OsShellSnapshot): OsAppsLayout {
  const content = osContentArea(snapshot.screen);
  const apps = snapshot.apps;
  const heading: OsRect = {
    x: content.x,
    y: content.y,
    width: content.width,
    height: Math.min(OS_LAYOUT.headingHeight, content.height),
  };
  const titleText = apps?.title ?? "应用";
  const subtitleText = apps?.subtitle ?? "";
  // 标题与副标题并排：估算标题宽约每字 11px，副标题紧随其后。
  const titleWidth = Math.ceil([...titleText].length * 11);
  const title: OsTextLayout = {
    text: titleText,
    x: content.x + 10,
    y: heading.y + heading.height / 2,
    align: "left",
    verticalAlign: "middle",
    role: "normal",
  };
  const subtitle: OsTextLayout = {
    text: subtitleText,
    x: content.x + 10 + titleWidth + 5,
    y: heading.y + heading.height / 2,
    align: "left",
    verticalAlign: "middle",
    role: "small",
    width: Math.max(0, content.width - (10 + titleWidth + 5) - 10),
    overflow: "truncate",
    lineOverflow: "truncate",
    lineCount: 1,
  };

  const gridX = content.x + OS_LAYOUT.gridPaddingX;
  const gridY = heading.y + heading.height + OS_LAYOUT.gridPaddingTop;
  const gridWidth = Math.max(0, content.width - OS_LAYOUT.gridPaddingX * 2);
  const columns = OS_LAYOUT.gridColumns;
  const cellWidth = Math.max(
    0,
    Math.floor((gridWidth - OS_LAYOUT.gridGapX * (columns - 1)) / columns),
  );
  const cells: OsAppCellLayout[] = (apps?.apps ?? []).map((app, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const cell: OsRect = clampRect(
      {
        x: gridX + column * (cellWidth + OS_LAYOUT.gridGapX),
        y: gridY + row * (OS_LAYOUT.appCellHeight + OS_LAYOUT.gridGapY),
        width: cellWidth,
        height: OS_LAYOUT.appCellHeight,
      },
      snapshot.screen.width,
      snapshot.screen.height,
    );
    const iconSize = Math.min(OS_LAYOUT.appIconSize, cell.width, cell.height);
    const icon: OsRect = {
      x: cell.x + Math.max(0, (cell.width - iconSize) / 2),
      y: cell.y + 5,
      width: iconSize,
      height: iconSize,
    };
    return {
      index,
      cell,
      highlight: cell,
      icon,
      glyph: {
        text: app.glyph,
        x: icon.x + icon.width / 2,
        y: icon.y + icon.height / 2,
        align: "center",
        verticalAlign: "middle",
        role: "small",
      },
      name: {
        text: app.name,
        x: cell.x + cell.width / 2,
        y: icon.y + icon.height + 8,
        align: "center",
        verticalAlign: "top",
        role: "small",
        width: Math.max(0, cell.width - 4),
        overflow: "breakAll",
        lineOverflow: "truncate",
        lineCount: 2,
      },
      selected: app.selected,
    };
  });

  let emptyHint: OsTextLayout | undefined;
  if (apps !== undefined && apps.emptyHint.length > 0) {
    emptyHint = {
      text: apps.emptyHint,
      x: content.x + content.width / 2,
      y: content.y + content.height - OS_LAYOUT.hintHeight - 4,
      align: "center",
      verticalAlign: "middle",
      role: "small",
      width: Math.max(0, content.width - 20),
      overflow: "breakAll",
      lineOverflow: "truncate",
      lineCount: 2,
    };
  }

  return { content, heading, title, subtitle, cells, emptyHint };
}

export interface OsStoreRowLayout {
  readonly index: number;
  readonly row: OsRect;
  readonly highlight: OsRect;
  readonly icon: OsRect;
  readonly glyph: OsTextLayout;
  readonly name: OsTextLayout;
  readonly status: OsTextLayout;
  readonly action: OsRect;
  readonly actionText: OsTextLayout;
  readonly selected: boolean;
}

export interface OsStoreLayout {
  readonly content: OsRect;
  readonly heading: OsRect;
  readonly title: OsTextLayout;
  readonly subtitle: OsTextLayout;
  readonly rows: readonly OsStoreRowLayout[];
  readonly hint: OsTextLayout;
}

export function layoutOsStore(snapshot: OsShellSnapshot): OsStoreLayout {
  const content = osContentArea(snapshot.screen);
  const store = snapshot.store;
  const heading: OsRect = {
    x: content.x,
    y: content.y,
    width: content.width,
    height: Math.min(OS_LAYOUT.headingHeight, content.height),
  };
  const titleText = store?.title ?? "应用商店";
  const subtitleText = store?.subtitle ?? "";
  const titleWidth = Math.ceil([...titleText].length * 11);
  const listY = heading.y + heading.height + 4;
  const listHeight = Math.max(
    0,
    content.height - heading.height - OS_LAYOUT.hintHeight - 8,
  );
  const rows: OsStoreRowLayout[] = (store?.items ?? []).map((item, index) => {
    const row: OsRect = clampRect(
      {
        x: content.x + OS_LAYOUT.storePaddingX,
        y: listY + index * (OS_LAYOUT.storeRowHeight + OS_LAYOUT.storeGapY),
        width: Math.max(0, content.width - OS_LAYOUT.storePaddingX * 2),
        height: OS_LAYOUT.storeRowHeight,
      },
      snapshot.screen.width,
      snapshot.screen.height,
    );
    const iconSize = 24;
    const icon: OsRect = {
      x: row.x + 5,
      y: row.y + Math.max(0, (row.height - iconSize) / 2),
      width: iconSize,
      height: iconSize,
    };
    const bodyX = icon.x + icon.width + 6;
    const actionWidth = Math.max(24, [...item.action].length * 8 + 10);
    const action: OsRect = {
      x: Math.max(bodyX, row.x + row.width - actionWidth - 5),
      y: row.y + Math.max(0, (row.height - 14) / 2),
      width: actionWidth,
      height: 14,
    };
    const bodyWidth = Math.max(0, action.x - bodyX - 4);
    return {
      index,
      row,
      highlight: row,
      icon,
      glyph: {
        text: item.glyph,
        x: icon.x + icon.width / 2,
        y: icon.y + icon.height / 2,
        align: "center",
        verticalAlign: "middle",
        role: "small",
      },
      name: {
        text: item.name,
        x: bodyX,
        y: row.y + 9,
        align: "left",
        verticalAlign: "middle",
        role: "normal",
        width: bodyWidth,
        overflow: "truncate",
        lineOverflow: "truncate",
        lineCount: 1,
      },
      status: {
        text: item.status,
        x: bodyX,
        y: row.y + row.height - 8,
        align: "left",
        verticalAlign: "middle",
        role: "small",
        width: bodyWidth,
        overflow: "truncate",
        lineOverflow: "truncate",
        lineCount: 1,
      },
      action,
      actionText: {
        text: item.action,
        x: action.x + action.width / 2,
        y: action.y + action.height / 2,
        align: "center",
        verticalAlign: "middle",
        role: "small",
      },
      selected: item.selected,
    };
  });

  return {
    content,
    heading,
    title: {
      text: titleText,
      x: content.x + 10,
      y: heading.y + heading.height / 2,
      align: "left",
      verticalAlign: "middle",
      role: "normal",
    },
    subtitle: {
      text: subtitleText,
      x: content.x + 10 + titleWidth + 5,
      y: heading.y + heading.height / 2,
      align: "left",
      verticalAlign: "middle",
      role: "small",
      width: Math.max(
        0,
        content.width - (10 + titleWidth + 5) - 10,
      ),
      overflow: "truncate",
      lineOverflow: "truncate",
      lineCount: 1,
    },
    rows,
    hint: {
      text: store?.hint ?? "从在线地址下载 .mrp 并安装到样本库",
      x: content.x + content.width / 2,
      y: Math.min(
        content.y + content.height - 8,
        listY + listHeight + 8,
      ),
      align: "center",
      verticalAlign: "middle",
      role: "small",
      width: Math.max(0, content.width - 20),
      overflow: "truncate",
      lineOverflow: "truncate",
      lineCount: 1,
    },
  };
}

export interface OsMenuItemLayout {
  readonly index: number;
  readonly rect: OsRect;
  readonly text: OsTextLayout;
  readonly selected: boolean;
  readonly danger: boolean;
}

export interface OsMenuLayout {
  readonly panel: OsRect;
  readonly title: OsTextLayout;
  readonly titleRect: OsRect;
  readonly items: readonly OsMenuItemLayout[];
}

export function layoutOsMenu(snapshot: OsShellSnapshot): OsMenuLayout | undefined {
  const menu = snapshot.menu;
  if (menu === undefined) return undefined;
  const screen = snapshot.screen;
  const softbarTop = screen.height - OS_LAYOUT.softbarHeight;
  const panelX = OS_LAYOUT.menuMargin;
  const panelWidth = Math.max(0, screen.width - OS_LAYOUT.menuMargin * 2);
  const panelHeight =
    4 +
    OS_LAYOUT.menuTitleHeight +
    menu.items.length * OS_LAYOUT.menuItemHeight +
    4;
  const panelY = Math.max(
    OS_LAYOUT.statusBarHeight,
    softbarTop - 5 - panelHeight,
  );
  const panel: OsRect = { x: panelX, y: panelY, width: panelWidth, height: panelHeight };
  const titleRect: OsRect = {
    x: panelX + 4,
    y: panelY + 4,
    width: Math.max(0, panelWidth - 8),
    height: OS_LAYOUT.menuTitleHeight,
  };
  const items: OsMenuItemLayout[] = menu.items.map((item, index) => {
    const rect: OsRect = {
      x: panelX + 4,
      y: titleRect.y + titleRect.height + index * OS_LAYOUT.menuItemHeight,
      width: Math.max(0, panelWidth - 8),
      height: OS_LAYOUT.menuItemHeight,
    };
    return {
      index,
      rect,
      text: {
        text: item.label,
        x: rect.x + 6,
        y: rect.y + rect.height / 2,
        align: "left",
        verticalAlign: "middle",
        role: "normal",
        width: Math.max(0, rect.width - 12),
        overflow: "truncate",
        lineOverflow: "truncate",
        lineCount: 1,
      },
      selected: item.selected,
      danger: item.danger,
    };
  });
  return {
    panel,
    title: {
      text: menu.title,
      x: titleRect.x + 6,
      y: titleRect.y + titleRect.height / 2,
      align: "left",
      verticalAlign: "middle",
      role: "small",
      width: Math.max(0, titleRect.width - 12),
      overflow: "truncate",
      lineOverflow: "truncate",
      lineCount: 1,
    },
    titleRect,
    items,
  };
}
