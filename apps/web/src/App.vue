<!--
  MRP 模拟器 —— Web 宿主主界面（阶段 6）。

  本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
  （第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
  本程序按“现状”分发，不附带任何担保；详见 LICENSE。

  主线程职责：Canvas 呈现、输入采集、样本库与 UI；模拟器运行在 Web Worker
  （不支持 Worker 时回退到 LocalEmulatorClient）。所有浏览器 API 仅出现在
  `apps/web`。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import type { SessionFault, SessionState } from "@gausszhou/mrp";
import ToolIcon from "./components/ToolIcon.vue";
import { APP_TITLE, SHOW_RUN_CONTROLS } from "./config.ts";
import { CanvasPresenter, computeCanvasLayout, type CanvasLayout } from "./display.ts";
import {
  attachCanvasPointerInput,
  attachKeyboardInput,
  InputQueue,
  isEditableKeyboardTarget,
  KEYMAP_PROFILES,
  MRP_KEY,
  type KeyboardEventTargetLike,
  type KeyboardInputHandle,
  type KeyboardTargetLike,
  type KeymapProfileId,
  type PointerTargetLike,
} from "./input.ts";
import { shouldTickFrame, type FrameRateCap } from "./loop.ts";
import { resolveHostShortcut } from "./shortcuts.ts";
import { WebAudioSink, type WebAudioSinkStats } from "./audioOutput.ts";
import {
  openSampleLibrary,
  type SampleStore,
  type SampleSummary,
} from "./storage.ts";
import {
  appGlyph,
  appHue,
  buildOsApps,
  formatOsClock,
  formatOsDate,
  moveOsMenuSelection,
  moveOsSelection,
  osMenuActionsFor,
  type OsApp,
  type OsDirection,
  type OsMenuActionId,
} from "./os/shell.ts";
import {
  readUiMode,
  uiModeLabel,
  writeUiMode,
  type UiModeStorage,
} from "./os/mode.ts";
import {
  OS_STORE_APPS,
  storeActionText,
  storeInstallPhase,
  storeStatusText,
  type StoreAppEntry,
} from "./os/store.ts";
import {
  WorkerEmulatorClient,
  type ClientCallbacks,
  type EmulatorClient,
  type WorkerLike,
} from "./emulator/client.ts";
import type { FrameInfo, LoadOptions, StateInfo } from "./emulator/protocol.ts";
import { syncVConsole } from "./vconsole.ts";

interface StoredPixels {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

const canvasRef = ref<HTMLCanvasElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);

const status = ref<SessionState | "empty">("empty");
const frameCount = ref(0);
const screenWidth = ref(240);
const screenHeight = ref(320);
const fault = ref<SessionFault | undefined>(undefined);
const errorMessage = ref<string | null>(null);
const notice = ref<string | null>(null);
const audioEnabled = ref(true);
const audioStats = shallowRef<WebAudioSinkStats | null>(null);
const online = ref(true);
const fps = ref(0);
const library = ref<SampleSummary[]>([]);
const libraryBackend = ref<SampleStore["backend"]>("memory");
const busy = ref(false);
const dragActive = ref(false);
const loadedName = ref<string | null>(null);
const hasLoaded = ref(false);
const lastPixels = shallowRef<StoredPixels | null>(null);

const zoom = ref(1);
const smoothing = ref(false);
const frameCap = ref<FrameRateCap>(60);
const keymap = ref<KeymapProfileId>("default");
const params = new URLSearchParams(window.location.search);
const DEVICE_POSITIONS = [
  { id: "top", label: "居上" },
  { id: "center", label: "居中" },
  { id: "bottom", label: "居下" },
] as const;
type DevicePosition = (typeof DEVICE_POSITIONS)[number]["id"];
const FRAME_CAP_OPTIONS = [
  { id: 15, label: "15 FPS" },
  { id: 30, label: "30 FPS" },
  { id: 60, label: "60 FPS" },
  { id: 0, label: "不限" },
] as const;

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === "1";
  } catch {
    return fallback;
  }
}

function writeStoredBool(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // 隐私模式等场景下 localStorage 可能不可写；本次会话内仍生效。
  }
}

function readDevicePosition(): DevicePosition {
  try {
    const raw = localStorage.getItem("mrp:device-position");
    return raw === "center" || raw === "bottom" ? raw : "top";
  } catch {
    return "top";
  }
}

const showKeypad = ref(readStoredBool("mrp:show-keypad", true));
const showFps = ref(params.has("fps") || readStoredBool("mrp:show-fps", false));
const showHits = ref(params.has("hits") || readStoredBool("mrp:show-hits", false));
const devicePosition = ref<DevicePosition>(readDevicePosition());
const showSettings = ref(false);
const screenOn = ref(true);
const pressedCodes = ref<ReadonlySet<number>>(new Set<number>());
const hostVolume = ref(1);
const showVConsole = ref(params.has("vconsole"));
const fullscreenAvailable =
  typeof document !== "undefined" && document.fullscreenEnabled === true;
const isFullscreen = ref(false);

function osModeStorage(): UiModeStorage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

// 默认使用功能机系统模式；只有显式保存过 direct 才进入直接模式。
const osEnabled = ref(readUiMode(osModeStorage()) === "os");
const osView = ref<"home" | "apps" | "store" | "app">("home");
const osStoreReturnView = ref<"home" | "apps">("home");
const osMenuOpen = ref(false);
const osSelected = ref(0);
const osMenuIndex = ref(0);
const storeSelected = ref(0);
const storeInstalling = ref<ReadonlySet<string>>(new Set<string>());
const storeErrors = ref<Readonly<Record<string, string>>>({});
const osClock = ref(formatOsClock(new Date()));
const osDate = ref(formatOsDate(new Date()));
try {
  if (localStorage.getItem("mrp:show-vconsole") === "1") showVConsole.value = true;
} catch {
  // 隐私模式等场景下 localStorage 可能不可读；默认仍保持关闭。
}

watch(
  showVConsole,
  (visible) => {
    try {
      localStorage.setItem("mrp:show-vconsole", visible ? "1" : "0");
    } catch {
      // 隐私模式等场景下 localStorage 可能不可写；vConsole 仍可临时使用。
    }
    syncVConsole(visible);
  },
  { immediate: true },
);

watch(
  osEnabled,
  (enabled) => {
    writeUiMode(osModeStorage(), enabled ? "os" : "direct");
  },
  { immediate: true },
);

watch(showKeypad, (value) => writeStoredBool("mrp:show-keypad", value), {
  immediate: true,
});
watch(showFps, (value) => writeStoredBool("mrp:show-fps", value), {
  immediate: true,
});
watch(showHits, (value) => writeStoredBool("mrp:show-hits", value), {
  immediate: true,
});
watch(
  devicePosition,
  (value) => {
    try {
      localStorage.setItem("mrp:device-position", value);
    } catch {
      // 存储不可用时仅本次会话生效。
    }
  },
  { immediate: true },
);

// 设置对话框打开时暂停 Guest 键盘采集，便于用方向键 / 回车操作表单控件；
// 关闭后按当前映射重新挂载，设置里切换的键盘映射会立即生效。
watch(showSettings, (open) => {
  if (open) {
    keyboardHandle?.detach();
    keyboardHandle = null;
  } else if (keyboardHandle === null) {
    bindKeyboardInput();
  }
});

const keymapOptions = Object.values(KEYMAP_PROFILES);

let client: EmulatorClient | null = null;
let disposed = false;
let presenter: CanvasPresenter | null = null;
let inputQueue = new InputQueue();
let keyboardHandle: KeyboardInputHandle | null = null;
let pointerDetach: (() => void) | null = null;
let store: SampleStore | null = null;
let currentBytes: Uint8Array | null = null;
let rafHandle = 0;
let lastTickAt: number | undefined;
let audioSink: WebAudioSink | null = null;
let audioStatsTimer: number | undefined;
let fpsLastAt = 0;
let fpsLastFrameCount = 0;
let osClockTimer: number | undefined;
const osCapturedKeydowns = new Set<number>();
const ZOOM_LEVELS = [0.5, 1, 1.25, 1.5, 2] as const;
const DEVICE_SCREEN_CSS_WIDTH = 240;
const HOST_VOLUME_STEPS = [0, 0.2, 0.4, 0.6, 0.8, 1] as const;
const KEY_REPEAT_DELAY_MS = 420;
const KEY_REPEAT_INTERVAL_MS = 90;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface PhoneNumericKey {
  readonly id: string;
  readonly label: string;
  readonly legend?: string;
  readonly keyCode: number;
}

