# Web 宿主架构：Worker 会话、Canvas 呈现、输入与样本库

## Status

accepted

## 背景

阶段 6 需要把 `MrpSession` 接到真实浏览器：Vue 3 页面、Canvas 上屏、键盘 / 指针 /
虚拟按键输入、`.mrp` 文件选择与拖放、本地样本库、运行控制、设置面板、错误与可复制
诊断报告、Web Worker 承载模拟器，并可在 GitHub Pages 预览。架构硬边界要求浏览器
API 只出现在 `apps/web`，核心包保持 DOM-free 且可在 Node 测试。

## 决策

### 1. 主线程 / Worker 职责分离与消息协议

- **Web Worker 承载模拟器**：`SessionWorkerHost`（`apps/web/src/emulator/sessionHost.ts`）
  是纯逻辑协议处理器，不直接触碰 `self` / `postMessage`；`session.worker.ts` 仅把它
  接到 Worker 全局。主线程 `WorkerEmulatorClient` 通过
  `new Worker(new URL("./emulator/session.worker.ts", import.meta.url), { type: "module" })`
  启动；
- **统一客户端接口**：`EmulatorClient` 同时由 `WorkerEmulatorClient` 与
  `LocalEmulatorClient` 实现；Worker 不可用或创建失败时回退本地会话（无头测试也直接
  使用本地客户端验证同一行为）；
- **消息**（`protocol.ts`）：
  - 主 → Worker：`load`（含 `ArrayBuffer` 与 `LoadOptions`、`requestId`）、`start`、
    `pause`、`resume`、`stop`、`input`（`InputEvent[]`）、`step`（rAF 时间戳）、
    `diagnostics`（`requestId`）、`dispose`；
  - Worker → 主：`loaded`（尺寸 / 主程序 / 扩展 / 状态）、`frame`、`state`、
    `diagnostics`、`error`；
  - **帧像素传输**：`frame.pixels` 为 RGBA `ArrayBuffer`，只在**初始快照**或本帧有
    绘制提交（`dirtyRegion`）时携带，并通过 postMessage 的 transfer list **转移所有权**
    （`[pixels.rgba]`），避免结构化克隆拷贝；无脏帧只发送统计信息；
  - **背压**：主线程 `tick(timestamp)` 在 `tickInFlight` 或非 `running` 时跳过；
    Worker 的 `frame` / `state` / `error` 回复清除在途标记，避免 rAF 堆积消息。

### 2. 主线程 rAF 帧率上限

- 主机循环（`App.vue`）持有 `requestAnimationFrame`，每帧先排空 `InputQueue` 发送
  `input`，再按 `shouldTickFrame(lastTick, timestamp, frameCap)` 决定是否发送 `step`；
- `frameCap` 可选 15 / 30 / 60 / 0（不限）；`shouldTickFrame` 带 1ms 容差兼容 rAF 抖动；
- 模拟器内部不再自行驱动帧循环（`MrpSession` 提供逐帧 `step` 与可注入 `FrameScheduler`）。

### 3. Canvas 呈现

- `computeCanvasLayout` 以「视口 × 适应倍率 × zoom × devicePixelRatio」计算 CSS 与
  后备像素尺寸（可选整数倍），窗口尺寸变化 / 缩放 / DPR 变化时重算；
- `CanvasPresenter` 维护源尺寸离屏画布：`putImageData` 写入每帧 RGBA，再
  `drawImage` 缩放到可见 Canvas（`imageSmoothingEnabled` 可切换像素化 / 平滑）；
  布局未变时不重置 Canvas 尺寸，避免逐帧清屏闪烁；
- 同时支持 `present(VgaFrameBuffer)`（本地 / 测试）与 `presentRgba`（Worker 像素）；
- 截图通过 `captureDataUrl("image/png")` 导出下载。

### 4. 输入映射、虚拟按键与宿主快捷键

- `InputQueue` 实现 `pal` 的 `InputSource`，校验事件后按 FIFO 提供给主循环；
  `attachKeyboardInput` 绑定键盘（忽略重复与带修饰键事件，可阻止方向键 / 空格默认行为），
  `attachCanvasPointerInput` 把 Pointer Events 通过 Canvas 布局矩形换算为逻辑屏幕坐标；
