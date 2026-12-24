/**
 * MRP 模拟器 —— 仿功能机 OS 模式只读快照与语义意图（ADR-0024）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 *
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本模块保持无 DOM / 无 zrender：`App.vue` 把现有响应式状态收敛成只读快照，
 * 渲染器只读快照绘制，点击只发出语义意图，宿主再走原有执行管线。
 */

import {
  appGlyph,
  appHue,
  osMenuActionsFor,
  type OsApp,
  type OsMenuAction,
  type OsMenuActionId,
} from "./shell.ts";
import {
  storeActionText,
  storeStatusText,
  type StoreAppEntry,
  type StoreInstallPhase,
} from "./store.ts";

export type OsView = "home" | "apps" | "store" | "app";

/** 主页 / 应用列表 / 商店视图共享的状态栏与软键栏内容。 */
export interface OsChromeSnapshot {
  readonly clock: string;
  readonly online: boolean;
  readonly softkeyLeft: string;
  readonly softkeyRight: string;
}

export interface OsHomeSnapshot {
  readonly clock: string;
  readonly date: string;
  readonly hint: string;
}

export interface OsAppSnapshotItem {
  readonly index: number;
  readonly key: string;
  readonly name: string;
  readonly glyph: string;
  readonly hue: number;
  readonly selected: boolean;
}

export interface OsAppsSnapshot {
  readonly title: string;
  readonly subtitle: string;
  readonly apps: readonly OsAppSnapshotItem[];
  readonly selectedIndex: number;
  /** 样本库为空时的提示；非空时为空字符串。 */
  readonly emptyHint: string;
}

export interface OsStoreSnapshotItem {
  readonly index: number;
  readonly id: string;
  readonly name: string;
  readonly glyph: string;
  readonly hue: number;
  readonly status: string;
  readonly action: string;
  readonly selected: boolean;
}

export interface OsStoreSnapshot {
  readonly title: string;
  readonly subtitle: string;
  readonly items: readonly OsStoreSnapshotItem[];
  readonly selectedIndex: number;
  readonly hint: string;
}

export interface OsMenuSnapshotItem {
  readonly index: number;
  readonly id: OsMenuActionId;
  readonly label: string;
  readonly danger: boolean;
  readonly selected: boolean;
}

export interface OsMenuSnapshot {
  readonly title: string;
  readonly items: readonly OsMenuSnapshotItem[];
  readonly selectedIndex: number;
}

export interface OsShellSnapshot {
  readonly view: OsView;
  /** Guest 屏幕逻辑尺寸；OS 与应用画面共用同一逻辑画布（ADR-0024）。 */
  readonly screen: { readonly width: number; readonly height: number };
  readonly chrome: OsChromeSnapshot;
  readonly home?: OsHomeSnapshot;
  readonly apps?: OsAppsSnapshot;
  readonly store?: OsStoreSnapshot;
  readonly menu?: OsMenuSnapshot;
}

/** 渲染器向宿主发出的语义意图；渲染器自己从不改 Shell 状态。 */
export type OsShellIntent =
  | { readonly kind: "activate-app"; readonly index: number }
  | { readonly kind: "activate-store"; readonly index: number }
  | { readonly kind: "activate-menu"; readonly action: OsMenuActionId }
  | { readonly kind: "softkey"; readonly side: "left" | "right" }
  | { readonly kind: "home" };

export interface BuildOsSnapshotInput {
  readonly view: OsView;
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly clock: string;
  readonly date: string;
  readonly online: boolean;
  readonly apps: readonly OsApp[];
  readonly selectedAppIndex: number;
  readonly menuOpen: boolean;
  readonly menuIndex: number;
  readonly storeEntries: readonly StoreAppEntry[];
  readonly storeSelectedIndex: number;
  /**
   * 商店条目的安装阶段由宿主注入，避免快照模块依赖样本库与下载状态容器；
   * 文案仍由 `store.ts` 的纯函数生成。
   */
  readonly storePhaseOf: (entry: StoreAppEntry) => StoreInstallPhase;
  readonly storeErrorOf: (entry: StoreAppEntry) => string | undefined;
}

function clampIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  if (!Number.isFinite(index)) return 0;
  return Math.min(count - 1, Math.max(0, Math.floor(index)));
}

/** 软键栏文案与既有 DOM 壳一致：主页看菜单/商店，商店看动作/返回，列表看打开/选项。 */
export function osSoftbarText(input: {
  readonly view: OsView;
  readonly menuOpen: boolean;
}): { readonly left: string; readonly right: string } {
  switch (input.view) {
    case "home":
      return { left: "菜单", right: "商店" };
    case "store":
      return { left: "", right: "返回" };
    case "apps":
      return input.menuOpen
        ? { left: "选择", right: "返回" }
        : { left: "打开", right: "选项" };
    case "app":
      return { left: "", right: "" };
  }
}

