/**
 * MRP 模拟器 —— 仿功能机 OS 模式 zrender Canvas 渲染器（ADR-0024，搬骨架不搬包）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 *
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本模块是唯一导入 zrender 并直接操作屏幕 Canvas 的 OS 模块：它消费
 * `snapshot.ts` 的只读快照与 `layout.ts` 的纯布局，把 OS 桌面、应用列表、
 * 应用商店与软键菜单画进同一块宿主 Canvas；Guest 帧由 `display.ts` 的
 * `CanvasPresenter` 写离屏画布后经本类作为 zrender Image 呈现。点击只发
 * `OsShellIntent`，不修改任何宿主状态。
 */

// zrender 根入口是纯导出；显式引入 canvas 入口以注册 CanvasPainter，
// 否则生产构建会摇掉注册副作用，`init` 拿不到 painter。
import "zrender/lib/canvas/canvas";
import {
  Group,
  Image,
  LinearGradient,
  Rect,
  Text,
  init,
  type TextStyleProps,
  type ZRenderType,
} from "zrender";
import {
  layoutOsApps,
  layoutOsHome,
  layoutOsMenu,
  layoutOsSoftkeyBar,
  layoutOsStatusBar,
  layoutOsStore,
  type OsRect,
  type OsTextLayout,
  type OsTextRole,
} from "./layout.ts";
import type {
  OsShellIntent,
  OsShellSnapshot,
  OsView,
} from "./snapshot.ts";
import type { OsMenuActionId } from "./shell.ts";

export interface OsCanvasRendererOptions {
  /** 点击出口；渲染器只发意图，不改宿主状态。 */
  readonly onIntent?: (intent: OsShellIntent) => void;
  /** 是否启用图像平滑；默认 false（保持像素风，与 `CanvasPresenter` 一致）。 */
  readonly smoothing?: boolean;
}

interface FontSpec {
  readonly size: number;
  readonly weight: number;
  readonly lineHeight: number;
}

const FONT_STACK =
  'system-ui, -apple-system, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif';

const FONT_SPECS: Readonly<Record<OsTextRole, FontSpec>> = {
  small: { size: 8, weight: 400, lineHeight: 10 },
  normal: { size: 11, weight: 700, lineHeight: 14 },
  large: { size: 16, weight: 700, lineHeight: 20 },
  display: { size: 34, weight: 300, lineHeight: 36 },
};

const COLORS = {
  backgroundTop: "#10241a",
  backgroundMid: "#0b1912",
  backgroundBottom: "#08130d",
  statusBg: "rgba(4, 10, 7, 0.6)",
  softkeyBg: "rgba(4, 10, 7, 0.72)",
  softkeySeparator: "rgba(143, 214, 170, 0.18)",
  text: "#e8f5ec",
  textSoft: "#dcefe2",
  textMuted: "#93ad9c",
  textHint: "#8fa798",
  textDate: "#b9e6c9",
  signalLit: "#9fe0b6",
  signalDim: "#64766a",
  selectedBg: "rgba(143, 214, 170, 0.14)",
  selectedBorder: "#8fd6aa",
  selectedInner: "rgba(143, 214, 170, 0.25)",
  hoverBorder: "rgba(159, 224, 182, 0.35)",
  hoverBg: "rgba(255, 255, 255, 0.05)",
  menuBg: "#0c1c14",
  menuBorder: "rgba(159, 224, 182, 0.4)",
  menuTitle: "#9db3a4",
  menuSeparator: "rgba(159, 224, 182, 0.16)",
  menuSelectedBg: "rgba(143, 214, 170, 0.2)",
  danger: "#ffb4a8",
  iconBorder: "rgba(255, 255, 255, 0.25)",
  actionBorder: "rgba(159, 224, 182, 0.35)",
  actionText: "#cdebd8",
} as const;

const TRANSPARENT = "rgba(0, 0, 0, 0)";

interface Scene {
  readonly root: Group;
  update(snapshot: OsShellSnapshot): void;
}

function hueColor(hue: number, lightness: number): string {
  const h = ((Math.round(hue) % 360) + 360) % 360;
  return `hsl(${h}, 45%, ${lightness}%)`;
}

