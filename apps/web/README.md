# @gausszhou/mrp-web

MRP 模拟器的 **浏览器宿主**（Vue 3 + Vite + TypeScript）：唯一允许使用浏览器 API
（DOM、Canvas、Web Worker、Input、Web Audio、OPFS / IndexedDB）的包。模拟器核心
通过 `@gausszhou/mrp` 在 Web Worker 中运行。

## 功能

- **Canvas 上屏**：`display.ts` 将 RGB565 帧转 RGBA 并按设备像素比缩放呈现；
  `CanvasPresenter` 复用离屏画布，支持像素化 / 平滑滤镜、窗口缩放重算与 PNG 截图；
  机身缩放由手机外壳的 CSS zoom 完成，Canvas 始终以 240px 设计宽度贴合屏幕。
- **输入**：`input.ts` 键盘映射（默认方向键 / WASD 两套）、Pointer Events 坐标换算、
  `InputQueue`；界面提供仿功能机的实体键盘（左右软键、方向键 / OK、返回 / 挂断、
  数字 `0–9`、`*`、`#`），支持指针捕获与长按连发；侧边电源键熄灭 / 点亮屏幕，
  音量键调节宿主音量；`shortcuts.ts` 宿主控制快捷键（Ctrl/Meta+Enter 启动或暂停、
  Ctrl+Backspace 重置、Ctrl+Shift+S 截图、Ctrl+= / Ctrl+- 缩放）。焦点在输入框、
  contenteditable 或 vConsole 面板内部时，键盘采集与宿主快捷键都会让位给控件本身。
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
- **界面**：默认只显示居中仿功能机手机外壳（CSS 绘制的屏幕、导航键、数字键盘与侧键）
  和顶部图标工具栏（OS 模式、加载示例、选择文件、截图、熄屏、设置）。
  启动 / 暂停 / 继续 / 停止 / 重置按钮因工具栏按钮过多暂时隐藏
  （`SHOW_RUN_CONTROLS = false`，宿主快捷键仍可用）。不提供侧边栏与抽屉，样本库
  通过 OS 模式桌面管理（导入、打开、删除与刷新）；诊断仍可通过会话 API / CLI 获取。
  设置对话框包含音频开关与统计（播放帧 / 欠载帧 /
  上溢块）、键盘映射、缩放、vConsole 调试面板等。状态（状态、帧数、FPS、后端、音频、
  离线，500ms FPS 窗口）保留在无障碍隐藏区并继续暴露既有 `data-testid`；提示改为页面
  底部居中 toast，故障与错误横幅仅在有内容时显示；响应式布局与安全区适配。vConsole
  默认关闭、动态加载、开关持久化到 `mrp:show-vconsole`；`?vconsole` 可临时开启。
- **功能机系统模式（默认）与直接模式**：默认进入仿功能机桌面；顶部工具栏按钮
  （`data-testid="toggle-os-mode"`）或设置中的「功能机系统模式」开关可切换到直接模式，
  选择持久化到 `mrp:ui-mode`（`os` / `direct`）。桌面显示状态栏（在线信号 / 时钟 /
  电池图标）、九宫格应用列表、空态提示与底部软键栏，把样本库中的 `.mrp` 与内置示例
  作为已安装应用；方向键 / OK / 左右软键 / 数字键（实体按键与键盘均可）可导航，右
  软键打开选项菜单（打开应用、导入 `.mrp`、删除应用、刷新列表、退出功能机系统模式）。
  应用运行时隐藏桌面并照常把按键送入 Guest；工具栏「主页」按钮停止当前会话返回桌面，
  应用退出时自动回桌面。桌面下导入 `.mrp` 只安装到样本库、不自动启动。直接模式下
  自动加载并运行内置示例。纯逻辑位于 `src/os/shell.ts`，决策见
  [ADR-0017](../../docs/adr/0017-feature-phone-os-mode.md) 与
  [ADR-0018](../../docs/adr/0018-feature-phone-mode-default.md)。
- **内置演示**：`public/samples/hello.mrp`（由 `pnpm demo:mrp` 生成）绘制蓝底、
  红 / 绿块与白框；按任意键（`KEY_DOWN`）绘制黄色块，Esc / 手机「返回 / 挂断」键退出。

## 开发与构建

