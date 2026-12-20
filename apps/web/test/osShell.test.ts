/**
 * MRP 模拟器 —— 仿功能机 OS 模式纯逻辑测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  appGlyph,
  appHue,
  buildOsApps,
  displayNameFromFileName,
  formatOsClock,
  formatOsDate,
  moveOsMenuSelection,
  moveOsSelection,
  OS_GRID_COLUMNS,
  OS_STORE_APP_KEY,
  osMenuActionsFor,
} from "../src/os/shell.ts";
import type { SampleSummary } from "../src/storage.ts";

const samples: SampleSummary[] = [
  { id: "s-a", name: "植物大战僵尸.mrp", size: 267045, addedAt: 2 },
  { id: "s-b", name: "demo.MRP", size: 1024, addedAt: 1 },
];

describe("OS 应用列表", () => {
  it("应用商店固定在首位，样本库应用去掉 .mrp 后缀并保留顺序", () => {
    const apps = buildOsApps(samples);
    expect(apps.map((app) => app.key)).toEqual([
      OS_STORE_APP_KEY,
      "sample:s-a",
      "sample:s-b",
    ]);
    expect(apps[0]?.name).toBe("应用商店");
    expect(apps[0]?.source).toEqual({ kind: "store" });
    expect(apps[1]?.name).toBe("植物大战僵尸");
    expect(apps[1]?.fileName).toBe("植物大战僵尸.mrp");
    expect(apps[1]?.size).toBe(267045);
    expect(apps[2]?.name).toBe("demo");
    expect(apps[2]?.source).toEqual({ kind: "sample", sampleId: "s-b" });
  });

  it("空文件名与仅有后缀的文件名有稳定回退", () => {
    expect(displayNameFromFileName("")).toBe("未命名应用");
    expect(displayNameFromFileName("   ")).toBe("未命名应用");
    expect(displayNameFromFileName(".mrp")).toBe(".mrp");
    expect(displayNameFromFileName("  game.mrp  ")).toBe("game");
  });
});

describe("OS 九宫格选择", () => {
  it("左右在整张列表中首尾循环", () => {
    expect(moveOsSelection(0, 4, "left")).toBe(3);
    expect(moveOsSelection(3, 4, "right")).toBe(0);
    expect(moveOsSelection(1, 4, "right")).toBe(2);
  });

  it("上下按列移动并在边缘回到同列首尾", () => {
    expect(OS_GRID_COLUMNS).toBe(3);
    expect(moveOsSelection(0, 7, "down")).toBe(3);
    expect(moveOsSelection(0, 7, "up")).toBe(6);
    expect(moveOsSelection(3, 7, "down")).toBe(6);
    expect(moveOsSelection(6, 7, "down")).toBe(0);
    expect(moveOsSelection(2, 7, "down")).toBe(5);
    expect(moveOsSelection(2, 5, "down")).toBe(2);
  });

  it("空列表与越界输入被收敛到安全值", () => {
    expect(moveOsSelection(2, 0, "down")).toBe(0);
    expect(moveOsSelection(99, 4, "left")).toBe(2);
    expect(moveOsSelection(-5, 4, "right")).toBe(1);
  });
});

describe("OS 软键菜单", () => {
  it("应用商店不能删除，样本库应用可以删除", () => {
    const [store, sample] = buildOsApps(samples);
    expect(osMenuActionsFor(store)).toEqual([
      { id: "open", label: "打开应用商店" },
      { id: "import", label: "导入 .mrp" },
      { id: "refresh", label: "刷新列表" },
      { id: "home", label: "返回主页" },
      { id: "exit-os", label: "退出功能机系统模式" },
    ]);
    const sampleActions = osMenuActionsFor(sample);
    expect(sampleActions.map((action) => action.id)).toEqual([
      "open",
      "import",
      "delete",
      "refresh",
      "home",
      "exit-os",
    ]);
    expect(sampleActions.find((action) => action.id === "delete")?.danger).toBe(
      true,
    );
  });

  it("没有选中应用时仍可导入 / 刷新 / 退出", () => {
    expect(osMenuActionsFor(undefined).map((action) => action.id)).toEqual([
      "import",
      "refresh",
      "home",
      "exit-os",
    ]);
  });

  it("菜单上下移动首尾循环", () => {
    expect(moveOsMenuSelection(0, 3, "up")).toBe(2);
    expect(moveOsMenuSelection(2, 3, "down")).toBe(0);
    expect(moveOsMenuSelection(1, 3, "down")).toBe(2);
    expect(moveOsMenuSelection(0, 0, "down")).toBe(0);
  });
});

describe("OS 图标与时钟", () => {
  it("图标文字区分中文与拉丁名称", () => {
    expect(appGlyph("植物大战僵尸")).toBe("植");
    expect(appGlyph("hello")).toBe("HE");
    expect(appGlyph("  demo app ")).toBe("DE");
    expect(appGlyph("")).toBe("?");
  });

  it("色相由 key 稳定决定且在 0–359", () => {
    const first = appHue("sample:s-a");
    expect(first).toBe(appHue("sample:s-a"));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(360);
    expect(appHue("sample:s-b")).not.toBe(first);
  });

  it("时钟格式为补零的 HH:MM", () => {
    expect(formatOsClock(new Date(2026, 11, 21, 9, 5))).toBe("09:05");
    expect(formatOsClock(new Date(2026, 11, 21, 23, 59))).toBe("23:59");
  });

  it("主页日期格式为 M月D日 周X", () => {
    expect(formatOsDate(new Date(2026, 11, 21, 9, 5))).toBe("12月21日 周一");
    expect(formatOsDate(new Date(2026, 0, 4, 0, 0))).toBe("1月4日 周日");
  });
});