function iconGradient(hue: number): LinearGradient {
  const h = ((Math.round(hue) % 360) + 360) % 360;
  return new LinearGradient(0, 0, 1, 1, [
    { offset: 0, color: `hsl(${h}, 45%, 42%)` },
    { offset: 1, color: `hsl(${h}, 50%, 28%)` },
  ]);
}

function applyRect(rect: Rect, area: OsRect, radius = 0): void {
  rect.setShape({
    x: area.x,
    y: area.y,
    width: area.width,
    height: area.height,
    r: radius,
  });
}

function applyText(
  element: Text,
  layout: OsTextLayout,
  fill: string,
): void {
  const spec = FONT_SPECS[layout.role];
  element.setStyle({
    text: layout.text,
    x: layout.x,
    y: layout.y,
    fill,
    align: layout.align,
    verticalAlign: layout.verticalAlign,
    fontSize: spec.size,
    fontWeight: spec.weight,
    fontFamily: FONT_STACK,
    lineHeight: spec.lineHeight,
    ...(layout.width === undefined ? {} : { width: layout.width }),
    ...(layout.overflow === undefined ? {} : { overflow: layout.overflow }),
    ...(layout.lineOverflow === undefined
      ? {}
      : { lineOverflow: layout.lineOverflow }),
  } as TextStyleProps);
}

function setVisible(element: { ignore: boolean }, visible: boolean): void {
  element.ignore = !visible;
}

function makeText(): Text {
  return new Text({ style: { text: "" } });
}

function makeRect(fill: string): Rect {
  return new Rect({ style: { fill } });
}

/** 状态栏与软键栏：永远叠在 OS 视图之上，应用视图整组隐藏。 */
class Chrome {
  readonly group = new Group();
  private readonly statusGroup = new Group();
  private readonly softkeyGroup = new Group();
  private readonly statusBar = makeRect(COLORS.statusBg);
  private readonly signalBars: Rect[] = [];
  private readonly batteryFrame = new Rect({
    style: {
      fill: "none",
      stroke: COLORS.signalLit,
      lineWidth: 1,
    },
  });
  private readonly batteryCap = makeRect(COLORS.signalLit);
  private readonly batteryFill = makeRect(COLORS.signalLit);
  private readonly clock = makeText();
  private readonly softkeyBar = makeRect(COLORS.softkeyBg);
  private readonly softkeySeparator = makeRect(COLORS.softkeySeparator);
  private readonly leftHit = makeRect(TRANSPARENT);
  private readonly rightHit = makeRect(TRANSPARENT);
  private readonly leftText = makeText();
  private readonly rightText = makeText();
  private leftEnabled = false;
  private rightEnabled = false;

  private readonly emit: (intent: OsShellIntent) => void;

  constructor(emit: (intent: OsShellIntent) => void) {
    this.emit = emit;
    for (let index = 0; index < 4; index += 1) {
      this.signalBars.push(makeRect(COLORS.signalLit));
    }
    this.statusGroup.add(this.statusBar);
    for (const bar of this.signalBars) this.statusGroup.add(bar);
    this.statusGroup.add(this.batteryFrame);
    this.statusGroup.add(this.batteryCap);
    this.statusGroup.add(this.batteryFill);
    this.statusGroup.add(this.clock);

    this.softkeyGroup.add(this.softkeyBar);
    this.softkeyGroup.add(this.softkeySeparator);
    this.softkeyGroup.add(this.leftHit);
    this.softkeyGroup.add(this.rightHit);
    this.softkeyGroup.add(this.leftText);
    this.softkeyGroup.add(this.rightText);

    this.group.add(this.statusGroup);
    this.group.add(this.softkeyGroup);

    const onLeft = (): void => {
      if (this.leftEnabled) {
        this.emit({ kind: "softkey", side: "left" });
      }
    };
    const onRight = (): void => {
      if (this.rightEnabled) {
        this.emit({ kind: "softkey", side: "right" });
      }
    };
    this.leftHit.on("click", onLeft);
    this.leftText.on("click", onLeft);
    this.rightHit.on("click", onRight);
    this.rightText.on("click", onRight);
  }