const phoneNumericKeys: readonly PhoneNumericKey[] = [
  { id: "1", label: "1", legend: "∞", keyCode: MRP_KEY.DIGIT_1 },
  { id: "2", label: "2", legend: "abc", keyCode: MRP_KEY.DIGIT_2 },
  { id: "3", label: "3", legend: "def", keyCode: MRP_KEY.DIGIT_3 },
  { id: "4", label: "4", legend: "ghi", keyCode: MRP_KEY.DIGIT_4 },
  { id: "5", label: "5", legend: "jkl", keyCode: MRP_KEY.DIGIT_5 },
  { id: "6", label: "6", legend: "mno", keyCode: MRP_KEY.DIGIT_6 },
  { id: "7", label: "7", legend: "pqrs", keyCode: MRP_KEY.DIGIT_7 },
  { id: "8", label: "8", legend: "tuv", keyCode: MRP_KEY.DIGIT_8 },
  { id: "9", label: "9", legend: "wxyz", keyCode: MRP_KEY.DIGIT_9 },
  { id: "star", label: "*", legend: "+", keyCode: MRP_KEY.STAR },
  { id: "0", label: "0", legend: "␣", keyCode: MRP_KEY.DIGIT_0 },
  { id: "pound", label: "#", legend: "⇧", keyCode: MRP_KEY.POUND },
];

const activeVirtualKeys = new Map<string, number>();
const keyRepeatHandles = new Map<
  string,
  { readonly delayId: number; intervalId?: number }
>();
let guestVolume = 1;

const stateLabel = computed(() => {
  switch (status.value) {
    case "empty":
      return "未加载";
    case "ready":
      return "已就绪";
    case "running":
      return "运行中";
    case "paused":
      return "已暂停";
    case "stopped":
      return "已停止";
    case "faulted":
      return "故障";
  }
});

const canStart = computed(
  () => hasLoaded.value && status.value === "ready" && !busy.value,
);
const canStop = computed(
  () => status.value === "running" || status.value === "paused",
);
const canReset = computed(
  () =>
    hasLoaded.value &&
    !busy.value &&
    (status.value === "stopped" ||
      status.value === "faulted" ||
      status.value === "ready"),
);
const backendLabel = computed(() => {
  switch (libraryBackend.value) {
    case "opfs":
      return "OPFS";
    case "indexeddb":
      return "IndexedDB";
    case "memory":
      return "内存（刷新即丢）";
  }
});
const screenAspectRatio = computed(
  () => `${screenWidth.value} / ${screenHeight.value}`,
);

const audioStatsText = computed(() => {
  if (!audioEnabled.value) return "音频：已关闭（宿主静音）";
  const stats = audioStats.value;
  if (stats === null) return "音频：等待首段 PCM";
  if (stats.error !== undefined) return `音频：不可用（${stats.error}）`;
  const state = stats.ready ? "运行中" : "待启动";
  return `音频：${state} · 播放 ${stats.playedFrames} 帧 · 欠载 ${stats.underrunFrames} 帧 · 上溢 ${stats.overrunChunks} 块`;
});

const osShellActive = computed(() => osEnabled.value && osView.value !== "app");
const osApps = computed<OsApp[]>(() => buildOsApps(library.value));
const osInstalledCount = computed(() => Math.max(0, osApps.value.length - 1));
const osCurrentApp = computed<OsApp | undefined>(
  () => osApps.value[osSelected.value],
);
const osMenuActions = computed(() => osMenuActionsFor(osCurrentApp.value));
const storeCurrentEntry = computed<StoreAppEntry | undefined>(
  () => OS_STORE_APPS[storeSelected.value],
);

function storePhaseOf(entry: StoreAppEntry) {
  return storeInstallPhase(
    entry,
    library.value,
    storeInstalling.value,
    storeErrors.value,
  );
}

function storeStatusOf(entry: StoreAppEntry): string {
  return storeStatusText(storePhaseOf(entry), storeErrors.value[entry.id]);
}

function storeActionOf(entry: StoreAppEntry | undefined): string {
  return entry === undefined ? "安装" : storeActionText(storePhaseOf(entry));
}

const osSoftbarLeft = computed(() => {
  if (osView.value === "home") return "菜单";
  if (osView.value === "store") return storeActionOf(storeCurrentEntry.value);
  return osMenuOpen.value ? "选择" : "打开";
});

const osSoftbarRight = computed(() => {
  if (osView.value === "home") return "商店";
  if (osView.value === "store") return "返回";
  return osMenuOpen.value ? "返回" : "选项";
});

watch(osApps, (apps) => {
  if (apps.length === 0) {
    osSelected.value = 0;
    return;
  }
  if (osSelected.value >= apps.length) {
    osSelected.value = apps.length - 1;
  }
});

watch(osMenuActions, (actions) => {
  if (actions.length === 0) {
    osMenuIndex.value = 0;
    osMenuOpen.value = false;
    return;
  }
  if (osMenuIndex.value >= actions.length) {
    osMenuIndex.value = actions.length - 1;
  }
});

function createCallbacks(): ClientCallbacks {
  return {
    onFrame: handleFrame,
    onState: handleState,
    onError: handleClientError,
    onAudio: (samples, format) => audioSink?.play(samples, format),
    onAudioStop: () => audioSink?.stop(),
    onAudioVolume: (volume) => {
      guestVolume = volume;
      applyAudioVolume();
    },
  };
}

async function createEmulatorClient(): Promise<EmulatorClient> {
  const callbacks = createCallbacks();
  try {
    if (typeof Worker !== "undefined") {
      const worker = new Worker(
        new URL("./emulator/session.worker.ts", import.meta.url),
        { type: "module" },
      );
      return new WorkerEmulatorClient(worker as unknown as WorkerLike, callbacks);
    }
  } catch (error) {
    console.error("无法创建模拟器 Worker，回退到本地会话：", error);
  }
  // 本地回退会带入整个模拟器与 Unicorn Wasm，仅在没有 Worker 时按需加载。
  const { LocalEmulatorClient } = await import("./emulator/localClient.ts");
  return new LocalEmulatorClient(callbacks);
}

function handleFrame(info: FrameInfo): void {
  frameCount.value = info.frame;
  if (info.pixels !== undefined) {
    const rgba = new Uint8ClampedArray(info.pixels.rgba);
    lastPixels.value = {
      width: info.pixels.width,
      height: info.pixels.height,
      rgba,
    };
    screenWidth.value = info.pixels.width;
    screenHeight.value = info.pixels.height;
    updateLayoutAndRedraw();
  }
  if (status.value !== info.state) status.value = info.state;
  if (info.fault !== undefined) {
    reportFault(info.fault);
  } else if (info.state === "running" || info.state === "ready") {
    fault.value = undefined;
  }
}

function handleState(info: StateInfo): void {
  status.value = info.state;
  if (info.fault !== undefined) {
    reportFault(info.fault);
  } else if (info.state !== "faulted") {
    fault.value = undefined;
  }
  if (info.state === "stopped" && info.exited === true) {
    notice.value =
      info.exitCode === undefined
        ? "应用已退出"
        : `应用已退出（退出码 ${info.exitCode}）`;
    if (osEnabled.value && osView.value === "app") {
      osMenuOpen.value = false;
      osCapturedKeydowns.clear();
      inputQueue.clear();
      osView.value = "home";
      void refreshLibrary();
    }
  }
}

function reportFault(next: SessionFault): void {
  const previous = fault.value;
  fault.value = next;
  if (
    previous === undefined ||
    previous.pc !== next.pc ||
    previous.codeName !== next.codeName ||
    previous.message !== next.message
  ) {
    console.error("模拟器运行故障：", next);
  }
}

function handleClientError(message: string, error?: unknown): void {
  console.error("模拟器错误：", error ?? message);
  errorMessage.value = message;
}

function currentLayout(): CanvasLayout {
  // 手机屏幕始终按固定设计宽度排版，缩放由机身 CSS zoom 负责；这样 0.5×–2×
  // 机身缩放不会反过来改变 Canvas 的 CSS 尺寸，屏幕内容也就不会被放大裁切。
  const width = DEVICE_SCREEN_CSS_WIDTH;
  const height = (width * screenHeight.value) / screenWidth.value;
  return computeCanvasLayout(
    screenWidth.value,
    screenHeight.value,
    width,
    height,
    { dpr: window.devicePixelRatio || 1 },
  );
}

function updateLayoutAndRedraw(): void {
  if (presenter === null) return;
  presenter.setSmoothing(smoothing.value);
  const layout = currentLayout();
  const pixels = lastPixels.value;
  if (pixels !== null) {
    presenter.presentRgba(pixels.rgba, pixels.width, pixels.height, layout);
  } else {
    presenter.applyLayout(layout);
  }
}

function detachPointer(): void {
  pointerDetach?.();
  pointerDetach = null;
}

function attachPointer(width: number, height: number): void {
  detachPointer();
  if (canvasRef.value === null) return;
  pointerDetach = attachCanvasPointerInput(
    canvasRef.value as unknown as PointerTargetLike,
    inputQueue,
    { screenWidth: width, screenHeight: height },
  );
}

