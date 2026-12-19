# @gausszhou/mrp-web

MRP 模拟器的 **浏览器宿主**（Vue 3 + Vite + TypeScript）：唯一允许使用浏览器 API
（DOM、Canvas、Web Worker、Input、Web Audio、OPFS / IndexedDB）的包。模拟器核心
通过 `@gausszhou/mrp` 在 Web Worker 中运行。

## 功能

- **Canvas 上屏**：`display.ts` 将 RGB565 帧转 RGBA 并按「适应视口 × zoom ×
  devicePixelRatio」缩放呈现；`CanvasPresenter` 复用离屏画布，支持像素化 / 平滑滤镜、
  窗口缩放重算与 PNG 截图。
- **输入**：`input.ts` 键盘映射（默认方向键 / WASD 两套）、Pointer Events 坐标换算、
  `InputQueue`、虚拟按键（软键 / 方向 / OK / 返回 / `*`）；`shortcuts.ts` 宿主控制
  快捷键（Ctrl/Meta+Enter 启动或暂停、Ctrl+Backspace 重置、Ctrl+Shift+S 截图、
  Ctrl+= / Ctrl+- 缩放）。
- **样本库**：`storage.ts` 按 OPFS → IndexedDB → 内存自动降级；支持文件选择与拖放
  导入 `.mrp`、保存 / 加载 / 删除。
- **Lua / 真实 `.ext` ABI 会话**：`MrpSession` 对真实 `start.mr` 选择 Lua 路径并创建
  真实 `.ext` 后端（ADR-0013）；真实图形 / 输入槽与真实显存到会话帧缓冲的桥接已接入
  （ADR-0014），Web 画布会呈现真实扩展绘制的画面，软键 / 方向 / OK / 指针事件会派发
  到真实扩展；Worker 通过 `glyphProvider` 用 `OffscreenCanvas` 生成 8x16 / 16x16 点阵
  字形，使没有包内 `system/gb16.uc2` 时也能显示中文文字（取决于宿主 CJK 字体）。
  音频 / 网络槽、存档与内部表 Lua C API 仍未完善；真实 ABI 的加载 / 调用 / 定时器计数
  可在 `diagnostics().lua` 中查看。
- **模拟器 Worker**：`emulator/protocol.ts` 消息协议、`sessionHost.ts` 纯逻辑
  Worker 协议处理、`session.worker.ts` Worker 入口、`emulator/client.ts` 的
  `WorkerEmulatorClient` / `LocalEmulatorClient`；帧像素以 RGBA `ArrayBuffer` 转移，
  rAF tick 带背压。
- **异步网络**：`emulator/networkDriver.ts` 在 Worker 内用 `WebSocket` 实现
  `NetworkDriver`（`ws://` / `wss://`、超时、离线 `HOST_UNAVAILABLE`、错误码映射）；
  Guest 事件回调收到 `MRP_NETWORK_EVENT` 后可用 `mr_recv` / `mr_getSocketState` /
  `mr_getSocketError` 查询（协议、限制见 [ADR-0008](../../docs/adr/0008-async-network-and-web-audio.md)）。
- **Web Audio 输出**：`audioOutput.ts` 的 `WebAudioSink` 懒创建 `AudioContext`、
  `GainNode` 与 `AudioWorkletNode("mrp-audio")`，PCM 转 Float32 并线性重采样；
  `audio/mrp-audio-processor.js` 的 `MrpAudioQueue` 处理欠载 / 上溢并定期回报统计；
  Worker 协议通过 `audio`（`ArrayBuffer` transfer）/ `audio-stop` /
  `audio-volume` / `audio-enabled` 传递音频与宿主开关。
- **界面**：运行控制（加载示例、选择文件、启动、暂停、继续、停止、重置、截图、设置）、
  状态与故障横幅、可复制的诊断报告（寄存器 / 疑似调用栈 / 最近 API 调用 / 堆泄漏 /
  Socket / API 黑盒追踪）、音频开关与统计（播放帧 / 欠载帧 / 上溢块）、离线徽标与提示、
  顶栏 FPS 显示（`data-testid="fps"`，500ms 窗口）、响应式布局与安全区适配。
- **内置演示**：`public/samples/hello.mrp`（由 `pnpm demo:mrp` 生成）绘制蓝底、
  红 / 绿块与白框；按任意键（`KEY_DOWN`）绘制黄色块，Esc / 虚拟「返回」退出。

## 开发与构建

```bash
pnpm dev                 # Vite 开发服务器，端口 7859
pnpm build               # 构建到 apps/web/dist
pnpm preview             # 预览构建产物（7859）
pnpm build:pages         # GitHub Pages 模式（base=/game-emulator-mrp-js/）
pnpm demo:mrp            # 重新生成 public/samples/hello.mrp
```

## 浏览器验收（Chrome DevTools Protocol 手动脚本）

构建后用静态服务器托管 `apps/web/dist`，无头 Chrome 打开页面应自动加载
`hello.mrp` 并运行：

1. 状态显示「运行中」，`canvas` 抽样像素 `(25,25)` 为红色、`(135,25)` 为绿色、
   `(50,150)` 为蓝色；
2. 发送 Enter `keydown` 后 `(25,145)` 变为黄色（`KEY_DOWN` 事件回调绘制）；
3. 点击虚拟「返回」键后状态变为「已停止」，提示「应用已退出（退出码 0）」；
4. 点击「复制报告」生成并可复制诊断文本；通过文件选择导入 `test/fixtures/synthetic.mrp`
   后样本库列表新增该样本并变为「已就绪」；
5. Pages 模式下通过 `/game-emulator-mrp-js/` 子路径访问同样可加载 Worker 与样本。
6. 设置面板切换「启用宿主音频输出」会清空播放队列并停止后续音频；离线事件触发顶栏
   「离线」徽标与提示；
7. AudioWorklet 冒烟（可用 CDP 在页面内直接创建 `AudioContext` 并
   `audioWorklet.addModule('/assets/mrp-audio-processor-*.js')`）：推送 480 帧后统计
   `playedFrames=480`，超过 `maxQueuedFrames` 的块触发 `overrunChunks=1`。

Node 端对应测试：`apps/web/test/display.test.ts`、`input.test.ts`、`storage.test.ts`、
`emulator.test.ts`、`networkDriver.test.ts`、`audioOutput.test.ts`、
`audioPipeline.test.ts`、`diagnosticsReport.test.ts`、`loop.test.ts`、
`shortcuts.test.ts`，以及根目录 `test/demoSample.test.ts`。

## 许可证

GPLv2。