```bash
pnpm dev                 # Vite 开发服务器，端口 7859
pnpm build               # 构建到 apps/web/dist
pnpm preview             # 预览构建产物（7859）
pnpm build:pages         # GitHub Pages 模式（base=/game-emulator-mrp-js/）
pnpm demo:mrp            # 重新生成 public/samples/hello.mrp
```

### 分包策略

- 首屏只加载主入口、样式与 Vue 运行时（`vendor-vue`）；模拟器核心通过独立
  `session.worker` 加载，不进入主线程首包。
- 无 Worker 时的 `LocalEmulatorClient` 回退改为按需 `import()`（`localClient` chunk），
  避免把 `@gausszhou/mrp` 与 vendored Unicorn Wasm 打进首屏主包。
- vConsole 仍在打开设置开关后动态加载；`mrp-audio-processor` 作为 AudioWorklet
  模块按需注册。
- Worker 与本地回退 chunk 各自内嵌 Unicorn Wasm，体积本就超过 500 kB，且不在
  首屏关键路径上，因此将 `chunkSizeWarningLimit` 调整为 1200 kB。

## 浏览器验收（Chrome DevTools Protocol 手动脚本）

构建后用静态服务器托管 `apps/web/dist`，无头 Chrome 打开页面应自动加载
`hello.mrp` 并运行：

1. 状态镜像（`data-testid="state"`）为「运行中」，`canvas` 抽样像素 `(25,25)` 为红色、
   `(135,25)` 为绿色、`(50,150)` 为蓝色；
2. 发送 Enter `keydown` 后 `(25,145)` 变为黄色（`KEY_DOWN` 事件回调绘制）；
3. 点击手机右侧「返回 / 挂断」键后状态镜像变为「已停止」，底部 toast 提示「应用已退出
   （退出码 0）」；
4. 通过文件选择导入 `test/fixtures/synthetic.mrp` 后样本加载为「已就绪」；在 OS 模式
   下导入后桌面应用列表新增该样本且不自动启动；
5. Pages 模式下通过 `/game-emulator-mrp-js/` 子路径访问同样可加载 Worker 与样本。
6. 设置面板切换「启用宿主音频输出」会清空播放队列并停止后续音频；离线事件更新隐藏
   状态镜像中的「离线」标记并显示底部 toast 提示；
7. AudioWorklet 冒烟（可用 CDP 在页面内直接创建 `AudioContext` 并
   `audioWorklet.addModule('/assets/mrp-audio-processor-*.js')`）：推送 480 帧后统计
   `playedFrames=480`，超过 `maxQueuedFrames` 的块触发 `overrunChunks=1`。
8. 默认加载不请求 vConsole；打开设置、切换「vConsole 调试面板」后才加载
   `vconsole.min-*.js` 并出现右下角入口，刷新后开关保持；再次关闭只隐藏面板与入口；
   在 vConsole 命令框输入 `1+1` 可正常得到数字，不会触发 Guest 按键或宿主快捷键。
9. 真实样本加载（本地 `.tmp/roms/`，不提交）：经文件选择依次导入 PvZ、反恐特警2、
   超级魂斗罗、幻想三国后切换为「已就绪」，按 `Ctrl/Meta+Enter` 进入「运行中」并
   约 60 FPS 步进，Canvas 呈现真实像素；启动 / 早期帧使用核心默认预算
   （8,000,000 帧 / 64,000,000 启动，见 ADR-0016）。
10. 默认进入功能机系统模式桌面；导入 `.mrp` 后只出现为桌面应用；方向键 / OK / 左
    软键可启动选中应用，工具栏主页按钮或应用退出回到桌面，右软键菜单可刷新列表或
    删除样本库应用。工具栏按钮或设置开关切到直接模式后会加载并运行内置示例；刷新
    页面后模式选择保持。`.tmp/roms/` 下四个真实样本均可在桌面启动并进入运行中，
    验收截图保存在 `.tmp/verify/os-roms/`（不提交）。

Node 端对应测试：`apps/web/test/display.test.ts`、`input.test.ts`、`storage.test.ts`、
`emulator.test.ts`、`networkDriver.test.ts`、`audioOutput.test.ts`、
`audioPipeline.test.ts`、`diagnosticsReport.test.ts`、`loop.test.ts`、
`shortcuts.test.ts`、`vconsole.test.ts`、`osShell.test.ts`，以及根目录
`test/demoSample.test.ts`。

## 许可证

GPLv2。