  update(snapshot: OsShellSnapshot): void {
    const status = layoutOsStatusBar(snapshot.screen, snapshot.chrome);
    applyRect(this.statusBar, status.bar);
    for (const [index, bar] of this.signalBars.entries()) {
      const item = status.signalBars[index]!;
      applyRect(bar, item);
      bar.setStyle({
        fill: status.online ? COLORS.signalLit : COLORS.signalDim,
      });
    }
    applyRect(this.batteryFrame, status.batteryFrame, 2);
    applyRect(this.batteryCap, status.batteryCap);
    applyRect(this.batteryFill, status.batteryFill, 1);
    applyText(this.clock, status.clock, COLORS.text);

    const softkeys = layoutOsSoftkeyBar(snapshot.screen, snapshot.chrome);
    applyRect(this.softkeyBar, softkeys.bar);
    applyRect(this.softkeySeparator, softkeys.separator);
    applyRect(this.leftHit, softkeys.leftHit);
    applyRect(this.rightHit, softkeys.rightHit);
    this.leftEnabled = snapshot.chrome.softkeyLeft.length > 0;
    this.rightEnabled = snapshot.chrome.softkeyRight.length > 0;
    this.leftHit.cursor = this.leftEnabled ? "pointer" : "default";
    this.rightHit.cursor = this.rightEnabled ? "pointer" : "default";
    applyText(this.leftText, softkeys.left, COLORS.actionText);
    applyText(this.rightText, softkeys.right, COLORS.actionText);

    const hidden = snapshot.view === "app";
    setVisible(this.statusGroup, !hidden);
    setVisible(this.softkeyGroup, !hidden);
  }
}

function createHomeScene(): Scene {
  const root = new Group();
  const background = makeRect(COLORS.backgroundBottom);
  const clock = makeText();
  const date = makeText();
  const hint = makeText();
  const hit = makeRect(TRANSPARENT);
  hit.cursor = "pointer";
  root.add(background);
  root.add(clock);
  root.add(date);
  root.add(hint);
  root.add(hit);
  return {
    root,
    update(snapshot) {
      if (snapshot.view !== "home") return;
      background.setShape({
        x: 0,
        y: 0,
        width: snapshot.screen.width,
        height: snapshot.screen.height,
      });
      background.setStyle({
        fill: new LinearGradient(0, 0, 0, 1, [
          { offset: 0, color: COLORS.backgroundTop },
          { offset: 0.55, color: COLORS.backgroundMid },
          { offset: 1, color: COLORS.backgroundBottom },
        ]),
      });
      const layout = layoutOsHome(snapshot);
      applyText(clock, layout.clock, COLORS.text);
      applyText(date, layout.date, COLORS.textDate);
      applyText(hint, layout.hint, COLORS.textMuted);
      hit.setShape({
        x: layout.content.x,
        y: layout.content.y,
        width: layout.content.width,
        height: layout.content.height,
      });
    },
  };
}

interface AppCellNodes {
  readonly group: Group;
  readonly highlight: Rect;
  readonly border: Rect;
  readonly iconBg: Rect;
  readonly glyph: Text;
  readonly body: Text;
  readonly hover: Rect;
  index: number;
}

interface StoreRowNodes {
  readonly group: Group;
  readonly highlight: Rect;
  readonly border: Rect;
  readonly hit: Rect;
  readonly iconBg: Rect;
  readonly glyph: Text;
  readonly name: Text;
  readonly status: Text;
  readonly actionBg: Rect;
  readonly actionText: Text;
  readonly hover: Rect;
  index: number;
}