function bindKeyboardInput(): void {
  keyboardHandle?.detach();
  keyboardHandle = attachKeyboardInput(
    window as unknown as KeyboardTargetLike,
    inputQueue,
    {
      keymap: keymap.value,
      interceptKey: (kind, code) => interceptOsKey(kind, code),
    },
  );
}

/**
 * OS 桌面优先消费按键；返回 true 表示已消费，不再写入 Guest 输入队列。
 * keydown 被消费后记录 code，保证后续 keyup 也不会误送给 Guest。
 */
function interceptOsKey(kind: "keydown" | "keyup", code: number): boolean {
  if (kind === "keydown") {
    if (!osShellActive.value) return false;
    osCapturedKeydowns.add(code);
    handleOsShellKey(code);
    return true;
  }
  if (osCapturedKeydowns.delete(code)) return true;
  return osShellActive.value;
}

function handleOsShellKey(code: number): void {
  if (osView.value === "home") {
    handleOsHomeKey(code);
    return;
  }
  if (osView.value === "apps") {
    handleOsAppsKey(code);
    return;
  }
  if (osView.value === "store") {
    handleOsStoreKey(code);
    return;
  }
}

function handleOsHomeKey(code: number): void {
  if (code === MRP_KEY.ENTER || code === MRP_KEY.SOFT_LEFT) {
    openOsApps();
    return;
  }
  if (code === MRP_KEY.SOFT_RIGHT) {
    openOsStore("home");
  }
}

function handleOsAppsKey(code: number): void {
  if (osMenuOpen.value) {
    handleOsMenuKey(code);
    return;
  }
  if (code === MRP_KEY.SOFT_RIGHT) {
    osMenuOpen.value = true;
    osMenuIndex.value = 0;
    return;
  }
  if (code === MRP_KEY.ESCAPE) {
    osMenuOpen.value = false;
    osView.value = "home";
    return;
  }
  if (
    code === MRP_KEY.UP ||
    code === MRP_KEY.DOWN ||
    code === MRP_KEY.LEFT ||
    code === MRP_KEY.RIGHT
  ) {
    const direction: OsDirection =
      code === MRP_KEY.UP
        ? "up"
        : code === MRP_KEY.DOWN
          ? "down"
          : code === MRP_KEY.LEFT
            ? "left"
            : "right";
    osSelected.value = moveOsSelection(
      osSelected.value,
      osApps.value.length,
      direction,
    );
    return;
  }
  if (code === MRP_KEY.ENTER || code === MRP_KEY.SOFT_LEFT) {
    void launchOsApp(osCurrentApp.value);
    return;
  }
  if (code >= MRP_KEY.DIGIT_1 && code <= MRP_KEY.DIGIT_9) {
    const index = code - MRP_KEY.DIGIT_1;
    if (index < osApps.value.length) osSelected.value = index;
  }
}

function handleOsStoreKey(code: number): void {
  if (code === MRP_KEY.UP || code === MRP_KEY.DOWN) {
    storeSelected.value = moveOsMenuSelection(
      storeSelected.value,
      OS_STORE_APPS.length,
      code === MRP_KEY.UP ? "up" : "down",
    );
    return;
  }
  if (code === MRP_KEY.SOFT_RIGHT || code === MRP_KEY.ESCAPE) {
    leaveOsStore();
    return;
  }
  if (code === MRP_KEY.ENTER || code === MRP_KEY.SOFT_LEFT) {
    void activateStoreEntry(OS_STORE_APPS[storeSelected.value]);
    return;
  }
  if (code >= MRP_KEY.DIGIT_1 && code <= MRP_KEY.DIGIT_9) {
    const index = code - MRP_KEY.DIGIT_1;
    if (index < OS_STORE_APPS.length) storeSelected.value = index;
  }
}

function handleOsMenuKey(code: number): void {
  if (code === MRP_KEY.UP || code === MRP_KEY.DOWN) {
    osMenuIndex.value = moveOsMenuSelection(
      osMenuIndex.value,
      osMenuActions.value.length,
      code === MRP_KEY.UP ? "up" : "down",
    );
    return;
  }
  if (code === MRP_KEY.SOFT_RIGHT || code === MRP_KEY.ESCAPE) {
    osMenuOpen.value = false;
    return;
  }
  if (code === MRP_KEY.ENTER || code === MRP_KEY.SOFT_LEFT) {
    void activateOsMenuAction(osMenuActions.value[osMenuIndex.value]?.id);
  }
}

function onOsAppClick(index: number): void {
  osSelected.value = index;
  osMenuOpen.value = false;
  void launchOsApp(osApps.value[index]);
}

function onOsStoreItemClick(index: number): void {
  storeSelected.value = index;
  void activateStoreEntry(OS_STORE_APPS[index]);
}

function openOsApps(): void {
  if (!osEnabled.value) return;
  osMenuOpen.value = false;
  osCapturedKeydowns.clear();
  osView.value = "apps";
}

function openOsStore(from: "home" | "apps"): void {
  if (!osEnabled.value) return;
  osMenuOpen.value = false;
  osCapturedKeydowns.clear();
  osStoreReturnView.value = from;
  storeSelected.value = 0;
  osView.value = "store";
}

function leaveOsStore(): void {
  osView.value = osStoreReturnView.value;
  osMenuOpen.value = false;
}

function findStoreSample(entry: StoreAppEntry): SampleSummary | undefined {
  const target = entry.fileName.toLowerCase();
  return library.value.find((sample) => sample.name.toLowerCase() === target);
}

function setStoreInstalling(id: string, installing: boolean): void {
  const next = new Set(storeInstalling.value);
  if (installing) next.add(id);
  else next.delete(id);
  storeInstalling.value = next;
}

function setStoreError(id: string, message: string | undefined): void {
  const next = { ...storeErrors.value };
  if (message === undefined) delete next[id];
  else next[id] = message;
  storeErrors.value = next;
}

async function installStoreApp(entry: StoreAppEntry): Promise<void> {
  if (store === null) {
    errorMessage.value = "样本库尚未初始化，无法安装应用";
    return;
  }
  if (storeInstalling.value.has(entry.id)) return;
  if (findStoreSample(entry) !== undefined) {
    notice.value = `已安装：${entry.name}`;
    return;
  }
  setStoreInstalling(entry.id, true);
  setStoreError(entry.id, undefined);
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(entry.url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length === 0) throw new Error("下载内容为空");
    await store.save(entry.fileName, bytes);
    await refreshLibrary();
    notice.value = `已安装：${entry.name}`;
  } catch (error) {
    console.error(`安装 ${entry.name} 失败：`, error);
    const message =
      error instanceof Error && error.name === "AbortError"
        ? "下载超时"
        : describeError(error);
    setStoreError(entry.id, message);
    notice.value = `安装失败：${entry.name}`;
  } finally {
    window.clearTimeout(timeout);
    setStoreInstalling(entry.id, false);
  }
}

async function activateStoreEntry(entry: StoreAppEntry | undefined): Promise<void> {
  if (entry === undefined) return;
  const sample = findStoreSample(entry);
  if (sample === undefined) {
    await installStoreApp(entry);
    return;
  }
  if (store === null || busy.value) return;
  try {
    const bytes = await store.load(sample.id);
    if (bytes === undefined) {
      errorMessage.value = `应用文件不存在：${sample.name}`;
      return;
    }
    await loadBytes(bytes, sample.name);
  } catch (error) {
    console.error(`打开商店应用 ${entry.name} 失败：`, error);
    errorMessage.value = `打开失败：${describeError(error)}`;
    return;
  }
  if (status.value === "ready") {
    enterOsAppView();
    handleStart();
  }
}

async function activateOsMenuAction(action: OsMenuActionId | undefined): Promise<void> {
  switch (action) {
    case "open":
      osMenuOpen.value = false;
      await launchOsApp(osCurrentApp.value);
      return;
    case "import":
      osMenuOpen.value = false;
      openFilePicker();
      return;
    case "delete": {
      const app = osCurrentApp.value;
      osMenuOpen.value = false;
      if (app === undefined || app.source.kind !== "sample") return;
      const sampleId = app.source.sampleId;
      const target = library.value.find((item) => item.id === sampleId);
      if (target !== undefined) await deleteLibrarySample(target);
      return;
    }
    case "refresh":
      osMenuOpen.value = false;
      await refreshLibrary();
      notice.value = "应用列表已刷新";
      return;
    case "home":
      osMenuOpen.value = false;
      showOsHome();
      return;
    case "exit-os":
      osMenuOpen.value = false;
      setOsMode(false);
      return;
    case undefined:
      return;
  }
}

async function launchOsApp(app: OsApp | undefined): Promise<void> {
  if (app === undefined) return;
  if (app.source.kind === "store") {
    openOsStore("apps");
    return;
  }
  if (busy.value) return;
  osMenuOpen.value = false;
  inputQueue.clear();
  try {
    if (store === null) {
      errorMessage.value = "样本库尚未初始化，无法启动应用";
      return;
    }
    const bytes = await store.load(app.source.sampleId);
    if (bytes === undefined) {
      errorMessage.value = `应用文件不存在：${app.fileName}`;
      return;
    }
    await loadBytes(bytes, app.fileName);
  } catch (error) {
    console.error(`启动应用 ${app.fileName} 失败：`, error);
    errorMessage.value = `启动失败：${describeError(error)}`;
    return;
  }
  if (status.value === "ready") {
    osView.value = "app";
    handleStart();
  }
}

