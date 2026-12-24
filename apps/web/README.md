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
  真实音频 / 震动槽 55–58 已接通（见下「整段音频与震动」条）；真实网络槽与内部表
  Lua C API 仍未完善；真实 ABI 的加载 / 调用 / 定时器计数
  可在 `diagnostics().lua` 中查看。存档持久化已接入（见下「存档持久化」条）。
- **存档持久化**：`sandboxStorage.ts` 的 `CachedSandboxStorage`（同步接口、异步落盘）
  按包内容 SHA-256 命名空间，经 OPFS → IndexedDB → 内存探测打开；Local 与 Worker
  两条宿主路径在 `load` 时预加载并注入会话 VFS，`dispose` / 切样本前 `flush`。
  落盘失败经适配器 `onError` 与宿主回调 / 错误协议上报，不静默假装已保存；
  无可用后端时退回内存并保留 `backend` 诊断字段。刷新页面后同一 `.mrp` 的存档
  可恢复（决策见 [ADR-0025](../../docs/adr/0025-web-host-sandbox-storage-persistence.md)）。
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
- **整段音频与震动**（[ADR-0026](../../docs/adr/0026-real-ext-audio-shake-port.md)）：
  真实 `.ext` 的 `mr_playSound` / `mr_startShake` 等槽经 `RealExtAudioPort`
  （`MrpSessionOptions.extAudio`）转发到宿主，`WebAudioSink` 的
  `playSound` / `stopSound` / `startShake` / `stopShake` 用独立的
  `AudioBufferSourceNode` 通道播放整段声音，不占用流式 PCM 队列：PCM(4) 按 8 kHz
  16 位小端单声道同步建缓冲，WAV(1) / MP3(2) 经 `decodeAudioData` 异步解码，
  MIDI(0) 由宿主侧 SMF 合成器渲染成缓冲后播放（见下条），AMR(3) 与未知类型在同步阶段
  即返回 `-1` 并计入 `clipFailed`；同类型重播先停旧声，
  `loop` 透传；整段统计为 `clipStarted` / `clipFailed`，震动接受次数为
  `shakeAccepted`（只统计 `ms>0` 且宿主返回 true 的启动，停震不计入）。两条宿主路径的
  返回值语义不同：Local 与宿主同线程，`createLocalExtAudioPort` 把回调返回值
  （含 `WebAudioSink` 的 `-1`）原样同步回给 Guest；Worker 跨线程拿不到解码结果，端口用
  `isExtSoundPlayable`（`src/extSound.ts`）按类型同步拒绝 AMR。协议新增
  `ext-sound` / `ext-shake` 响应消息（播放数据经 transfer 回传）；宿主关闭音频时
  播放 / 震动返回 `-1` 并补发停震，停声 / 停震仍幂等转发。
  `mr_playSound` 的 `dataLen` 上限为 `maxInputBytes`（默认 256 KiB，8 kHz 16 位单声道
  约 16 秒），超长会静默截断。
- **宿主侧 MIDI 合成**（[ADR-0027](../../docs/adr/0027-host-side-smf-midi-synthesis.md)）：
  实测真实样本的 `mr_playSound` 全部是 `type=0` 且载荷为 `MThd` 开头的标准 SMF，
  浏览器又没有通用 MIDI 合成器，因此 `src/midi/smf.ts` 做有界解析（chunk 长度先校验、
  VLQ ≤ 4 字节、轨道 / 事件 / 时长上限、running status 只在已读状态字节时生效），
  `src/midi/synth.ts` 以确定性波表加法合成渲染两条 Float32 声道（GM 16 音色族 → 8 组
  谐波、固定 ADSR、等功率声像、复音上限 32、默认最长 60 秒、峰值保护整体缩放）。
  两者都是纯函数、不接触 DOM / Web Audio，可在 Node 中精确断言；`WebAudioSink`
  同步渲染成 `AudioBuffer` 后走既有整段通道，`loop` 照常透传，MIDI 因此从「同步 `-1`」
  改为「成功 0 / 失败 `-1`」。实测渲染成本：545 B / 61 音符 / 7.3 秒曲目约 36 ms，
  10873 B / 1319 音符 / 41.3 秒曲目约 205 ms（44.1 kHz）。
- **界面**：默认只显示居中仿功能机手机外壳（CSS 绘制的屏幕、导航键、数字键盘与侧键）
  和顶部图标工具栏，顺序参考 `game-emulator-j2me-js`：选择文件 → 设置 → 功能机系统
  模式切换 → 主页（应用运行时）→ 截图 → 熄屏 → 全屏（浏览器支持时）。
  启动 / 暂停 / 继续 / 停止 / 重置按钮因工具栏按钮过多暂时隐藏
  （`SHOW_RUN_CONTROLS = false`，宿主快捷键仍可用）。不提供侧边栏与抽屉，样本库
  通过应用列表管理（导入、打开、删除与刷新）；诊断仍可通过会话 API / CLI 获取。
  设置对话框分为运行模式、游戏设置、音效设置、画面设置、按键设置与调试设置，包含
  模式切换、帧率上限、音频开关、缩放、画面平滑、机身位置、键盘映射、显示实体按键 /
  按键响应区域、显示 FPS 与 vConsole；原「音频与提示」模块已删除。状态（状态、帧数、
  FPS、后端、音频、
  离线，500ms FPS 窗口）保留在无障碍隐藏区并继续暴露既有 `data-testid`；提示改为页面
  底部居中 toast，故障与错误横幅仅在有内容时显示；响应式布局与安全区适配。vConsole
  默认关闭、动态加载、开关持久化到 `mrp:show-vconsole`；`?vconsole` 可临时开启。