/**
 * 从宿主状态构建只读快照。
 *
 * 商店左软键文案依赖当前条目的安装动作，因此不放在 `osSoftbarText` 中，
 * 而是在这里按阶段填充，保持与原 `App.vue` 的 `storeActionOf` 语义一致。
 */
export function buildOsSnapshot(
  input: BuildOsSnapshotInput,
): OsShellSnapshot {
  const screen = {
    width: Math.max(1, Math.floor(input.screenWidth)),
    height: Math.max(1, Math.floor(input.screenHeight)),
  };
  const appsSelected = clampIndex(input.selectedAppIndex, input.apps.length);
  const storeSelected = clampIndex(
    input.storeSelectedIndex,
    input.storeEntries.length,
  );
  const softbar = osSoftbarText({
    view: input.view,
    menuOpen: input.menuOpen && input.view === "apps",
  });
  const currentStoreEntry = input.storeEntries[storeSelected];
  const chrome: OsChromeSnapshot = {
    clock: input.clock,
    online: input.online,
    softkeyLeft:
      input.view === "store" && currentStoreEntry !== undefined
        ? storeActionText(input.storePhaseOf(currentStoreEntry))
        : softbar.left,
    softkeyRight: softbar.right,
  };

  const snapshot: {
    view: OsView;
    screen: { width: number; height: number };
    chrome: OsChromeSnapshot;
    home?: OsHomeSnapshot;
    apps?: OsAppsSnapshot;
    store?: OsStoreSnapshot;
    menu?: OsMenuSnapshot;
  } = { view: input.view, screen, chrome };

  if (input.view === "home") {
    snapshot.home = {
      clock: input.clock,
      date: input.date,
      hint: "按左软键 / OK 进入应用列表",
    };
  }

  if (input.view === "apps" || input.view === "store") {
    // 两个视图都可能需要菜单标题（apps 打开菜单时），故预先算好。
  }

  if (input.view === "apps") {
    const installedCount = Math.max(0, input.apps.length - 1);
    snapshot.apps = {
      title: "应用",
      subtitle: `${installedCount} 个 · 已安装`,
      apps: input.apps.map((app, index) => ({
        index,
        key: app.key,
        name: app.name,
        glyph: appGlyph(app.name),
        hue: appHue(app.key),
        selected: index === appsSelected,
      })),
      selectedIndex: appsSelected,
      emptyHint:
        input.apps.length <= 1
          ? "导入 .mrp 文件或从应用商店安装应用到桌面"
          : "",
    };
    if (input.menuOpen) {
      const actions: OsMenuAction[] = osMenuActionsFor(
        input.apps[appsSelected],
      );
      const menuIndex = clampIndex(input.menuIndex, actions.length);
      snapshot.menu = {
        title: input.apps[appsSelected]?.name ?? "应用",
        items: actions.map((action, index) => ({
          index,
          id: action.id,
          label: action.label,
          danger: action.danger === true,
          selected: index === menuIndex,
        })),
        selectedIndex: menuIndex,
      };
    }
  }

  if (input.view === "store") {
    snapshot.store = {
      title: "应用商店",
      subtitle: `${input.storeEntries.length} 个 · 在线安装`,
      items: input.storeEntries.map((entry, index) => {
        const phase = input.storePhaseOf(entry);
        return {
          index,
          id: entry.id,
          name: entry.name,
          glyph: appGlyph(entry.name),
          hue: appHue(entry.id),
          status: storeStatusText(phase, input.storeErrorOf(entry)),
          action: storeActionText(phase),
          selected: index === storeSelected,
        };
      }),
      selectedIndex: storeSelected,
      hint: "从在线地址下载 .mrp 并安装到样本库",
    };
  }

  return snapshot;
}

/** 构造供隐藏状态镜像 / e2e 读取的紧凑状态文本。 */
export function osSnapshotStateText(snapshot: OsShellSnapshot): string {
  const parts: string[] = [
    `view=${snapshot.view}`,
    `screen=${snapshot.screen.width}x${snapshot.screen.height}`,
  ];
  if (snapshot.apps !== undefined) {
    parts.push(
      `apps=${snapshot.apps.apps.map((app) => app.name).join(",")}`,
      `selectedApp=${snapshot.apps.selectedIndex}`,
    );
  }
  if (snapshot.store !== undefined) {
    parts.push(
      `store=${snapshot.store.items
        .map((item) => `${item.name}:${item.status}:${item.action}`)
        .join(",")}`,
      `selectedStore=${snapshot.store.selectedIndex}`,
    );
  }
  if (snapshot.menu !== undefined) {
    parts.push(
      `menu=${snapshot.menu.items.map((item) => item.id).join(",")}`,
      `selectedMenu=${snapshot.menu.selectedIndex}`,
    );
  }
  return parts.join(" ");
}