function showOsHome(): void {
  if (!osEnabled.value) return;
  osMenuOpen.value = false;
  osCapturedKeydowns.clear();
  releaseActiveVirtualKeys();
  inputQueue.clear();
  if (client !== null && (status.value === "running" || status.value === "paused")) {
    client.stop();
  }
  osView.value = "home";
  void refreshLibrary();
}

function setOsMode(enabled: boolean): void {
  if (osEnabled.value === enabled) return;
  osEnabled.value = enabled;
  osMenuOpen.value = false;
  osCapturedKeydowns.clear();
  inputQueue.clear();
  if (enabled) {
    osView.value = "home";
    if (client !== null && (status.value === "running" || status.value === "paused")) {
      client.stop();
    }
    notice.value = "功能机系统模式：已回到桌面";
    void refreshLibrary();
  } else {
    notice.value = "已切换到直接模式";
  }
}

function toggleOsMode(): void {
  setOsMode(!osEnabled.value);
}

/** 功能机系统模式下进入应用画面；桌面层隐藏，按键照常送往 Guest。 */
function enterOsAppView(): void {
  if (!osEnabled.value) return;
  osMenuOpen.value = false;
  osView.value = "app";
}

async function loadBytes(
  bytes: Uint8Array,
  name: string,
  options: LoadOptions = {},
): Promise<void> {
  if (client === null) {
    const error = new Error("模拟器客户端尚未初始化，无法加载 MRP 样本");
    errorMessage.value = `加载失败：${error.message}`;
    throw error;
  }
  busy.value = true;
  errorMessage.value = null;
  fault.value = undefined;
  notice.value = null;
  try {
    const result = await client.load(bytes, {
      diagnosticsLimit: 60,
      ...options,
    });
    currentBytes = new Uint8Array(bytes);
    loadedName.value = name;
    screenWidth.value = result.width;
    screenHeight.value = result.height;
    status.value = result.state;
    frameCount.value = 0;
    fps.value = 0;
    fpsLastAt = 0;
    fpsLastFrameCount = 0;
    lastPixels.value = null;
    lastTickAt = undefined;
    hasLoaded.value = true;
    if (result.fault !== undefined) {
      reportFault(result.fault);
    }
    attachPointer(result.width, result.height);
    updateLayoutAndRedraw();
  } catch (error) {
    hasLoaded.value = false;
    status.value = "empty";
    console.error(`加载 ${name} 失败：`, error);
    errorMessage.value = `加载失败：${describeError(error)}`;
    throw error instanceof Error ? error : new Error(describeError(error));
  } finally {
    busy.value = false;
  }
}

function handleStart(): void {
  if (client === null || !canStart.value) return;
  if (osShellActive.value) return;
  errorMessage.value = null;
  fault.value = undefined;
  notice.value = null;
  lastTickAt = undefined;
  client.start();
}

function handlePause(): void {
  client?.pause();
}

function handleResume(): void {
  client?.resume();
}

function handleStop(): void {
  client?.stop();
}

async function handleReset(): Promise<void> {
  if (osShellActive.value) return;
  if (currentBytes === null) return;
  const bytes = currentBytes;
  const name = loadedName.value ?? "sample.mrp";
  detachPointer();
  lastPixels.value = null;
  updateLayoutAndRedraw();
  try {
    await loadBytes(bytes, name);
  } catch {
    // 错误已由 loadBytes 弹出并显示在错误横幅中。
    return;
  }
  if (status.value === "ready") handleStart();
}

function handleScreenshot(): void {
  if (presenter === null) return;
  try {
    const dataUrl = presenter.captureDataUrl("image/png");
    const anchor = document.createElement("a");
    anchor.href = dataUrl;
    anchor.download = `${(loadedName.value ?? "mrp").replace(/\.mrp$/i, "")}-${Date.now()}.png`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    notice.value = "截图已导出为 PNG";
  } catch (error) {
    console.error("截图失败：", error);
    errorMessage.value = `截图失败：${describeError(error)}`;
  }
}

async function refreshLibrary(): Promise<void> {
  if (store === null) return;
  try {
    library.value = await store.list();
    libraryBackend.value = store.backend;
  } catch (error) {
    console.error("读取样本库失败：", error);
    errorMessage.value = `读取样本库失败：${describeError(error)}`;
  }
}

async function deleteLibrarySample(sample: SampleSummary): Promise<void> {
  if (store === null) return;
  try {
    await store.remove(sample.id);
    await refreshLibrary();
    notice.value = `已删除样本：${sample.name}`;
  } catch (error) {
    console.error(`删除样本 ${sample.name} 失败：`, error);
    errorMessage.value = `删除样本失败：${describeError(error)}`;
  }
}

async function importFiles(files: readonly File[]): Promise<void> {
  if (store === null || files.length === 0) return;
  // OS 桌面模式下导入即“安装应用”：只写入样本库并刷新桌面，不自动加载到画布。
  const stayOnOsHome = osShellActive.value;
  let firstImported = false;
  let importedCount = 0;
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await store.save(file.name, bytes);
      importedCount += 1;
      await refreshLibrary();
      if (!stayOnOsHome && !firstImported) {
        firstImported = true;
        await loadBytes(bytes, file.name);
      }
    } catch (error) {
      console.error(`导入 ${file.name} 失败：`, error);
      errorMessage.value = `导入 ${file.name} 失败：${describeError(error)}`;
    }
  }
  if (stayOnOsHome && importedCount > 0) {
    notice.value = `已导入 ${importedCount} 个应用`;
  }
}

async function onFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = input.files === null ? [] : Array.from(input.files);
  input.value = "";
  await importFiles(files);
}

function openFilePicker(): void {
  fileInput.value?.click();
}

function onDragOver(): void {
  dragActive.value = true;
}

function onDragLeave(): void {
  dragActive.value = false;
}

async function onDrop(event: DragEvent): Promise<void> {
  dragActive.value = false;
  const files = event.dataTransfer?.files;
  if (files !== undefined && files !== null) {
    await importFiles(Array.from(files));
  }
}

function onKeyDown(code: number): void {
  setKeyPressed(code, true);
  if (interceptOsKey("keydown", code)) return;
  inputQueue.pushKey("keydown", code);
}

function onKeyUp(code: number): void {
  setKeyPressed(code, false);
  if (interceptOsKey("keyup", code)) return;
  inputQueue.pushKey("keyup", code);
}

function setKeyPressed(code: number, pressed: boolean): void {
  if (pressedCodes.value.has(code) === pressed) return;
  const next = new Set(pressedCodes.value);
  if (pressed) next.add(code);
  else next.delete(code);
  pressedCodes.value = next;
}

function stopKeyRepeat(id: string): void {
  const handle = keyRepeatHandles.get(id);
  if (handle === undefined) return;
  window.clearTimeout(handle.delayId);
  if (handle.intervalId !== undefined) window.clearInterval(handle.intervalId);
  keyRepeatHandles.delete(id);
}

function startKeyRepeat(id: string, code: number): void {
  stopKeyRepeat(id);
  const handle: { readonly delayId: number; intervalId?: number } = {
    delayId: window.setTimeout(() => {
      handle.intervalId = window.setInterval(() => {
        if (activeVirtualKeys.get(id) === code) onKeyDown(code);
      }, KEY_REPEAT_INTERVAL_MS);
    }, KEY_REPEAT_DELAY_MS),
  };
  keyRepeatHandles.set(id, handle);
}

/**
 * 实体按键按下：写入输入队列，并将指针捕获在当前键上，避免手指滑出后
 * 丢失 keyup。方向键与数字键支持长按连发，模拟功能机键盘行为。
 */