function createAppsScene(
  emit: (intent: OsShellIntent) => void,
): Scene {
  const root = new Group();
  const background = makeRect(COLORS.backgroundBottom);
  const title = makeText();
  const subtitle = makeText();
  const emptyHint = makeText();
  root.add(background);
  root.add(title);
  root.add(subtitle);
  root.add(emptyHint);
  const cells: AppCellNodes[] = [];

  const ensureCell = (index: number): AppCellNodes => {
    const group = new Group();
    const highlight = makeRect(COLORS.selectedBg);
    const border = new Rect({
      style: { fill: "none", stroke: COLORS.selectedBorder, lineWidth: 1 },
    });
    const hover = makeRect(TRANSPARENT);
    const iconBg = new Rect({
      style: { fill: hueColor(140, 42), stroke: COLORS.iconBorder, lineWidth: 1 },
    });
    const glyph = makeText();
    const body = makeText();
    group.add(highlight);
    group.add(border);
    group.add(iconBg);
    group.add(glyph);
    group.add(body);
    group.add(hover);
    const cell: AppCellNodes = {
      group,
      highlight,
      border,
      iconBg,
      glyph,
      body,
      hover,
      index,
    };
    hover.on("click", () => {
      if (cell.index >= 0) emit({ kind: "activate-app", index: cell.index });
    });
    root.add(group);
    return cell;
  };

  return {
    root,
    update(snapshot) {
      if (snapshot.view !== "apps") return;
      background.setShape({
        x: 0,
        y: 0,
        width: snapshot.screen.width,
        height: snapshot.screen.height,
      });
      background.setStyle({
        fill: new LinearGradient(0, 0, 0, 1, [
          { offset: 0, color: COLORS.backgroundTop },
          { offset: 0.55, color: COLORS.backgroundMid },
          { offset: 1, color: COLORS.backgroundBottom },
        ]),
      });
      const layout = layoutOsApps(snapshot);
      applyText(title, layout.title, COLORS.text);
      applyText(subtitle, layout.subtitle, COLORS.textMuted);
      if (layout.emptyHint !== undefined) {
        setVisible(emptyHint, true);
        applyText(emptyHint, layout.emptyHint, COLORS.textHint);
      } else {
        setVisible(emptyHint, false);
      }

      while (cells.length < layout.cells.length) {
        cells.push(ensureCell(cells.length));
      }
      for (const [position, cell] of cells.entries()) {
        const item = layout.cells[position];
        const app = snapshot.apps?.apps[position];
        if (item === undefined || app === undefined) {
          setVisible(cell.group, false);
          continue;
        }
        setVisible(cell.group, true);
        cell.index = item.index;
        applyRect(cell.highlight, item.highlight, 7);
        cell.highlight.setStyle({ fill: COLORS.selectedBg });
        setVisible(cell.highlight, item.selected);
        applyRect(cell.border, item.cell, 7);
        cell.border.setStyle({
          fill: "none",
          stroke: COLORS.selectedBorder,
          lineWidth: 1,
        });
        setVisible(cell.border, item.selected);
        applyRect(cell.hover, item.cell, 7);
        cell.hover.setStyle({ fill: TRANSPARENT });
        setVisible(cell.hover, true);
        cell.hover.cursor = "pointer";
        applyRect(cell.iconBg, item.icon, 8);
        cell.iconBg.setStyle({
          fill: iconGradient(app.hue),
          stroke: COLORS.iconBorder,
          lineWidth: 1,
        });
        applyText(cell.glyph, item.glyph, "#ffffff");
        applyText(cell.body, item.name, COLORS.textSoft);
      }
    },
  };
}

