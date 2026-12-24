/**
 * MRP 模拟器 —— 仿功能机 OS 纯几何布局测试（ADR-0024）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { buildOsApps } from "../src/os/shell.ts";
import { OS_STORE_APPS } from "../src/os/store.ts";
import {
  buildOsSnapshot,
  type BuildOsSnapshotInput,
  type OsShellSnapshot,
} from "../src/os/snapshot.ts";
import {
  OS_LAYOUT,
  layoutOsApps,
  layoutOsHome,
  layoutOsMenu,
  layoutOsSoftkeyBar,
  layoutOsStatusBar,
  layoutOsStore,
  osContentArea,
  type OsRect,
} from "../src/os/layout.ts";

function input(overrides: Partial<BuildOsSnapshotInput> = {}): BuildOsSnapshotInput {
  return {
    view: "home",
    screenWidth: 240,
    screenHeight: 320,
    clock: "09:05",
    date: "12月24日 周四",
    online: true,
    apps: buildOsApps([
      { id: "s-a", name: "植物大战僵尸.mrp", size: 1, addedAt: 1 },
      { id: "s-b", name: "demo.mrp", size: 1, addedAt: 2 },
    ]),
    selectedAppIndex: 1,
    menuOpen: false,
    menuIndex: 0,
    storeEntries: OS_STORE_APPS,
    storeSelectedIndex: 0,
    storePhaseOf: () => "idle",
    storeErrorOf: () => undefined,
    ...overrides,
  };
}

function within(rect: OsRect, width: number, height: number): boolean {
  return (
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.width >= 0 &&
    rect.height >= 0 &&
    rect.x + rect.width <= width &&
    rect.y + rect.height <= height
  );
}

describe("osContentArea 与状态/软键栏", () => {
  it("内容区扣掉状态栏与软键栏", () => {
    expect(osContentArea({ width: 240, height: 320 })).toEqual({
      x: 0,
      y: OS_LAYOUT.statusBarHeight,
      width: 240,
      height: 320 - OS_LAYOUT.statusBarHeight - OS_LAYOUT.softbarHeight,
    });
  });

  it("状态栏信号条递增、时钟右对齐且电池在右缘", () => {
    const snap: OsShellSnapshot = buildOsSnapshot(input());
    const bar = layoutOsStatusBar(snap.screen, snap.chrome);
    expect(bar.bar).toEqual({ x: 0, y: 0, width: 240, height: 20 });
    expect(bar.signalBars.map((r) => r.height)).toEqual([2, 4, 6, 8]);
    expect(bar.clock.align).toBe("right");
    expect(bar.clock.text).toBe("09:05");
    expect(bar.batteryFrame.x + bar.batteryFrame.width).toBeLessThanOrEqual(240);
    expect(bar.online).toBe(true);
  });

  it("软键栏左右命中区平分整宽，文案对齐正确", () => {
    const snap: OsShellSnapshot = buildOsSnapshot(input());
    const soft = layoutOsSoftkeyBar(snap.screen, snap.chrome);
    expect(soft.bar.y).toBe(320 - OS_LAYOUT.softbarHeight);
    expect(soft.leftHit.width + soft.rightHit.width).toBe(240);
    expect(soft.left.text).toBe("菜单");
    expect(soft.right.text).toBe("商店");
    expect(soft.left.align).toBe("left");
    expect(soft.right.align).toBe("right");
  });

  it("小屏幕不越界", () => {
    const snap: OsShellSnapshot = buildOsSnapshot(
      input({ screenWidth: 90, screenHeight: 120 }),
    );
    const bar = layoutOsStatusBar(snap.screen, snap.chrome);
    const soft = layoutOsSoftkeyBar(snap.screen, snap.chrome);
    for (const rect of [bar.bar, bar.batteryFrame, soft.bar, soft.leftHit]) {
      expect(within(rect, 90, 120)).toBe(true);
    }
    expect(osContentArea(snap.screen).height).toBeGreaterThanOrEqual(0);
  });
});

describe("主页布局", () => {
  it("时钟大字居中，日期与提示依次在下方", () => {
    const snap: OsShellSnapshot = buildOsSnapshot(input());
    const home = layoutOsHome(snap);
    expect(home.clock.role).toBe("display");
    expect(home.clock.align).toBe("center");
    expect(home.clock.x).toBe(120);
    expect(home.date.y).toBeGreaterThan(home.clock.y);
    expect(home.hint.y).toBeGreaterThan(home.date.y);
    expect(home.hint.text).toContain("左软键");
  });
});

describe("应用列表布局", () => {
  it("九宫格三列排布，图标居中，选中透传", () => {
    const snap: OsShellSnapshot = buildOsSnapshot(input({ view: "apps" }));
    const layout = layoutOsApps(snap);
    expect(layout.cells).toHaveLength(3);
    expect(layout.title.text).toBe("应用");
    expect(layout.cells[0]?.selected).toBe(false);
    expect(layout.cells[1]?.selected).toBe(true);
    // 首行三格同 y 且 x 递增；图标落在格内中央水平带。
    expect(layout.cells[0]?.cell.y).toBe(layout.cells[1]?.cell.y);
    expect(layout.cells[1]!.cell.x).toBeGreaterThan(layout.cells[0]!.cell.x);
    expect(layout.cells[2]!.cell.x).toBeGreaterThan(layout.cells[1]!.cell.x);
    for (const cell of layout.cells) {
      expect(within(cell.cell, 240, 320)).toBe(true);
      expect(cell.icon.x).toBeGreaterThanOrEqual(cell.cell.x);
      expect(cell.glyph.text.length).toBeGreaterThan(0);
      expect(cell.name.text.length).toBeGreaterThan(0);
    }
    expect(layout.emptyHint).toBeUndefined();
  });

  it("空列表时出现空态提示", () => {
    const snap: OsShellSnapshot = buildOsSnapshot(
      input({ view: "apps", apps: buildOsApps([]) }),
    );
    const layout = layoutOsApps(snap);
    expect(layout.cells).toHaveLength(1);
    expect(layout.emptyHint?.text).toContain("导入");
  });
});

describe("商店布局", () => {
  it("五行纵向排布，动作框靠右，选中透传", () => {
    const snap: OsShellSnapshot = buildOsSnapshot(
      input({ view: "store", storeSelectedIndex: 2 }),
    );
    const layout = layoutOsStore(snap);
    expect(layout.rows).toHaveLength(5);
    expect(layout.title.text).toBe("应用商店");
    expect(layout.rows[2]?.selected).toBe(true);
    expect(layout.rows[0]!.row.y).toBeLessThan(layout.rows[1]!.row.y);
    for (const row of layout.rows) {
      expect(within(row.row, 240, 320)).toBe(true);
      expect(row.action.x).toBeGreaterThanOrEqual(row.icon.x + row.icon.width);
      expect(row.name.text.length).toBeGreaterThan(0);
    }
    expect(layout.hint.text).toContain("下载");
  });
});

describe("菜单布局", () => {
  it("无菜单返回 undefined；有菜单时面板贴软键栏上方", () => {
    expect(layoutOsMenu(buildOsSnapshot(input({ view: "apps" })))).toBeUndefined();
    const snap: OsShellSnapshot = buildOsSnapshot(
      input({ view: "apps", menuOpen: true }),
    );
    const menu = layoutOsMenu(snap);
    expect(menu).toBeDefined();
    expect(menu!.items).toHaveLength(6);
    expect(menu!.panel.height).toBe(
      4 + OS_LAYOUT.menuTitleHeight + 6 * OS_LAYOUT.menuItemHeight + 4,
    );
    expect(menu!.panel.y + menu!.panel.height).toBeLessThanOrEqual(320);
    expect(menu!.items[2]?.danger).toBe(true);
    expect(within(menu!.panel, 240, 320)).toBe(true);
  });
});
