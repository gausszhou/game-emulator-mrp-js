/**
 * MRP 模拟器 —— 仿功能机 OS 只读快照测试（ADR-0024）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { buildOsApps, type OsApp } from "../src/os/shell.ts";
import {
  OS_STORE_APPS,
  type StoreAppEntry,
  type StoreInstallPhase,
} from "../src/os/store.ts";
import {
  buildOsSnapshot,
  osSnapshotStateText,
  osSoftbarText,
  type BuildOsSnapshotInput,
} from "../src/os/snapshot.ts";

const samples = [
  { id: "s-a", name: "植物大战僵尸.mrp", size: 267045, addedAt: 2 },
  { id: "s-b", name: "demo.MRP", size: 1024, addedAt: 1 },
] as const;

function apps(): readonly OsApp[] {
  return buildOsApps([...samples]);
}

function baseInput(
  overrides: Partial<BuildOsSnapshotInput> = {},
): BuildOsSnapshotInput {
  return {
    view: "home",
    screenWidth: 240,
    screenHeight: 320,
    clock: "09:05",
    date: "12月24日 周四",
    online: true,
    apps: apps(),
    selectedAppIndex: 1,
    menuOpen: false,
    menuIndex: 0,
    storeEntries: OS_STORE_APPS,
    storeSelectedIndex: 0,
    storePhaseOf: (): StoreInstallPhase => "idle",
    storeErrorOf: (): string | undefined => undefined,
    ...overrides,
  };
}

describe("osSoftbarText", () => {
  it("四个视图与既有 DOM 壳文案一致", () => {
    expect(osSoftbarText({ view: "home", menuOpen: false })).toEqual({
      left: "菜单",
      right: "商店",
    });
    expect(osSoftbarText({ view: "apps", menuOpen: false })).toEqual({
      left: "打开",
      right: "选项",
    });
    expect(osSoftbarText({ view: "apps", menuOpen: true })).toEqual({
      left: "选择",
      right: "返回",
    });
    expect(osSoftbarText({ view: "store", menuOpen: false })).toEqual({
      left: "",
      right: "返回",
    });
    expect(osSoftbarText({ view: "app", menuOpen: false })).toEqual({
      left: "",
      right: "",
    });
  });
});

describe("buildOsSnapshot 主页", () => {
  it("只填充 home 与 chrome，逻辑尺寸取整且至少为 1", () => {
    const snap = buildOsSnapshot(
      baseInput({ screenWidth: 240.9, screenHeight: 320.2 }),
    );
    expect(snap.view).toBe("home");
    expect(snap.screen).toEqual({ width: 240, height: 320 });
    expect(snap.home).toEqual({
      clock: "09:05",
      date: "12月24日 周四",
      hint: "按左软键 / OK 进入应用列表",
    });
    expect(snap.apps).toBeUndefined();
    expect(snap.store).toBeUndefined();
    expect(snap.menu).toBeUndefined();
    expect(snap.chrome.softkeyLeft).toBe("菜单");
    expect(snap.chrome.softkeyRight).toBe("商店");
  });

  it("零尺寸收敛为 1x1", () => {
    const snap = buildOsSnapshot(
      baseInput({ screenWidth: 0, screenHeight: -5 }),
    );
    expect(snap.screen).toEqual({ width: 1, height: 1 });
  });
});

describe("buildOsSnapshot 应用列表", () => {
  it("映射图标、选中项与副标题，商店首位不可删除经菜单体现", () => {
    const snap = buildOsSnapshot(baseInput({ view: "apps" }));
    expect(snap.apps?.title).toBe("应用");
    expect(snap.apps?.subtitle).toBe("2 个 · 已安装");
    expect(snap.apps?.selectedIndex).toBe(1);
    expect(snap.apps?.apps.map((a) => a.name)).toEqual([
      "应用商店",
      "植物大战僵尸",
      "demo",
    ]);
    expect(snap.apps?.apps[1]?.selected).toBe(true);
    expect(snap.apps?.apps[1]?.glyph).toBe("植");
    expect(snap.apps?.emptyHint).toBe("");
    expect(snap.chrome.softkeyLeft).toBe("打开");
    expect(snap.chrome.softkeyRight).toBe("选项");
  });

  it("无样本时给出空态提示，越界选中被收敛", () => {
    const onlyStore = buildOsApps([]);
    const snap = buildOsSnapshot(
      baseInput({ view: "apps", apps: onlyStore, selectedAppIndex: 99 }),
    );
    expect(snap.apps?.subtitle).toBe("0 个 · 已安装");
    expect(snap.apps?.emptyHint).toBe(
      "导入 .mrp 文件或从应用商店安装应用到桌面",
    );
    expect(snap.apps?.selectedIndex).toBe(0);
  });

  it("菜单打开时按选中应用生成动作并收敛菜单下标", () => {
    const snap = buildOsSnapshot(
      baseInput({ view: "apps", menuOpen: true, menuIndex: 99 }),
    );
    expect(snap.menu?.title).toBe("植物大战僵尸");
    expect(snap.menu?.items.map((i) => i.id)).toEqual([
      "open",
      "import",
      "delete",
      "refresh",
      "home",
      "exit-os",
    ]);
    expect(snap.menu?.selectedIndex).toBe(5);
    expect(snap.menu?.items[2]?.danger).toBe(true);
    expect(snap.chrome.softkeyLeft).toBe("选择");
  });

  it("选中商店时菜单无删除项，打开标签为打开应用商店", () => {
    const snap = buildOsSnapshot(
      baseInput({ view: "apps", menuOpen: true, selectedAppIndex: 0 }),
    );
    expect(snap.menu?.items.map((i) => i.id)).not.toContain("delete");
    expect(snap.menu?.items[0]?.label).toBe("打开应用商店");
  });
});

describe("buildOsSnapshot 应用商店", () => {
  it("注入的安装阶段驱动状态/动作文案与左软键", () => {
    const phases = new Map<string, StoreInstallPhase>([
      ["反恐特警2", "installed"],
      ["幻想三国", "error"],
      ["生化之战", "installing"],
    ]);
    const snap = buildOsSnapshot(
      baseInput({
        view: "store",
        storeSelectedIndex: 2,
        storePhaseOf: (entry: StoreAppEntry) =>
          phases.get(entry.id) ?? "idle",
        storeErrorOf: (entry: StoreAppEntry) =>
          entry.id === "幻想三国" ? "网络中断" : undefined,
      }),
    );
    expect(snap.store?.selectedIndex).toBe(2);
    expect(snap.store?.items[0]).toMatchObject({
      status: "已安装",
      action: "打开",
    });
    expect(snap.store?.items[2]?.status).toBe("安装失败：网络中断");
    expect(snap.store?.items[2]?.action).toBe("重试");
    expect(snap.store?.items[3]?.status).toBe("安装中…");
    expect(snap.chrome.softkeyLeft).toBe("重试");
    expect(snap.chrome.softkeyRight).toBe("返回");
    expect(snap.store?.hint).toContain("样本库");
  });
});

describe("osSnapshotStateText", () => {
  it("拼出视图、列表、商店与菜单的紧凑镜像", () => {
    const storeSnap = buildOsSnapshot(
      baseInput({
        view: "store",
        storePhaseOf: (entry: StoreAppEntry) =>
          entry.id === "反恐特警2" ? "installed" : "idle",
      }),
    );
    expect(osSnapshotStateText(storeSnap)).toContain("view=store");
    expect(osSnapshotStateText(storeSnap)).toContain(
      "反恐特警2:已安装:打开",
    );
    expect(osSnapshotStateText(storeSnap)).toContain("selectedStore=0");

    const appsSnap = buildOsSnapshot(
      baseInput({ view: "apps", menuOpen: true, menuIndex: 1 }),
    );
    const text = osSnapshotStateText(appsSnap);
    expect(text).toContain("view=apps");
    expect(text).toContain("apps=应用商店,植物大战僵尸,demo");
    expect(text).toContain("selectedApp=1");
    expect(text).toContain("menu=open,import,delete,refresh,home,exit-os");
    expect(text).toContain("selectedMenu=1");
  });
});