function createStoreScene(
  emit: (intent: OsShellIntent) => void,
): Scene {
  const root = new Group();
  const background = makeRect(COLORS.backgroundBottom);
  const title = makeText();
  const subtitle = makeText();
  const hint = makeText();
  root.add(background);
  root.add(title);
  root.add(subtitle);
  root.add(hint);
  const rows: StoreRowNodes[] = [];

  const ensureRow = (): StoreRowNodes => {
    const group = new Group();
    const highlight = makeRect(COLORS.selectedBg);
    const border = new Rect({
      style: { fill: "none", stroke: COLORS.selectedBorder, lineWidth: 1 },
    });
    const hit = makeRect(TRANSPARENT);
    const iconBg = new Rect({
      style: { fill: hueColor(140, 42), stroke: COLORS.iconBorder, lineWidth: 1 },
    });
    const glyph = makeText();
    const name = makeText();
    const status = makeText();
    const actionBg = new Rect({
      style: {
        fill: "none",
        stroke: COLORS.actionBorder,
        lineWidth: 1,
      },
    });
    const actionText = makeText();
    const hover = makeRect(TRANSPARENT);
    group.add(highlight);
    group.add(border);
    group.add(iconBg);
    group.add(glyph);
    group.add(name);
    group.add(status);
    group.add(actionBg);
    group.add(actionText);
    group.add(hover);
    group.add(hit);
    const row: StoreRowNodes = {
      group,
      highlight,
      border,
      hit,
      iconBg,
      glyph,
      name,
      status,
      actionBg,
      actionText,
      hover,
      index: -1,
    };
    const onActivate = (): void => {
      if (row.index >= 0) emit({ kind: "activate-store", index: row.index });
    };
    hover.on("click", onActivate);
    hit.on("click", onActivate);
    root.add(group);
    return row;
  };

  return {
    root,
    update(snapshot) {
      if (snapshot.view !== "store") return;
      background.setShape({
        x: 0,
        y: 0,
        width: snapshot.screen.width,
        height: snapshot.screen.height,
      });
      background.setStyle({
        fill: new LinearGradient(0, 0, 0, 1, [
          { offset: 0, color: COLORS.backgroundTop },
          { offset: 0.55, color: COLORS.backgroundMid },
          { offset: 1, color: COLORS.backgroundBottom },
        ]),
      });
      const layout = layoutOsStore(snapshot);
      applyText(title, layout.title, COLORS.text);
      applyText(subtitle, layout.subtitle, COLORS.textMuted);
      applyText(hint, layout.hint, COLORS.textHint);

      while (rows.length < layout.rows.length) rows.push(ensureRow());
      for (const [position, row] of rows.entries()) {
        const item = layout.rows[position];
        const entry = snapshot.store?.items[position];
        if (item === undefined || entry === undefined) {
          setVisible(row.group, false);
          continue;
        }
        setVisible(row.group, true);
        row.index = item.index;
        applyRect(row.highlight, item.highlight, 6);
        row.highlight.setStyle({ fill: COLORS.selectedBg });
        setVisible(row.highlight, item.selected);
        applyRect(row.border, item.row, 6);
        row.border.setStyle({
          fill: "none",
          stroke: COLORS.selectedBorder,
          lineWidth: 1,
        });
        setVisible(row.border, item.selected);
        applyRect(row.hover, item.row, 6);
        row.hover.setStyle({ fill: TRANSPARENT });
        row.hover.cursor = "pointer";
        applyRect(row.hit, item.row, 6);
        row.hit.setStyle({ fill: TRANSPARENT });
        applyRect(row.iconBg, item.icon, 6);
        row.iconBg.setStyle({
          fill: iconGradient(entry.hue),
          stroke: COLORS.iconBorder,
          lineWidth: 1,
        });
        applyText(row.glyph, item.glyph, "#ffffff");
        applyText(row.name, item.name, COLORS.textSoft);
        applyText(row.status, item.status, COLORS.textHint);
        applyRect(row.actionBg, item.action, 4);
        row.actionBg.setStyle({
          fill: "none",
          stroke: COLORS.actionBorder,
          lineWidth: 1,
        });
        applyText(row.actionText, item.actionText, COLORS.actionText);
      }
    },
  };
}

interface MenuItemNodes {
  readonly group: Group;
  readonly bg: Rect;
  readonly text: Text;
  readonly hit: Rect;
  action: OsMenuActionId | undefined;
}