- **功能机系统模式（默认）与直接模式**：默认进入带时钟与日期的手机主页；左软键 / OK
  或点击主页进入九宫格应用列表，右软键进入应用商店。顶部工具栏按钮
  （`data-testid="toggle-os-mode"`）或设置中的模式按钮组可切换到直接模式，选择持久化
  到 `mrp:ui-mode`（`os` / `direct`）。应用列表显示应用商店与样本库中的 `.mrp`；
  方向键 / OK / 左右软键 / 数字键（实体按键与键盘均可）可导航，右软键打开选项菜单
  （打开应用、导入 `.mrp`、删除应用、刷新列表、返回主页、退出功能机系统模式），
  返回键回手机主页。应用运行时隐藏桌面并照常把按键送入 Guest；工具栏「主页」按钮停止
  当前会话返回主页，应用退出时自动回主页。应用列表下导入 `.mrp` 只安装到样本库、
  不自动启动；直接模式不再自动加载示例，通过拖入或工具栏选择文件。纯逻辑位于
  `src/os/shell.ts`；OS 界面由 `src/os/snapshot.ts`（只读快照）、
  `src/os/layout.ts`（纯布局）与 `src/os/renderer.ts`（zrender Canvas 渲染器，
  与 Guest 帧同属一块屏幕 Canvas，点击只发语义意图）实现，决策见
  [ADR-0017](../../docs/adr/0017-feature-phone-os-mode.md) 与
  [ADR-0018](../../docs/adr/0018-feature-phone-mode-default.md)、
  [ADR-0021](../../docs/adr/0021-feature-phone-home-toolbar-settings.md)、
  [ADR-0024](../../docs/adr/0024-os-canvas-renderer.md)。
- **在线应用商店**：应用列表固定提供「应用商店」入口（`source.kind = "store"`），
  手机主页右软键也可直接进入，预置反恐
  特警2、植物大战僵尸、幻想三国、生化之战、超级魂斗罗五个在线 `.mrp` 地址（见
  `src/os/store.ts`）。商店视图用方向键选择、OK / 左软键安装或打开、右软键返回桌面；
  未安装条目在线下载并写入样本库，显示安装中 / 已安装 / 失败原因与重试，安装后需再次
  确认才启动。决策见 [ADR-0019](../../docs/adr/0019-online-app-store.md)。
- **测试样本**：`public/samples/hello.mrp`（由 `pnpm demo:mrp` 生成）绘制蓝底、
  红 / 绿块与白框，仅作为测试 / golden 样本保留，不再在产品界面中作为内置示例入口
  或自动加载。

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
4. 默认手机主页按左软键 / OK 或点击进入应用列表，右软键进入应用商店；通过文件选择导入
   `tests/fixtures/synthetic.mrp` 后应用列表新增该样本且不自动启动；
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
   超级魂斗罗、幻想三国后切换为「已就绪」，按 `Ctrl/Meta+Enter` 或从应用列表启动，
   进入「运行中」并约 60 FPS 步进，Canvas 呈现真实像素；启动 / 早期帧使用核心默认
   预算（8,000,000 帧 / 64,000,000 启动，见 ADR-0016）。
10. 默认进入功能机手机主页；按压左软键 / OK 进入应用列表，右软键进入应用商店；应用
    运行时工具栏主页按钮或应用退出回到手机主页，应用列表右软键菜单可刷新列表或删除
    样本库应用。工具栏按钮或设置模式按钮组切到直接模式后不再自动加载示例；刷新页面
    后模式选择保持。`.tmp/roms/` 下四个真实样本均可在应用列表启动并进入运行中。
11. 应用商店：从手机主页右软键或应用列表「应用商店」进入，五个预置条目初始显示
    「在线安装」；逐个安装后变为「已安装」并出现在应用列表，再次确认可从应用列表或
    商店打开。幻想三国在离线假成功后显示「正在连接服务器」，不再停在「拨号失败」。
    调试验收截图统一保存在 `.tmp/screenshots/`（不提交）。

Node 端对应测试：`apps/web/test/display.test.ts`、`input.test.ts`、`storage.test.ts`、
`emulator.test.ts`、`sandboxStorage.test.ts`、`networkDriver.test.ts`、`audioOutput.test.ts`、
`audioPipeline.test.ts`、`diagnosticsReport.test.ts`、`loop.test.ts`、
`shortcuts.test.ts`、`vconsole.test.ts`、`osShell.test.ts`、`osMode.test.ts`、
`osStore.test.ts`，以及根目录
`tests/demoSample.test.ts`。

## 许可证

GPLv2。