function onVirtualKeyDown(
  id: string,
  code: number,
  event: PointerEvent,
  repeatable = true,
): void {
  if (activeVirtualKeys.has(id)) return;
  activeVirtualKeys.set(id, code);
  (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
  onKeyDown(code);
  if (repeatable) startKeyRepeat(id, code);
}

function onVirtualKeyUp(id: string): void {
  stopKeyRepeat(id);
  const code = activeVirtualKeys.get(id);
  if (code === undefined) return;
  activeVirtualKeys.delete(id);
  onKeyUp(code);
}

function releaseActiveVirtualKeys(): void {
  for (const id of [...activeVirtualKeys.keys()]) onVirtualKeyUp(id);
}

/** 指针在按键之外抬起 / 浏览器失焦时兜底释放，避免 Guest 收到卡住的按键。 */
function releaseActiveKeys(): void {
  releaseActiveVirtualKeys();
  for (const code of [...pressedCodes.value]) onKeyUp(code);
}

function toggleScreen(): void {
  screenOn.value = !screenOn.value;
  notice.value = screenOn.value ? "屏幕已点亮" : "屏幕已熄灭";
}

function onFullscreenChange(): void {
  isFullscreen.value = document.fullscreenElement !== null;
}

async function toggleFullscreen(): Promise<void> {
  try {
    if (document.fullscreenElement !== null) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch (error) {
    console.error("切换全屏失败：", error);
    notice.value = `全屏切换失败：${describeError(error)}`;
  }
}

function toggleSettings(): void {
  showSettings.value = !showSettings.value;
}

function applyAudioVolume(): void {
  audioSink?.setVolume(hostVolume.value * guestVolume);
}

function adjustHostVolume(direction: 1 | -1): void {
  const index = HOST_VOLUME_STEPS.findIndex(
    (step) => Math.abs(step - hostVolume.value) < 0.001,
  );
  const next = Math.min(
    HOST_VOLUME_STEPS.length - 1,
    Math.max(0, (index === -1 ? HOST_VOLUME_STEPS.length - 1 : index) + direction),
  );
  const value = HOST_VOLUME_STEPS[next]!;
  if (value === hostVolume.value) return;
  hostVolume.value = value;
  applyAudioVolume();
  audioStats.value = audioSink?.getStats() ?? null;
  notice.value = value === 0 ? "宿主音量：静音" : `宿主音量：${Math.round(value * 100)}%`;
}

function onKeymapChange(): void {
  keyboardHandle?.setKeymap(keymap.value);
}

function refreshAudioStats(): void {
  if (audioSink === null) return;
  audioSink.requestStats();
  audioStats.value = audioSink.getStats();
  const now = performance.now();
  if (fpsLastAt === 0) {
    fpsLastAt = now;
    fpsLastFrameCount = frameCount.value;
  } else {
    const elapsed = now - fpsLastAt;
    if (elapsed >= 400) {
      const delta = Math.max(0, frameCount.value - fpsLastFrameCount);
      fps.value = delta / (elapsed / 1000);
      fpsLastFrameCount = frameCount.value;
      fpsLastAt = now;
    }
  }
}

function onAudioEnabledChange(): void {
  audioSink?.setEnabled(audioEnabled.value);
  client?.setAudioEnabled(audioEnabled.value);
  audioStats.value = audioSink?.getStats() ?? null;
}

function onWindowBlur(): void {
  releaseActiveKeys();
}

function onGlobalPointerEnd(): void {
  releaseActiveVirtualKeys();
}

function onOnline(): void {
  online.value = true;
}

function onOffline(): void {
  online.value = false;
  notice.value = "当前浏览器处于离线状态：网络连接将失败";
}

function adjustZoom(direction: 1 | -1): void {
  const index = ZOOM_LEVELS.indexOf(zoom.value as (typeof ZOOM_LEVELS)[number]);
  const next = Math.min(
    ZOOM_LEVELS.length - 1,
    Math.max(0, (index === -1 ? 1 : index) + direction),
  );
  zoom.value = ZOOM_LEVELS[next]!;
}

function onHostShortcut(event: KeyboardEvent): void {
  // 在输入框 / vConsole 中按 Ctrl+Backspace 等键时，不应触发宿主快捷键。
  if (isEditableKeyboardTarget(event.target as KeyboardEventTargetLike | null)) return;
  const action = resolveHostShortcut(event);
  if (action === undefined) return;
  event.preventDefault();
  switch (action) {
    case "toggle-run":
      if (status.value === "running") handlePause();
      else if (status.value === "paused") handleResume();
      else if (canStart.value) handleStart();
      return;
    case "reset":
      void handleReset();
      return;
    case "screenshot":
      handleScreenshot();
      return;
    case "zoom-in":
      adjustZoom(1);
      return;
    case "zoom-out":
      adjustZoom(-1);
      return;
  }
}

function loop(timestamp: number): void {
  rafHandle = requestAnimationFrame(loop);
  if (client === null) return;
  if (inputQueue.size > 0) {
    const events = inputQueue.poll();
    if (
      status.value === "running" ||
      status.value === "paused" ||
      status.value === "ready"
    ) {
      client.enqueueInput(events);
    }
  }
  if (
    status.value === "running" &&
    shouldTickFrame(lastTickAt, timestamp, frameCap.value)
  ) {
    lastTickAt = timestamp;
    client.tick(timestamp);
  }
}

onMounted(async () => {
  if (canvasRef.value !== null) {
    presenter = new CanvasPresenter(canvasRef.value);
  }
  inputQueue = new InputQueue();
  bindKeyboardInput();
  online.value =
    typeof navigator === "undefined" || navigator.onLine !== false;
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  audioSink = new WebAudioSink({
    onError: (message) => {
      errorMessage.value = `音频初始化失败：${message}`;
      audioStats.value = audioSink?.getStats() ?? null;
    },
  });
  audioSink.setEnabled(audioEnabled.value);
  applyAudioVolume();
  audioStatsTimer = window.setInterval(refreshAudioStats, 500);
  osClock.value = formatOsClock(new Date());
  osDate.value = formatOsDate(new Date());
  osClockTimer = window.setInterval(() => {
    const now = new Date();
    osClock.value = formatOsClock(now);
    osDate.value = formatOsDate(now);
  }, 1000);
  let createdClient: EmulatorClient;
  try {
    createdClient = await createEmulatorClient();
  } catch (error) {
    console.error("初始化模拟器失败：", error);
    errorMessage.value = `初始化模拟器失败：${describeError(error)}`;
    return;
  }
  if (disposed) {
    createdClient.dispose();
    return;
  }
  client = createdClient;
  try {
    store = await openSampleLibrary();
    await refreshLibrary();
  } catch (error) {
    console.error("初始化样本库失败：", error);
    errorMessage.value = `初始化样本库失败：${describeError(error)}`;
  }
  window.addEventListener("resize", updateLayoutAndRedraw);
  window.addEventListener("keydown", onHostShortcut);
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("pointerup", onGlobalPointerEnd);
  window.addEventListener("pointercancel", onGlobalPointerEnd);
  window.addEventListener("fullscreenchange", onFullscreenChange);
  isFullscreen.value = document.fullscreenElement !== null;
  updateLayoutAndRedraw();
  rafHandle = requestAnimationFrame(loop);
});

onBeforeUnmount(() => {
  disposed = true;
  cancelAnimationFrame(rafHandle);
  releaseActiveKeys();
  window.removeEventListener("resize", updateLayoutAndRedraw);
  window.removeEventListener("keydown", onHostShortcut);
  window.removeEventListener("blur", onWindowBlur);
  window.removeEventListener("pointerup", onGlobalPointerEnd);
  window.removeEventListener("pointercancel", onGlobalPointerEnd);
  window.removeEventListener("online", onOnline);
  window.removeEventListener("offline", onOffline);
  window.removeEventListener("fullscreenchange", onFullscreenChange);
  if (audioStatsTimer !== undefined) {
    window.clearInterval(audioStatsTimer);
    audioStatsTimer = undefined;
  }
  if (osClockTimer !== undefined) {
    window.clearInterval(osClockTimer);
    osClockTimer = undefined;
  }
  detachPointer();
  keyboardHandle?.detach();
  keyboardHandle = null;
  client?.dispose();
  client = null;
  audioSink?.dispose();
  audioSink = null;
  presenter = null;
});
</script>

<template>
  <div
    class="app"
    :class="[
      { dragging: dragActive, 'show-hits': showHits },
      `app--device-${devicePosition}`,
    ]"
    @dragover.prevent="onDragOver"
    @dragleave.prevent="onDragLeave"
    @drop.prevent="onDrop"
  >
    <h1 class="visually-hidden">{{ APP_TITLE }}</h1>
    <p v-if="showFps" class="debug-fps" data-testid="fps-overlay" aria-label="模拟器帧率">
      FPS {{ fps.toFixed(0) }}
    </p>
    <div class="visually-hidden">
      <span class="badge" :class="`state-${status}`" data-testid="state">
        {{ stateLabel }}
      </span>
      <span data-testid="frame-count">帧 {{ frameCount }}</span>
      <span data-testid="fps">FPS {{ fps.toFixed(0) }}</span>
      <span>{{ screenWidth }}×{{ screenHeight }}</span>
      <span data-testid="backend">样本库：{{ backendLabel }}</span>
      <span v-if="loadedName" data-testid="loaded-name">{{ loadedName }}</span>
      <span data-testid="ui-mode">{{ uiModeLabel(osEnabled ? "os" : "direct") }}</span>
      <span data-testid="os-view">{{ osEnabled ? osView : "direct" }}</span>
      <span data-testid="audio-status">{{ audioStatsText }}</span>
      <span v-if="!online" data-testid="offline">离线</span>
    </div>

    <main class="workspace">
      <section class="stage-column">
        <div class="device-stage">
          <header class="toolbar" role="toolbar" aria-label="运行控制">
            <button
              type="button"
              class="tool-btn"
              data-testid="choose-file"
              :disabled="busy"
              aria-label="选择 .mrp 文件"
              title="选择 .mrp 文件（也可拖入）"
              @click="openFilePicker"
            >
              <ToolIcon name="file" />
            </button>
            <input
              ref="fileInput"
              class="visually-hidden"
              type="file"
              accept=".mrp,application/octet-stream"
              multiple
              @change="onFileChange"
            />
            <button
              type="button"
              class="tool-btn"
              :class="{ 'tool-btn--active': showSettings }"
              :aria-expanded="showSettings"
              :aria-pressed="showSettings"
              data-testid="toggle-settings"
              aria-label="设置"
              title="设置"
              @click="toggleSettings"
            >
              <ToolIcon name="settings" />
            </button>
            <button
              type="button"
              class="tool-btn"
              :class="{ 'tool-btn--active': osEnabled }"
              :aria-pressed="osEnabled"
              data-testid="toggle-os-mode"
              :aria-label="osEnabled ? '切换到直接模式' : '切换到功能机系统模式'"
              :title="osEnabled ? '切换到直接模式' : '切换到功能机系统模式'"
              @click="toggleOsMode"
            >
              <ToolIcon name="os" />
            </button>
            <button
              v-if="osEnabled && osView === 'app'"
              type="button"
              class="tool-btn"
              data-testid="os-home"
              aria-label="返回手机主页"
              title="返回手机主页"
              @click="showOsHome"
            >
              <ToolIcon name="home" />
            </button>
            <template v-if="SHOW_RUN_CONTROLS">
              <span class="toolbar__divider" aria-hidden="true"></span>
              <button
                type="button"
                class="tool-btn"
                data-testid="start"
                :disabled="!canStart"
                aria-label="启动"
                title="启动"
                @click="handleStart"
              >
                <ToolIcon name="play" />
              </button>
              <button
                type="button"
                class="tool-btn"
                data-testid="pause"
                :disabled="status !== 'running'"
                aria-label="暂停"
                title="暂停"
                @click="handlePause"
              >
                <ToolIcon name="pause" />
              </button>
              <button
                type="button"
                class="tool-btn"
                data-testid="resume"
                :disabled="status !== 'paused'"
                aria-label="继续"
                title="继续"
                @click="handleResume"
              >
                <ToolIcon name="resume" />
              </button>
              <button
                type="button"
                class="tool-btn"
                data-testid="stop"
                :disabled="!canStop"
                aria-label="停止"
                title="停止"
                @click="handleStop"
              >
                <ToolIcon name="stop" />
              </button>
              <button
                type="button"
                class="tool-btn"
                data-testid="reset"
                :disabled="!canReset"
                aria-label="重置"
                title="重置"
                @click="handleReset"
              >
                <ToolIcon name="reset" />
              </button>
              <span class="toolbar__divider" aria-hidden="true"></span>
            </template>
            <button
              type="button"
              class="tool-btn"
              data-testid="screenshot"
              :disabled="lastPixels === null"
              aria-label="截图"
              title="截图"
              @click="handleScreenshot"
            >
              <ToolIcon name="camera" />
            </button>
            <button
              type="button"
              class="tool-btn"
              :class="{ 'tool-btn--active': !screenOn }"
              :aria-pressed="!screenOn"
              data-testid="toggle-screen"
              :aria-label="screenOn ? '熄灭屏幕' : '点亮屏幕'"
              :title="screenOn ? '熄灭屏幕' : '点亮屏幕'"
              @click="toggleScreen"
            >
              <ToolIcon :name="screenOn ? 'screen-off' : 'screen'" />
            </button>
            <button
              v-if="fullscreenAvailable"
              type="button"
              class="tool-btn"
              :class="{ 'tool-btn--active': isFullscreen }"
              :aria-pressed="isFullscreen"
              data-testid="toggle-fullscreen"
              :aria-label="isFullscreen ? '退出全屏' : '全屏'"
              :title="isFullscreen ? '退出全屏' : '全屏'"
              @click="toggleFullscreen"
            >
              <ToolIcon name="fullscreen" />
            </button>
          </header>

          <div class="device-viewport" :style="{ zoom: String(zoom) }">
            <section
              class="device"
              :class="{ 'device--screen-off': !screenOn }"
              aria-label="MRP 功能机"
              @contextmenu.prevent
              @selectstart.prevent
            >
              <div class="device__screen">
                <div
                  class="device__screen-host"
                  data-testid="stage"
                  :style="{ aspectRatio: screenAspectRatio }"
                >
                  <canvas
                    ref="canvasRef"
                    class="screen"
                    data-testid="screen"
                    aria-label="MRP 屏幕"
                  ></canvas>
                  <div
                    v-if="osShellActive"
                    class="os-shell"
                    data-testid="os-shell"
                    aria-label="MRP OS 桌面"
                  >
                    <header class="os-shell__status">
                      <span
                        class="os-shell__signal"
                        :class="{ 'is-offline': !online }"
                        aria-hidden="true"
                      >
                        <i></i><i></i><i></i><i></i>
                      </span>
                      <span class="os-shell__clock">{{ osClock }}</span>
                      <span class="os-shell__battery" aria-hidden="true"><i></i></span>
                    </header>
                    <template v-if="osView === 'home'">
                      <div class="os-home" data-testid="os-home-screen">
                        <div class="os-home__time">{{ osClock }}</div>
                        <div class="os-home__date">{{ osDate }}</div>
                        <p class="os-home__hint">按左软键 / OK 进入应用列表</p>
                      </div>
                    </template>
                    <template v-else-if="osView === 'apps'">
                      <div class="os-shell__heading">
                        <strong>应用</strong>
                        <span>{{ osInstalledCount }} 个 · 已安装</span>
                      </div>
                      <div class="os-shell__grid" role="listbox" aria-label="已安装应用">
                        <button
                          v-for="(app, index) in osApps"
                          :key="app.key"
                          type="button"
                          class="os-app"
                          :class="{ 'os-app--selected': index === osSelected }"
                          role="option"
                          :aria-selected="index === osSelected"
                          :aria-label="app.name"
                          :data-testid="`os-app-${index}`"
                          @click="onOsAppClick(index)"
                        >
                          <span
                            class="os-app__icon"
                            :style="{ '--app-hue': appHue(app.key) }"
                            aria-hidden="true"
                          >{{ appGlyph(app.name) }}</span>
                          <span class="os-app__name">{{ app.name }}</span>
                        </button>
                      </div>
                      <p v-if="library.length === 0" class="os-shell__hint">
                        导入 .mrp 文件或从应用商店安装应用到桌面
                      </p>
                    </template>
                    <template v-else>
                      <div class="os-shell__heading">
                        <strong>应用商店</strong>
                        <span>{{ OS_STORE_APPS.length }} 个 · 在线安装</span>
                      </div>
                      <div class="os-store" role="listbox" aria-label="应用商店">
                        <button
                          v-for="(entry, index) in OS_STORE_APPS"
                          :key="entry.id"
                          type="button"
                          class="os-store-item"
                          :class="{ 'os-store-item--selected': index === storeSelected }"
                          role="option"
                          :aria-selected="index === storeSelected"
                          :aria-label="`${entry.name}：${storeStatusOf(entry)}`"
                          :data-testid="`os-store-item-${index}`"
                          @click="onOsStoreItemClick(index)"
                        >
                          <span
                            class="os-store-item__icon"
                            :style="{ '--app-hue': appHue(entry.id) }"
                            aria-hidden="true"
                          >{{ appGlyph(entry.name) }}</span>
                          <span class="os-store-item__body">
                            <span class="os-store-item__name">{{ entry.name }}</span>
                            <span class="os-store-item__status">{{ storeStatusOf(entry) }}</span>
                          </span>
                          <span class="os-store-item__action">{{ storeActionOf(entry) }}</span>
                        </button>
                      </div>
                      <p class="os-shell__hint">从在线地址下载 .mrp 并安装到样本库</p>
                    </template>
                    <footer class="os-shell__softbar">
                      <span>{{ osSoftbarLeft }}</span>
                      <span>{{ osSoftbarRight }}</span>
                    </footer>
                    <div
                      v-if="osView === 'apps' && osMenuOpen"
                      class="os-menu"
                      data-testid="os-menu"
                      role="menu"
                    >
                      <div class="os-menu__title">{{ osCurrentApp?.name ?? "应用" }}</div>
                      <button
                        v-for="(action, index) in osMenuActions"
                        :key="action.id"
                        type="button"
                        class="os-menu__item"
                        :class="{
                          'os-menu__item--selected': index === osMenuIndex,
                          'os-menu__item--danger': action.danger === true,
                        }"
                        role="menuitem"
                        :data-testid="`os-menu-${action.id}`"
                        @click.stop="activateOsMenuAction(action.id)"
                      >
                        {{ action.label }}
                      </button>
                    </div>
                  </div>
                  <div v-if="busy" class="stage-overlay">正在加载…</div>
                  <div v-else-if="!hasLoaded && !osShellActive" class="stage-hint">
                    <strong>拖入 .mrp 开始运行</strong>
                    <span class="stage-hint__text">或使用上方工具栏加载文件</span>
                    <div class="stage-hint__actions">
                      <button
                        type="button"
                        class="stage-hint__button stage-hint__button--ghost"
                        @click="openFilePicker"
                      >
                        选择文件
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              <div
                v-if="showKeypad"
                class="device__keypad"
                role="group"
                aria-label="实体键盘"
                data-testid="keypad"
              >
                <div class="keypad__top">
                  <button
                    type="button"
                    class="key key--soft key--soft-left"
                    :class="{ 'is-pressed': pressedCodes.has(MRP_KEY.SOFT_LEFT) }"
                    data-testid="key-soft-left"
                    aria-label="左软键"
                    title="左软键"
                    @pointerdown.prevent="onVirtualKeyDown('soft-left', MRP_KEY.SOFT_LEFT, $event, false)"
                    @pointerup.prevent="onVirtualKeyUp('soft-left')"
                    @pointercancel.prevent="onVirtualKeyUp('soft-left')"
                    @lostpointercapture="onVirtualKeyUp('soft-left')"
                  >
                    <svg class="key__icon key__icon--dash" viewBox="0 0 40 10" aria-hidden="true">
                      <path d="M4 5h32" />
                    </svg>
                  </button>

                  <div class="device__dpad" role="group" aria-label="方向键">
                    <button
                      type="button"
                      class="key key--up"
                      :class="{ 'is-pressed': pressedCodes.has(MRP_KEY.UP) }"
                      aria-label="上"
                      title="上"
                      @pointerdown.prevent="onVirtualKeyDown('up', MRP_KEY.UP, $event)"
                      @pointerup.prevent="onVirtualKeyUp('up')"
                      @pointercancel.prevent="onVirtualKeyUp('up')"
                      @lostpointercapture="onVirtualKeyUp('up')"
                    ></button>
                    <button
                      type="button"
                      class="key key--left"
                      :class="{ 'is-pressed': pressedCodes.has(MRP_KEY.LEFT) }"
                      aria-label="左"
                      title="左"
                      @pointerdown.prevent="onVirtualKeyDown('left', MRP_KEY.LEFT, $event)"
                      @pointerup.prevent="onVirtualKeyUp('left')"
                      @pointercancel.prevent="onVirtualKeyUp('left')"
                      @lostpointercapture="onVirtualKeyUp('left')"
                    ></button>
                    <button
                      type="button"
                      class="key key--fire"
                      :class="{ 'is-pressed': pressedCodes.has(MRP_KEY.ENTER) }"
                      data-testid="key-enter"
                      aria-label="确认"
                      title="确认"
                      @pointerdown.prevent="onVirtualKeyDown('enter', MRP_KEY.ENTER, $event)"
                      @pointerup.prevent="onVirtualKeyUp('enter')"
                      @pointercancel.prevent="onVirtualKeyUp('enter')"
                      @lostpointercapture="onVirtualKeyUp('enter')"
                    ></button>
                    <button
                      type="button"
                      class="key key--right"
                      :class="{ 'is-pressed': pressedCodes.has(MRP_KEY.RIGHT) }"
                      aria-label="右"
                      title="右"
                      @pointerdown.prevent="onVirtualKeyDown('right', MRP_KEY.RIGHT, $event)"
                      @pointerup.prevent="onVirtualKeyUp('right')"
                      @pointercancel.prevent="onVirtualKeyUp('right')"
                      @lostpointercapture="onVirtualKeyUp('right')"
                    ></button>
                    <button
                      type="button"
                      class="key key--down"
                      :class="{ 'is-pressed': pressedCodes.has(MRP_KEY.DOWN) }"
                      aria-label="下"
                      title="下"
                      @pointerdown.prevent="onVirtualKeyDown('down', MRP_KEY.DOWN, $event)"
                      @pointerup.prevent="onVirtualKeyUp('down')"
                      @pointercancel.prevent="onVirtualKeyUp('down')"
                      @lostpointercapture="onVirtualKeyUp('down')"
                    ></button>
                  </div>

                  <button
                    type="button"
                    class="key key--soft key--soft-right"
                    :class="{ 'is-pressed': pressedCodes.has(MRP_KEY.SOFT_RIGHT) }"
                    data-testid="key-soft-right"
                    aria-label="右软键"
                    title="右软键"
                    @pointerdown.prevent="onVirtualKeyDown('soft-right', MRP_KEY.SOFT_RIGHT, $event, false)"
                    @pointerup.prevent="onVirtualKeyUp('soft-right')"
                    @pointercancel.prevent="onVirtualKeyUp('soft-right')"
                    @lostpointercapture="onVirtualKeyUp('soft-right')"
                  >
                    <svg class="key__icon key__icon--dash" viewBox="0 0 40 10" aria-hidden="true">
                      <path d="M4 5h32" />
                    </svg>
                  </button>

                  <button
                    type="button"
                    class="key key--call"
                    :class="{ 'is-pressed': pressedCodes.has(MRP_KEY.SOFT_LEFT) }"
                    data-testid="key-call"
                    aria-label="左软键（呼叫键）"
                    title="左软键（呼叫键）"
                    @pointerdown.prevent="onVirtualKeyDown('call', MRP_KEY.SOFT_LEFT, $event, false)"
                    @pointerup.prevent="onVirtualKeyUp('call')"
                    @pointercancel.prevent="onVirtualKeyUp('call')"
                    @lostpointercapture="onVirtualKeyUp('call')"
                  >
                    <svg class="key__icon" viewBox="0 0 40 20" aria-hidden="true">
                      <path d="M5 17.5v-4C5 9 10 6.3 20 6.3s15 2.7 15 7.2v4" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    class="key key--end"
                    :class="{ 'is-pressed': pressedCodes.has(MRP_KEY.ESCAPE) }"
                    data-testid="key-back"
                    aria-label="返回 / 挂断"
                    title="返回 / 挂断"
                    @pointerdown.prevent="onVirtualKeyDown('back', MRP_KEY.ESCAPE, $event, false)"
                    @pointerup.prevent="onVirtualKeyUp('back')"
                    @pointercancel.prevent="onVirtualKeyUp('back')"
                    @lostpointercapture="onVirtualKeyUp('back')"
                  >
                    <svg class="key__icon" viewBox="0 0 40 20" aria-hidden="true">
                      <path d="M6 11.5v-1.2c0-2.7 4.2-4.8 14-4.8s14 2.1 14 4.8v1.2" />
                      <circle cx="20" cy="14.2" r="3.4" />
                      <circle cx="20" cy="14.2" r="0.9" class="key__icon-dot" />
                    </svg>
                  </button>
                </div>

                <div class="device__numpad" role="group" aria-label="数字键">
                  <button
                    v-for="item in phoneNumericKeys"
                    :key="item.id"
                    type="button"
                    class="key key--num"
                    :class="{ 'is-pressed': pressedCodes.has(item.keyCode) }"
                    :data-testid="`key-${item.id}`"
                    :aria-label="`数字键 ${item.label}${item.legend ? ` ${item.legend}` : ''}`"
                    :title="`数字键 ${item.label}`"
                    @pointerdown.prevent="onVirtualKeyDown(item.id, item.keyCode, $event)"
                    @pointerup.prevent="onVirtualKeyUp(item.id)"
                    @pointercancel.prevent="onVirtualKeyUp(item.id)"
                    @lostpointercapture="onVirtualKeyUp(item.id)"
                  >
                    <span class="key__cap">
                      <span class="key__num">{{ item.label }}</span>
                      <span v-if="item.legend" class="key__legend">{{ item.legend }}</span>
                    </span>
                  </button>
                </div>
              </div>

              <div class="device__chin">
                <span class="device__mic" aria-hidden="true"></span>
              </div>

              <div class="device__side" role="group" aria-label="机身侧键">
                <button
                  type="button"
                  class="device__side-key device__side-key--power"
                  data-testid="power"
                  :aria-label="screenOn ? '熄灭屏幕' : '点亮屏幕'"
                  :title="screenOn ? '电源：熄灭屏幕' : '电源：点亮屏幕'"
                  @click="toggleScreen"
                ></button>
                <span class="device__rocker" role="group" aria-label="音量键">
                  <button
                    type="button"
                    class="device__side-key"
                    data-testid="volume-up"
                    aria-label="增大宿主音量"
                    title="增大宿主音量"
                    @click="adjustHostVolume(1)"
                  >+</button>
                  <button
                    type="button"
                    class="device__side-key"
                    data-testid="volume-down"
                    aria-label="减小宿主音量"
                    title="减小宿主音量"
                    @click="adjustHostVolume(-1)"
                  >−</button>
                </span>
              </div>
            </section>
          </div>

        </div>

        <section
          v-if="fault || errorMessage"
          class="alert"
          data-testid="fault"
          role="alert"
        >
          <template v-if="fault">
            <strong>模拟器故障（{{ fault.kind }} / {{ fault.codeName }}）</strong>
            <span>{{ fault.message }}</span>
            <code>
              pc=0x{{ fault.pc.toString(16).padStart(8, "0") }}
              {{ fault.mode ? ` · ${fault.mode}` : "" }}
            </code>
          </template>
          <template v-else-if="errorMessage">
            <strong>错误</strong><span>{{ errorMessage }}</span>
          </template>
        </section>
      </section>
    </main>

    <div
      v-if="showSettings"
      class="settings-backdrop"
      aria-hidden="true"
      @click="showSettings = false"
    ></div>
    <section
      v-if="showSettings"
      class="settings-dialog"
      data-testid="settings"
      role="dialog"
      aria-modal="true"
      aria-label="设置"
    >
      <header class="settings-dialog__head">
        <div>
          <h2>设置</h2>
          <p>运行模式、画面、按键与调试。</p>
        </div>
        <button
          type="button"
          class="icon-button"
          data-testid="close-settings"
          aria-label="关闭设置"
          title="关闭设置"
          @click="showSettings = false"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
          </svg>
        </button>
      </header>
      <div class="settings-dialog__body">
        <section class="settings-section">
          <h3>运行模式</h3>
          <div class="settings-row">
            <span>模拟器模式</span>
            <div class="settings-group" role="group" aria-label="运行模式" data-testid="os-mode">
              <button
                type="button"
                class="settings-group-button"
                :class="{ 'settings-group-button--active': osEnabled }"
                :aria-pressed="osEnabled"
                data-testid="mode-os"
                @click="setOsMode(true)"
              >
                功能机系统模式
              </button>
              <button
                type="button"
                class="settings-group-button"
                :class="{ 'settings-group-button--active': !osEnabled }"
                :aria-pressed="!osEnabled"
                data-testid="mode-direct"
                @click="setOsMode(false)"
              >
                直接模式
              </button>
            </div>
          </div>
          <p class="hint">
            功能机系统模式进入手机主页与应用列表；直接模式运行单个 .mrp，可拖入文件或从工具栏选择文件。
          </p>
        </section>

        <section class="settings-section">
          <h3>游戏设置</h3>
          <div class="settings-row">
            <span>帧率上限</span>
            <div class="settings-group" role="group" aria-label="帧率上限" data-testid="frame-cap">
              <button
                v-for="option in FRAME_CAP_OPTIONS"
                :key="option.id"
                type="button"
                class="settings-group-button"
                :class="{ 'settings-group-button--active': frameCap === option.id }"
                :aria-pressed="frameCap === option.id"
                :data-testid="`frame-cap-${option.id}`"
                @click="frameCap = option.id"
              >
                {{ option.label }}
              </button>
            </div>
          </div>
          <p class="hint">限制宿主每秒步进的帧数；选择“不限”跟随浏览器刷新率。</p>
        </section>

        <section class="settings-section">
          <h3>音效设置</h3>
          <div class="settings-switch-row">
            <div>
              <strong>启用宿主音频输出</strong>
              <p>关闭后不再播放 Guest 音频，并清空当前播放队列。</p>
            </div>
            <button
              type="button"
              class="switch"
              :class="{ 'switch--on': audioEnabled }"
              role="switch"
              :aria-checked="audioEnabled"
              aria-label="启用宿主音频输出"
              data-testid="audio-enabled"
              @click="audioEnabled = !audioEnabled; onAudioEnabledChange()"
            >
              <span class="switch__thumb" aria-hidden="true"></span>
            </button>
          </div>
        </section>

        <section class="settings-section">
          <h3>画面设置</h3>
          <div class="settings-row">
            <span>缩放</span>
            <div class="settings-group" role="group" aria-label="缩放" data-testid="zoom">
              <button
                v-for="level in ZOOM_LEVELS"
                :key="level"
                type="button"
                class="settings-group-button"
                :class="{ 'settings-group-button--active': zoom === level }"
                :aria-pressed="zoom === level"
                :data-testid="`zoom-${level}`"
                @click="zoom = level"
              >
                {{ level }}×
              </button>
            </div>
          </div>
          <div class="settings-row">
            <span>画面平滑</span>
            <div class="settings-group" role="group" aria-label="画面平滑" data-testid="smoothing">
              <button
                type="button"
                class="settings-group-button"
                :class="{ 'settings-group-button--active': !smoothing }"
                :aria-pressed="!smoothing"
                data-testid="smoothing-off"
                @click="smoothing = false; updateLayoutAndRedraw()"
              >
                锐利
              </button>
              <button
                type="button"
                class="settings-group-button"
                :class="{ 'settings-group-button--active': smoothing }"
                :aria-pressed="smoothing"
                data-testid="smoothing-on"
                @click="smoothing = true; updateLayoutAndRedraw()"
              >
                平滑
              </button>
            </div>
          </div>
          <div class="settings-row">
            <span>机身位置</span>
            <div class="settings-group" role="group" aria-label="机身位置">
              <button
                v-for="position in DEVICE_POSITIONS"
                :key="position.id"
                type="button"
                class="settings-group-button"
                :class="{ 'settings-group-button--active': devicePosition === position.id }"
                :aria-pressed="devicePosition === position.id"
                :data-testid="`device-position-${position.id}`"
                @click="devicePosition = position.id"
              >
                {{ position.label }}
              </button>
            </div>
          </div>
          <p class="hint">控制手机模型在页面中的垂直位置，工具栏始终留在顶部。</p>
        </section>

        <section class="settings-section">
          <h3>按键设置</h3>
          <div class="settings-row">
            <span>键盘映射</span>
            <div class="settings-group" role="group" aria-label="键盘映射" data-testid="keymap">
              <button
                v-for="profile in keymapOptions"
                :key="profile.id"
                type="button"
                class="settings-group-button"
                :class="{ 'settings-group-button--active': keymap === profile.id }"
                :aria-pressed="keymap === profile.id"
                :data-testid="`keymap-${profile.id}`"
                @click="keymap = profile.id; onKeymapChange()"
              >
                {{ profile.label }}
              </button>
            </div>
          </div>
          <div class="settings-switch-row">
            <div>
              <strong>显示实体按键</strong>
              <p>关闭后隐藏机身数字键盘与导航键，仅保留屏幕。</p>
            </div>
            <button
              type="button"
              class="switch"
              :class="{ 'switch--on': showKeypad }"
              role="switch"
              :aria-checked="showKeypad"
              aria-label="显示实体按键"
              data-testid="show-keypad"
              @click="showKeypad = !showKeypad"
            >
              <span class="switch__thumb" aria-hidden="true"></span>
            </button>
          </div>
          <div class="settings-switch-row">
            <div>
              <strong>显示按键响应区域</strong>
              <p>用虚线高亮核对机身按键的响应范围。</p>
            </div>
            <button
              type="button"
              class="switch"
              :class="{ 'switch--on': showHits }"
              role="switch"
              :aria-checked="showHits"
              aria-label="显示按键响应区域"
              data-testid="show-hits"
              @click="showHits = !showHits"
            >
              <span class="switch__thumb" aria-hidden="true"></span>
            </button>
          </div>
        </section>

        <section class="settings-section">
          <h3>调试设置</h3>
          <div class="settings-switch-row">
            <div>
              <strong>显示 FPS</strong>
              <p>在页面左上角显示宿主绘制帧率。</p>
            </div>
            <button
              type="button"
              class="switch"
              :class="{ 'switch--on': showFps }"
              role="switch"
              :aria-checked="showFps"
              aria-label="显示 FPS"
              data-testid="show-fps"
              @click="showFps = !showFps"
            >
              <span class="switch__thumb" aria-hidden="true"></span>
            </button>
          </div>
          <div class="settings-switch-row">
            <div>
              <strong>vConsole 调试面板</strong>
              <p>默认不展示；开启后加载 vConsole，查看控制台、网络请求与页面元素。刷新后保持开关状态。</p>
            </div>
            <button
              type="button"
              class="switch"
              :class="{ 'switch--on': showVConsole }"
              role="switch"
              :aria-checked="showVConsole"
              aria-label="vConsole 调试面板"
              data-testid="vconsole"
              @click="showVConsole = !showVConsole"
            >
              <span class="switch__thumb" aria-hidden="true"></span>
            </button>
          </div>
        </section>
      </div>
    </section>

    <div v-if="notice" class="notice" data-testid="notice" role="status" aria-live="polite">{{ notice }}</div>

    <div v-if="dragActive" class="drop-overlay">松开鼠标以导入 .mrp 样本</div>
  </div>
</template>