function createMenuOverlay(
  emit: (intent: OsShellIntent) => void,
): Scene {
  const root = new Group();
  const panel = new Rect({
    style: {
      fill: COLORS.menuBg,
      stroke: COLORS.menuBorder,
      lineWidth: 1,
    },
  });
  const separator = makeRect(COLORS.menuSeparator);
  const title = makeText();
  root.add(panel);
  root.add(separator);
  root.add(title);
  const items: MenuItemNodes[] = [];

  const ensureItem = (): MenuItemNodes => {
    const group = new Group();
    const bg = makeRect(COLORS.menuSelectedBg);
    const text = makeText();
    const hit = makeRect(TRANSPARENT);
    group.add(bg);
    group.add(text);
    group.add(hit);
    const node: MenuItemNodes = { group, bg, text, hit, action: undefined };
    hit.on("click", () => {
      if (node.action !== undefined) {
        emit({ kind: "activate-menu", action: node.action });
      }
    });
    root.add(group);
    return node;
  };

  return {
    root,
    update(snapshot) {
      const layout = layoutOsMenu(snapshot);
      if (layout === undefined) {
        setVisible(root, false);
        return;
      }
      setVisible(root, true);
      applyRect(panel, layout.panel, 7);
      panel.setStyle({
        fill: COLORS.menuBg,
        stroke: COLORS.menuBorder,
        lineWidth: 1,
      });
      applyRect(separator, {
        x: layout.titleRect.x,
        y: layout.titleRect.y + layout.titleRect.height,
        width: layout.titleRect.width,
        height: 1,
      });
      applyText(title, layout.title, COLORS.menuTitle);

      while (items.length < layout.items.length) items.push(ensureItem());
      for (const [position, node] of items.entries()) {
        const item = layout.items[position];
        if (item === undefined) {
          setVisible(node.group, false);
          node.action = undefined;
          continue;
        }
        setVisible(node.group, true);
        node.action = itemTextAction(snapshot, item.index);
        applyRect(node.bg, item.rect, 5);
        node.bg.setStyle({
          fill: item.selected ? COLORS.menuSelectedBg : TRANSPARENT,
        });
        setVisible(node.bg, item.selected);
        applyRect(node.hit, item.rect, 5);
        node.hit.setStyle({ fill: TRANSPARENT });
        node.hit.cursor = "pointer";
        applyText(
          node.text,
          item.text,
          item.danger ? COLORS.danger : item.selected ? "#ffffff" : COLORS.textSoft,
        );
      }
    },
  };
}

function itemTextAction(
  snapshot: OsShellSnapshot,
  index: number,
): OsMenuActionId | undefined {
  return snapshot.menu?.items[index]?.id;
}

function createAppScene(
  presentFrame: () => HTMLCanvasElement | null,
  smoothing: boolean,
): Scene {
  const root = new Group();
  const background = makeRect("#000000");
  const image = new Image({ style: { image: undefined } });
  image.ignore = true;
  // zrender 的 ImageStyleProps 无平滑开关；平滑由宿主在写离屏画布阶段决定，
  // 这里保留参数仅记录宿主意图，实际像素路径见 CanvasPresenter。
  void smoothing;
  root.add(background);
  root.add(image);
  return {
    root,
    update(snapshot) {
      if (snapshot.view !== "app") return;
      background.setShape({
        x: 0,
        y: 0,
        width: snapshot.screen.width,
        height: snapshot.screen.height,
      });
      background.setStyle({ fill: "#000000" });
      const canvas = presentFrame();
      if (canvas === null) {
        setVisible(image, false);
        return;
      }
      image.setStyle({
        image: canvas,
        x: 0,
        y: 0,
        width: snapshot.screen.width,
        height: snapshot.screen.height,
      });
      image.dirty();
      setVisible(image, true);
    },
  };
}

/**
 * OS 屏幕 Canvas 渲染器。
 *
 * 同一块宿主 Canvas 承载 OS 场景（home/apps/store + 菜单浮层 + Chrome）与
 * Guest 应用帧（app 场景的 Image）。视图场景常驻，切换只换根节点。
 */
export class OsCanvasRenderer {
  readonly #canvas: HTMLCanvasElement;
  readonly #emit: (intent: OsShellIntent) => void;
  #zr: ZRenderType | undefined;
  #chrome: Chrome | undefined;
  #scenes = new Map<OsView, Scene>();
  #menuScene: Scene | undefined;
  #currentView: OsView | undefined;
  #currentRoot: Group | undefined;
  #menuAttached = false;
  #width = 0;
  #height = 0;
  #presentFrame: (() => HTMLCanvasElement | null) | undefined;
  readonly #smoothing: boolean;

  constructor(
    canvas: HTMLCanvasElement,
    options: OsCanvasRendererOptions = {},
  ) {
    this.#canvas = canvas;
    this.#emit = options.onIntent ?? ((): void => undefined);
    this.#smoothing = options.smoothing === true;
  }

