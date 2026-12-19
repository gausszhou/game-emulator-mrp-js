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
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import type { SessionFault, SessionState } from "@gausszhou/mrp";
import { APP_STAGE_LABEL, APP_TITLE } from "./config.ts";
import { CanvasPresenter, computeCanvasLayout, type CanvasLayout } from "./display.ts";
import {
  attachCanvasPointerInput,
  attachKeyboardInput,
  InputQueue,
  KEYMAP_PROFILES,
  VIRTUAL_KEYPAD,
  type KeyboardInputHandle,
  type KeyboardTargetLike,
  type KeymapProfileId,
  type PointerTargetLike,
} from "./input.ts";
import { shouldTickFrame, type FrameRateCap } from "./loop.ts";
import { formatDiagnosticsReport } from "./diagnosticsReport.ts";
import { resolveHostShortcut } from "./shortcuts.ts";
import { WebAudioSink, type WebAudioSinkStats } from "./audioOutput.ts";
import {
  openSampleLibrary,
  type SampleStore,
  type SampleSummary,
} from "./storage.ts";
import {
  LocalEmulatorClient,
  WorkerEmulatorClient,
  type ClientCallbacks,
  type EmulatorClient,
  type WorkerLike,
} from "./emulator/client.ts";
import type { FrameInfo, LoadOptions, StateInfo } from "./emulator/protocol.ts";

interface StoredPixels {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

const canvasRef = ref<HTMLCanvasElement | null>(null);
const stageRef = ref<HTMLElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);

const status = ref<SessionState | "empty">("empty");
const frameCount = ref(0);
const screenWidth = ref(240);
const screenHeight = ref(320);
const fault = ref<SessionFault | undefined>(undefined);
const errorMessage = ref<string | null>(null);
const diagnosticsText = ref("");
const diagnosticsError = ref<string | null>(null);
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
const showKeypad = ref(true);
const showSettings = ref(false);

const keypadKeys = VIRTUAL_KEYPAD;
const keymapOptions = Object.values(KEYMAP_PROFILES);

let client: EmulatorClient | null = null;
let presenter: CanvasPresenter | null = null;
let inputQueue = new InputQueue();
let keyboardHandle: KeyboardInputHandle | null = null;
let pointerDetach: (() => void) | null = null;
let store: SampleStore | null = null;
let currentBytes: Uint8Array | null = null;
let rafHandle = 0;
let lastTickAt: number | undefined;
let resizeObserver: ResizeObserver | null = null;
let audioSink: WebAudioSink | null = null;
let audioStatsTimer: number | undefined;
let fpsLastAt = 0;
let fpsLastFrameCount = 0;
const ZOOM_LEVELS = [0.5, 1, 2, 3] as const;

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
const keymapSummary = computed(() => {
  const profile = KEYMAP_PROFILES[keymap.value];
  return Object.entries(profile.mapping)
    .map(([code, keyCode]) => `${code}→${keyCode}`)
    .join("  ");
});

const audioStatsText = computed(() => {
  if (!audioEnabled.value) return "音频：已关闭（宿主静音）";
  const stats = audioStats.value;
  if (stats === null) return "音频：等待首段 PCM";
  if (stats.error !== undefined) return `音频：不可用（${stats.error}）`;
  const state = stats.ready ? "运行中" : "待启动";
  return `音频：${state} · 播放 ${stats.playedFrames} 帧 · 欠载 ${stats.underrunFrames} 帧 · 上溢 ${stats.overrunChunks} 块`;
});

function createCallbacks(): ClientCallbacks {
  return {
    onFrame: handleFrame,
    onState: handleState,
    onError: handleClientError,
    onAudio: (samples, format) => audioSink?.play(samples, format),
    onAudioStop: () => audioSink?.stop(),
    onAudioVolume: (volume) => audioSink?.setVolume(volume),
  };
}