- `MRP_KEY` 定义合成 v1 按键码（返回 = 27、确认 = 13、方向 37..40、数字 48..57 等）；
  `KEYMAP_PROFILES` 提供「方向键 + Enter/Esc」与「WASD + J/K」两套键盘映射，可实时切换；
- `VIRTUAL_KEYPAD` 提供触屏 / 鼠标虚拟按键（左右软键、方向、OK、返回、*），按下 / 抬起
  分别发送 `keydown` / `keyup`；
- 宿主控制快捷键（`shortcuts.ts`）统一带 Ctrl/Meta：Enter 启动/暂停切换、
  Backspace 重置、Shift+S 截图、`=`/`-` 缩放；与 Guest 输入互不冲突；
- 输入映射仍是 v1 合成约定，真实按键码在阶段 8 按样本追踪调整（见 ADR-0006）。

### 5. 本地样本库

- `SampleStore`（`storage.ts`）三种后端：`OpfsSampleStore`（OPFS 目录
  `mrp-samples`，`_manifest.json` 维护元数据）、`IndexedDbSampleStore`
  （库 `mrp-emulator-samples`）、`MemorySampleStore`（刷新即丢）；
- `openSampleLibrary()` 按 `["opfs", "indexeddb", "memory"]` 探测并自动降级，
  UI 显示当前后端；样本名与内容做长度 / 非空 / 上限校验，ID 使用 `s-` 前缀白名单；
- 文件选择与拖放通过 `file.arrayBuffer()` 读取 `.mrp` 原始字节存入样本库并立即加载；
  样本库不解析 / 不执行内容；
- 内置演示样本 `apps/web/public/samples/hello.mrp` 由
  `scripts/build-demo-mrp.mjs` 生成并提交：主程序绘制蓝底、红 / 绿块与白框并注册事件
  回调；`KEY_DOWN` 绘制黄色块，Escape/返回（27）调用 `mr_exit(0)`。
  Node 侧 `tests/demoSample.test.ts` 与浏览器验收使用同一样本验证初始绘制、按键高亮与退出。

### 6. 部署

- `apps/web` 已有 `vite build --mode pages`（`pnpm build:pages` 根脚本），base 为
  `/game-emulator-mrp-js/`，静态资源与 `samples/hello.mrp` 走该前缀；
- 新增 `.github/workflows/deploy.yml`：push 到 `main` / 手动触发时执行
  install → `vendor:check` → typecheck → test → `build:pages`，上传
  `apps/web/dist` 并由 `actions/deploy-pages` 部署到 GitHub Pages（concurrency 组
  `pages`，不取消排队中的部署）。

## 后果

- 浏览器主线程只做 Canvas / UI / 输入与存储，模拟器执行与 Unicorn Wasm 在 Worker；
  帧像素转移避免每帧 300KB 的结构化克隆；
- 本地直连客户端与 Worker 客户端行为一致，Node 可无浏览器测试协议（假 Worker 桥接
  `SessionWorkerHost`）；
- `session.worker-*.js` 与主包都包含约 1MB 的 Unicorn Wasm 体积（阶段 9 可评估构建
  拆分 / 压缩与按需加载）；当前接受该体积；
- 模拟器帧推进由主线程 rAF 驱动，后台标签页自动暂停 rAF；暂停期间时钟处理由
  `MrpSession` 平移定时器（ADR-0006）；
- 浏览器验收使用真实 Chrome（CDP 驱动）：加载内置 demo、Canvas 像素抽样、Enter 键
  绘制黄色块、虚拟返回键退出、诊断复制与文件导入均通过；`build:pages` 产物在子路径
  下验证可加载 Worker 与样本。

## 被否决的备选方案

- **在主线程直接运行 `MrpSession`**：Unicorn 执行与 HLE 回调会阻塞 UI 与输入；
  保留 `LocalEmulatorClient` 仅作无 Worker 环境和测试回退。
- **Worker 每帧发送完整帧缓冲且不做背压**：会产生大量消息与拷贝；采用脏帧才携带
  像素 + transfer + `tickInFlight` 背压。
- **把 `.mrp` 样本存到 localStorage / 单一 IndexedDB**：容量有限且 `localStorage`
  只支持字符串；OPFS 适合二进制并可按文件管理，IndexedDB 作为兼容后备，内存兜底。