  /** 注入 Guest 帧呈现回调；返回离屏画布或 null（尚无帧时只画黑底）。 */
  setPresentFrame(
    presentFrame: (() => HTMLCanvasElement | null) | undefined,
  ): void {
    this.#presentFrame = presentFrame;
    // 应用场景懒创建时读取，失效旧场景确保回调更新生效。
    this.#scenes.delete("app");
  }

  get smoothing(): boolean {
    return this.#smoothing;
  }

  /** 按快照同步绘制一帧；宿主帧循环负责节拍，本类只做即时刷新。 */
  render(snapshot: OsShellSnapshot): void {
    const { width, height } = snapshot.screen;
    if (this.#zr === undefined) {
      this.#zr = init(this.#canvas, {
        renderer: "canvas",
        devicePixelRatio: 1,
        width,
        height,
      }) as unknown as ZRenderType;
      this.#width = width;
      this.#height = height;
    } else if (width !== this.#width || height !== this.#height) {
      this.#width = width;
      this.#height = height;
      this.#zr.resize({ width, height });
      // zrender 会把逻辑尺寸写成内联样式；交还给宿主 CSS 缩放。
      this.#canvas.style.removeProperty("width");
      this.#canvas.style.removeProperty("height");
    }

    if (this.#chrome === undefined) {
      this.#chrome = new Chrome(this.#emit);
    }
    if (this.#menuScene === undefined) {
      this.#menuScene = createMenuOverlay(this.#emit);
    }

    let scene = this.#scenes.get(snapshot.view);
    if (scene === undefined) {
      scene = this.#createScene(snapshot.view);
      this.#scenes.set(snapshot.view, scene);
    }
    if (
      this.#currentView !== snapshot.view ||
      this.#currentRoot !== scene.root
    ) {
      this.#attach(scene, snapshot.view);
    }
    scene.update(snapshot);
    this.#menuScene.update(snapshot);
    if (snapshot.menu !== undefined && !this.#menuAttached) {
      this.#zr.add(this.#menuScene.root);
      this.#menuAttached = true;
    } else if (snapshot.menu === undefined && this.#menuAttached) {
      this.#zr.remove(this.#menuScene.root);
      this.#menuAttached = false;
    }
    this.#chrome.update(snapshot);
    this.#zr.refreshImmediately();
    this.#zr.animation.stop();
  }

  /** 主动呈现一次 Guest 帧（视图为 app 时由宿主在新帧到达后调用）。 */
  presentAppFrame(snapshot: OsShellSnapshot): void {
    if (snapshot.view !== "app") return;
    this.render(snapshot);
  }

  dispose(): void {
    if (this.#zr !== undefined) {
      this.#zr.dispose();
      this.#zr = undefined;
    }
    this.#chrome = undefined;
    this.#scenes.clear();
    this.#menuScene = undefined;
    this.#currentView = undefined;
    this.#currentRoot = undefined;
    this.#menuAttached = false;
    this.#width = 0;
    this.#height = 0;
  }

  #createScene(view: OsView): Scene {
    switch (view) {
      case "home":
        return this.#wrapHomeScene();
      case "apps":
        return createAppsScene(this.#emit);
      case "store":
        return createStoreScene(this.#emit);
      case "app":
        return createAppScene(
          () => this.#presentFrame?.() ?? null,
          this.#smoothing,
        );
    }
  }

  #wrapHomeScene(): Scene {
    const base = createHomeScene();
    // 主页整屏点击进入应用列表：走 home 意图，由宿主复用 openOsApps。
    const hit = base.root.childAt(base.root.childCount() - 1);
    hit?.on("click", () => this.#emit({ kind: "home" }));
    return base;
  }

  #attach(scene: Scene, view: OsView): void {
    const zr = this.#zr;
    const chrome = this.#chrome;
    if (zr === undefined || chrome === undefined) return;
    if (this.#currentRoot !== undefined) zr.remove(this.#currentRoot);
    if (this.#menuAttached && this.#menuScene !== undefined) {
      zr.remove(this.#menuScene.root);
      this.#menuAttached = false;
    }
    zr.remove(chrome.group);
    zr.add(scene.root);
    zr.add(chrome.group);
    this.#currentRoot = scene.root;
    this.#currentView = view;
  }
}