function createEmulatorClient(): EmulatorClient {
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
    console.warn("无法创建模拟器 Worker，回退到本地会话：", error);
  }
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
    fault.value = info.fault;
    void refreshDiagnostics();
  } else if (info.state === "running" || info.state === "ready") {
    fault.value = undefined;
  }
}

function handleState(info: StateInfo): void {
  status.value = info.state;
  if (info.fault !== undefined) {
    fault.value = info.fault;
    void refreshDiagnostics();
  } else if (info.state !== "faulted") {
    fault.value = undefined;
  }
  if (info.state === "stopped" && info.exited === true) {
    notice.value =
      info.exitCode === undefined
        ? "应用已退出"
        : `应用已退出（退出码 ${info.exitCode}）`;
  }
}

function handleClientError(message: string): void {
  errorMessage.value = message;
}

function currentLayout(): CanvasLayout {
  const stage = stageRef.value;
  const width = Math.max(1, (stage?.clientWidth ?? 480) - 24);
  const height = Math.max(1, (stage?.clientHeight ?? 640) - 24);
  return computeCanvasLayout(
    screenWidth.value,
    screenHeight.value,
    width,
    height,
    { zoom: zoom.value, dpr: window.devicePixelRatio || 1 },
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

async function loadBytes(
  bytes: Uint8Array,
  name: string,
  options: LoadOptions = {},
): Promise<void> {
  if (client === null) return;
  busy.value = true;
  errorMessage.value = null;
  fault.value = undefined;
  diagnosticsText.value = "";
  diagnosticsError.value = null;
  notice.value = null;
  try {
    const result = await client.load(bytes, {
      frameInstructionBudget: 1_000_000,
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
      fault.value = result.fault;
      void refreshDiagnostics();
    }
    attachPointer(result.width, result.height);
    updateLayoutAndRedraw();
  } catch (error) {
    hasLoaded.value = false;
    status.value = "empty";
    errorMessage.value = `加载失败：${error instanceof Error ? error.message : String(error)}`;
  } finally {
    busy.value = false;
  }
}

async function loadBundledDemo(autoStart = false): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  errorMessage.value = null;
  try {
    const response = await fetch(`${import.meta.env.BASE_URL}samples/hello.mrp`);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    busy.value = false;
    await loadBytes(bytes, "hello.mrp");
    if (autoStart && status.value === "ready") handleStart();
  } catch (error) {
    busy.value = false;
    errorMessage.value = `无法加载内置示例：${error instanceof Error ? error.message : String(error)}`;
  }
}

function handleStart(): void {
  if (client === null || !canStart.value) return;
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
  if (currentBytes === null) return;
  const bytes = currentBytes;
  const name = loadedName.value ?? "sample.mrp";
  detachPointer();
  lastPixels.value = null;
  updateLayoutAndRedraw();
  await loadBytes(bytes, name);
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
    errorMessage.value = `截图失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

async function refreshLibrary(): Promise<void> {
  if (store === null) return;
  try {
    library.value = await store.list();
    libraryBackend.value = store.backend;
  } catch (error) {
    errorMessage.value = `读取样本库失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

async function loadLibrarySample(sample: SampleSummary): Promise<void> {
  if (store === null) return;
  try {
    const bytes = await store.load(sample.id);
    if (bytes === undefined) {
      errorMessage.value = `样本文件不存在：${sample.name}`;
      return;
    }
    await loadBytes(bytes, sample.name);
  } catch (error) {
    errorMessage.value = `加载样本失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

async function deleteLibrarySample(sample: SampleSummary): Promise<void> {
  if (store === null) return;
  try {
    await store.remove(sample.id);
    await refreshLibrary();
    notice.value = `已删除样本：${sample.name}`;
  } catch (error) {
    errorMessage.value = `删除样本失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

async function importFiles(files: readonly File[]): Promise<void> {
  if (store === null || files.length === 0) return;
  let firstImported = false;
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await store.save(file.name, bytes);
      await refreshLibrary();
      if (!firstImported) {
        firstImported = true;
        await loadBytes(bytes, file.name);
      }
    } catch (error) {
      errorMessage.value = `导入 ${file.name} 失败：${error instanceof Error ? error.message : String(error)}`;
    }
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

async function refreshDiagnostics(): Promise<void> {
  if (client === null || !hasLoaded.value) return;
  try {
    const diagnostics = await client.diagnostics();
    diagnosticsText.value = formatDiagnosticsReport(diagnostics);
    diagnosticsError.value = null;
  } catch (error) {
    diagnosticsError.value = `读取诊断失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

async function copyDiagnostics(): Promise<void> {
  if (diagnosticsText.value === "" && hasLoaded.value) {
    await refreshDiagnostics();
  }
  const text = diagnosticsText.value;
  if (text === "") return;
  try {
    if (navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(text);
      notice.value = "诊断报告已复制到剪贴板";
      return;
    }
    throw new Error("clipboard unavailable");
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.focus();
      area.select();
      const copied = document.execCommand("copy");
      area.remove();
      notice.value = copied
        ? "诊断报告已复制到剪贴板"
        : "复制失败，请手动选择诊断文本";
    } catch {
      notice.value = "复制失败，请手动选择诊断文本";
    }
  }
}

function onKeyDown(code: number): void {
  inputQueue.pushKey("keydown", code);
}

function onKeyUp(code: number): void {
  inputQueue.pushKey("keyup", code);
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
  updateLayoutAndRedraw();
}

function onHostShortcut(event: KeyboardEvent): void {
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

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(2)} MB`;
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
  keyboardHandle = attachKeyboardInput(
    window as unknown as KeyboardTargetLike,
    inputQueue,
    { keymap: keymap.value },
  );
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
  audioStatsTimer = window.setInterval(refreshAudioStats, 500);
  client = createEmulatorClient();
  try {
    store = await openSampleLibrary();
    await refreshLibrary();
  } catch (error) {
    errorMessage.value = `初始化样本库失败：${error instanceof Error ? error.message : String(error)}`;
  }
  window.addEventListener("resize", updateLayoutAndRedraw);
  window.addEventListener("keydown", onHostShortcut);
  if (stageRef.value !== null && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => updateLayoutAndRedraw());
    resizeObserver.observe(stageRef.value);
  }
  updateLayoutAndRedraw();
  rafHandle = requestAnimationFrame(loop);
  await loadBundledDemo(true);
});

onBeforeUnmount(() => {
  cancelAnimationFrame(rafHandle);
  window.removeEventListener("resize", updateLayoutAndRedraw);
  window.removeEventListener("keydown", onHostShortcut);
  window.removeEventListener("online", onOnline);
  window.removeEventListener("offline", onOffline);
  if (audioStatsTimer !== undefined) {
    window.clearInterval(audioStatsTimer);
    audioStatsTimer = undefined;
  }
  resizeObserver?.disconnect();
  resizeObserver = null;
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
    :class="{ dragging: dragActive }"
    @dragover.prevent="onDragOver"
    @dragleave.prevent="onDragLeave"
    @drop.prevent="onDrop"
  >
    <header class="topbar">
      <div class="brand">
        <span class="logo" aria-hidden="true">MRP</span>
        <div>
          <h1>{{ APP_TITLE }}</h1>
          <p>{{ APP_STAGE_LABEL }} · 仅 Web 宿主 · GPLv2</p>
        </div>
      </div>
      <div class="status-cluster">
        <span class="badge" :class="`state-${status}`" data-testid="state">
          {{ stateLabel }}
        </span>
        <span class="meta" data-testid="frame-count">帧 {{ frameCount }}</span>
        <span class="meta" data-testid="fps">FPS {{ fps.toFixed(0) }}</span>
        <span class="meta">{{ screenWidth }}×{{ screenHeight }}</span>
        <span class="meta" data-testid="backend">样本库：{{ backendLabel }}</span>
        <span v-if="loadedName" class="meta" data-testid="loaded-name">{{ loadedName }}</span>
        <span class="meta" data-testid="audio-status">{{ audioStatsText }}</span>
        <span v-if="!online" class="badge offline" data-testid="offline">离线</span>
      </div>
    </header>

    <main class="workspace">
      <section class="stage-column">
        <div class="toolbar" role="toolbar" aria-label="运行控制">
          <button data-testid="load-demo" :disabled="busy" @click="loadBundledDemo(true)">
            加载示例并运行
          </button>
          <button data-testid="choose-file" :disabled="busy" @click="openFilePicker">
            选择 .mrp 文件
          </button>
          <input
            ref="fileInput"
            class="visually-hidden"
            type="file"
            accept=".mrp,application/octet-stream"
            multiple
            @change="onFileChange"
          />
          <span class="divider" aria-hidden="true"></span>
          <button data-testid="start" :disabled="!canStart" @click="handleStart">启动</button>
          <button data-testid="pause" :disabled="status !== 'running'" @click="handlePause">
            暂停
          </button>
          <button data-testid="resume" :disabled="status !== 'paused'" @click="handleResume">
            继续
          </button>
          <button data-testid="stop" :disabled="!canStop" @click="handleStop">停止</button>
          <button data-testid="reset" :disabled="!canReset" @click="handleReset">重置</button>
          <span class="divider" aria-hidden="true"></span>
          <button data-testid="screenshot" :disabled="lastPixels === null" @click="handleScreenshot">
            截图
          </button>
          <button data-testid="toggle-settings" @click="showSettings = !showSettings">
            {{ showSettings ? "收起设置" : "设置" }}
          </button>
          <span v-if="notice" class="notice" data-testid="notice">{{ notice }}</span>
        </div>

        <div ref="stageRef" class="stage" data-testid="stage">
          <canvas ref="canvasRef" class="screen" data-testid="screen" aria-label="MRP 屏幕"></canvas>
          <div v-if="busy" class="stage-overlay">正在加载…</div>
          <div v-if="!hasLoaded && !busy" class="stage-hint">
            选择或拖入一个 .mrp 样本，或点击「加载示例并运行」
          </div>
        </div>

        <section
          v-if="fault || errorMessage || diagnosticsError"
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
          <template v-else>
            <strong>诊断错误</strong><span>{{ diagnosticsError }}</span>
          </template>
        </section>

        <section v-if="showKeypad" class="keypad" aria-label="虚拟按键">
          <button
            v-for="key in keypadKeys"
            :key="key.id"
            class="key"
            :class="`key-${key.id}`"
            :data-testid="`key-${key.id}`"
            @pointerdown.prevent="onKeyDown(key.keyCode)"
            @pointerup.prevent="onKeyUp(key.keyCode)"
            @pointerleave="onKeyUp(key.keyCode)"
            @pointercancel="onKeyUp(key.keyCode)"
          >
            {{ key.label }}
          </button>
        </section>

        <section v-if="showSettings" class="panel settings" data-testid="settings">
          <h2>设置</h2>
          <div class="settings-grid">
            <label>
              缩放倍率（相对适应窗口）
              <select v-model.number="zoom" data-testid="zoom" @change="updateLayoutAndRedraw">
                <option :value="0.5">0.5×</option>
                <option :value="1">1×（适应窗口）</option>
                <option :value="2">2×</option>
                <option :value="3">3×</option>
              </select>
            </label>
            <label>
              帧率上限
              <select v-model.number="frameCap" data-testid="frame-cap">
                <option :value="15">15 FPS</option>
                <option :value="30">30 FPS</option>
                <option :value="60">60 FPS</option>
                <option :value="0">不限（跟随 rAF）</option>
              </select>
            </label>
            <label>
              键盘映射
              <select v-model="keymap" data-testid="keymap" @change="onKeymapChange">
                <option v-for="profile in keymapOptions" :key="profile.id" :value="profile.id">
                  {{ profile.label }}
                </option>
              </select>
            </label>
            <label class="check">
              <input
                v-model="smoothing"
                type="checkbox"
                data-testid="smoothing"
                @change="updateLayoutAndRedraw"
              />
              平滑缩放（关闭则像素锐利）
            </label>
            <label class="check">
              <input v-model="showKeypad" type="checkbox" data-testid="show-keypad" />
              显示虚拟按键
            </label>
            <label class="check">
              <input
                v-model="audioEnabled"
                type="checkbox"
                data-testid="audio-enabled"
                @change="onAudioEnabledChange"
              />
              启用宿主音频输出
            </label>
          </div>
          <p class="hint" data-testid="audio-stats">{{ audioStatsText }}</p>
          <p v-if="!online" class="hint" data-testid="offline-hint">
            当前浏览器处于离线状态：网络连接会失败并报告 HOST_UNAVAILABLE，模拟器与本地样本仍可正常运行。
          </p>
          <p class="hint">当前键盘映射：{{ keymapSummary }}</p>
          <p class="hint">
            Guest 按键：方向键移动，Enter / 空格确认，Esc / 返回退出示例。
            宿主快捷键：Ctrl/Meta+Enter 启动/暂停切换，Ctrl+Backspace 重置，
            Ctrl+Shift+S 截图，Ctrl+= / Ctrl+- 缩放。拖放 .mrp 可导入样本库。
          </p>
        </section>
      </section>

      <aside class="sidebar">
        <section class="panel">
          <div class="panel-head">
            <h2>样本库</h2>
            <span class="tag" data-testid="library-backend">{{ backendLabel }}</span>
          </div>
          <button
            class="block"
            data-testid="library-load-demo"
            :disabled="busy"
            @click="loadBundledDemo(true)"
          >
            加载内置示例 hello.mrp
          </button>
          <ul class="sample-list" data-testid="sample-list">
            <li v-for="sample in library" :key="sample.id">
              <div class="sample-info">
                <strong>{{ sample.name }}</strong>
                <span>{{ formatBytes(sample.size) }}</span>
              </div>
              <div class="sample-actions">
                <button :disabled="busy" data-testid="load-sample" @click="loadLibrarySample(sample)">
                  加载
                </button>
                <button class="danger" data-testid="delete-sample" @click="deleteLibrarySample(sample)">
                  删除
                </button>
              </div>
            </li>
            <li v-if="library.length === 0" class="empty">
              暂无已保存样本；拖入 .mrp 文件或点击「选择 .mrp 文件」。
            </li>
          </ul>
        </section>

        <section class="panel diagnostics">
          <div class="panel-head">
            <h2>运行诊断</h2>
            <div class="inline-actions">
              <button :disabled="!hasLoaded" @click="refreshDiagnostics">刷新</button>
              <button data-testid="copy-diagnostics" :disabled="!hasLoaded" @click="copyDiagnostics">
                复制报告
              </button>
            </div>
          </div>
          <pre v-if="diagnosticsText" class="diagnostics-text" data-testid="diagnostics">{{ diagnosticsText }}</pre>
          <p v-else class="hint">
            加载样本后点击「刷新」查看寄存器快照、最近 API 调用与堆信息。
          </p>
        </section>

        <section class="panel about">
          <h2>说明</h2>
          <p>仅 Web 宿主 · GPLv2 · 合成样本由仓库脚本生成，不含任何商业内容。</p>
          <p>
            模拟器在 Web Worker 中运行，不阻塞页面主线程；帧像素通过
            <code>ArrayBuffer</code> 转移回主线程上屏。
          </p>
        </section>
      </aside>
    </main>

    <div v-if="dragActive" class="drop-overlay">松开鼠标以导入 .mrp 样本</div>
  </div>
</template>
