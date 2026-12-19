# 异步网络事件与 Web Audio / AudioWorklet 输出

## Status

accepted

## 背景

阶段 7 要把阶段 4 的网络状态机与音频环形缓冲真正接到浏览器：

- 网络：在 Web Worker 中用浏览器异步 I/O（WebSocket）驱动状态机，连接 / 数据到达 /
  断开 / 错误以 Guest 事件回调通知，且不阻塞主循环；补齐超时、错误码与状态查询；
- 音频：用 Web Audio API + AudioWorklet 输出 Guest PCM，处理队列欠载 / 上溢，
  支持 1–2 声道与 Guest 音量，并提供宿主音频开关；
- 离线 / 无网络环境的优雅降级与提示。

## 决策

### 1. 网络状态机扩展（`packages/runtime`）

- `NET_ERROR` 追加：`TIMEOUT: -8`、`CONNECTION_FAILED: -9`、
  `CONNECTION_CLOSED: -10`、`HOST_UNAVAILABLE: -11`；
- 新增 `NETWORK_EVENT_KIND = { CONNECTED: 1, DATA: 2, DISCONNECTED: 3, ERROR: 4 }`
  与 `NetworkEvent { kind, socketId, errorCode, bytes }`；
- `NetworkDriver` 增加可选 `bind(host: NetworkHost)`：状态机构造后注入宿主回调，
  驱动可在任意异步时刻调用
  `completeConnect(id, ok, errorCode?)` / `receive(id, bytes)` /
  `fail(id, errorCode?)` / `remoteClose(id, errorCode?)`；
- `NetworkStateMachine`：
  - `completeConnect` 按结果进入 `CONNECTED` 或 `ERROR` 并记录 `lastError`；
  - `fail()` 报告连接建立后的运行期错误；`remoteClose()` 报告远端 / 网络断开；
  - `getLastError()` 返回最近错误码（0 表示无错误）；`getState()` 仍查询状态；
  - `takeEvents()` 取走待派发事件；连续同一 Socket 的 `DATA` 聚合为一个事件；
    队列默认上限 128，溢出丢最旧并累计 `droppedEvents`；
  - 连接重试（ERROR → CONNECTING）会清空缓冲与 `lastError`；
  - `connect` / `send` / `close` 的驱动同步异常被转换为错误状态或忽略，避免击穿
    Guest API；
- HLE 在 API 列表**末尾**追加 `mr_getSocketError(socketId) → i32`（返回 `lastError`，
  未知 Socket 返回 `INVALID_SOCKET`）。追加而非插入保证既有 32 个跳板地址与合成
  演示样本的硬编码地址不变；`mr_getSocketState` 继续返回连接状态。

### 2. 会话网络事件派发（`packages/mrp`）

- 合成事件码 `MRP_NETWORK_EVENT = 6`；事件回调参数约定：
  `R0 = 6`、`R1 = socketId`、`R2 = NETWORK_EVENT_KIND`；
  Guest 回调中可调用 `mr_getSocketState` / `mr_getSocketError` / `mr_recv`；
- `MrpSession.step()` 的步骤 ② 变为：先调用宿主 `networkPoller()`，再
  `runtime.network.takeEvents()` 逐条经 `runtime.dispatchEvent(6, socketId, kind,
  { instructionBudget })` 重入 Guest 回调；
- `MrpFrameResult` 增加 `networkEvents`（本帧已派发事件列表）；无事件 / 连接中
  的帧立即返回，不等待任何 I/O；
- 通知事件被取走后，即使未注册事件回调也不会回积；数据仍留在接收环形缓冲中
  由 Guest 轮询 `mr_recv` 读取。

### 3. 浏览器 WebSocket 驱动（`apps/web/src/emulator/networkDriver.ts`）

- `BrowserNetworkDriver implements NetworkDriver`，通过注入的 WebSocket 工厂创建
  连接（Worker 中直接使用全局 `WebSocket`）；
- 地址映射：默认 `ws://<dotted-ip>:<port>/`，`connectType === 1` 用 `wss://`，
  `ip === 0` 映射 `127.0.0.1`；可用 `urlFor` 覆盖以适配代理；
- 超时（默认 10s）通过可注入定时器触发 → `completeConnect(false, TIMEOUT)`；
- 打开前 error / close → `CONNECTION_FAILED`；打开后 error → `fail(CONNECTION_FAILED)`；
  打开后 close → `remoteClose(CONNECTION_CLOSED)`；已结束的 Socket 忽略迟到事件；
- 离线（`navigator.onLine === false`）或默认环境下缺少 WebSocket →
  `completeConnect(false, HOST_UNAVAILABLE)`；
- 二进制消息支持 `ArrayBuffer` / TypedArray / 文本 / `Blob`，转成 `Uint8Array`
  交给 `host.receive()`；`send` 转为独立 `ArrayBuffer`，发送异常转为 `ERROR`；
- 状态机运行在 `SessionWorkerHost` 内，每次 `load` 创建新驱动（可注入工厂）；
  Worker 帧消息新增 `networkEvents` 计数，诊断中的 `SocketSnapshot` 新增 `lastError`；
- 限制：浏览器不能打开原始 TCP，合成 HLE 的 TCP 类 Socket 以 WebSocket 承载；
  协议适配差异留待真实样本兼容阶段评估；HTTPS 页面只能连 `wss://`。

### 4. Web Audio + AudioWorklet（`apps/web/src/audioOutput.ts` 与
`apps/web/src/audio/mrp-audio-processor.js`）

- `WebAudioSink implements AudioSink`：
  - 首次 `play()` 才懒创建 `AudioContext`（自动播放策略：页面启动按钮已产生用户
    交互）、`GainNode` 与 `AudioWorkletNode("mrp-audio")`；创建失败 / worklet 加载
    失败通过 `onError` 上报并降级为静默，不抛出到主循环；
  - Guest PCM（有符号 16 位小端、1–2 声道）由
    `pcmToFloatChannels` + `resampleFloatChannels` 线性重采样到
    `AudioContext.sampleRate`（`resamplePcmToFloatChannels`）；
  - worklet 就绪前到达的块进入有限 pending 队列，超过阈值丢最旧并计数；
  - 就绪后通过 `AudioWorkletNode.port.postMessage({ type: "chunk", channels },
    [buffers])` 转移声道缓冲；
  - `setVolume(0..1)` 映射增益；`setEnabled(false)` 增益归零、清空 pending 并发送
    `reset`，后续 `play()` 直接丢弃并计数；
  - `stop()` 发送 `reset`；`requestStats()` 请求统计；`getStats()` 暴露
    ready / enabled / volume / contextState / sentChunks / droppedWhenDisabled /
    droppedOverflowChunks / error 与处理器统计。
- `MrpAudioQueue`（worklet 与 Node 共用同一 JS 模块）：
  - `maxFrames` 默认 1 秒缓冲区；`push` 超过上限丢弃整块并累计
    `overrunChunks` / `overrunFrames`（上溢）；
  - `pull(frameCount, channelCount)` 数据不足时用静音补齐并累计
    `underrunFrames`（欠载），单声道源自动复制到双声道输出；
  - 每 24 个渲染块（约 0.5s @48kHz）主动回报统计，也可按需查询；`reset` 仅清空
    队列，保留累计统计。
- Worker 协议：worker 侧 `HostAudioSink` 将 `play / stop / setVolume` 转为
  `audio`（samples `ArrayBuffer` 通过 transfer list 转移 + format）/ `audio-stop` /
  `audio-volume` 消息；主线程 `WorkerEmulatorClient` 回调到 `WebAudioSink`；
  `LocalEmulatorClient` 用同语义的本地 `AudioSink` 适配器；新增命令
  `audio-enabled`，worker 在关闭时丢弃后续音频并发送 `audio-stop`；
- 宿主 UI 设置面板提供「启用宿主音频输出」开关与音频统计（播放帧 / 欠载帧 /
  上溢块），顶栏显示音频状态。

### 5. 离线降级

- `BrowserNetworkDriver` 离线时直接报告 `HOST_UNAVAILABLE`，不创建 WebSocket；
- 主线程监听 `online` / `offline` 事件：顶栏显示「离线」徽标、提示网络连接将失败，
  并在设置面板给出说明；模拟器、样本库与本地音频输出不受影响；
- 真实 `navigator.onLine` 只表示网络接口状态，不保证目标可达；连接失败仍通过
  `CONNECTION_FAILED` / `TIMEOUT` 事件与错误码反馈。

## 后果与验证

- 新增 / 更新测试：
  - `packages/runtime/test/network.test.ts`：事件聚合、错误码、超时、remoteClose、
    事件上限与驱动同步异常；
  - `packages/runtime/test/runtimeApis.test.ts`：`mr_getSocketError`；
  - `packages/mrp/test/session.test.ts`：合成样本创建 Socket / 注册回调，异步
    `completeConnect` / `receive` / `remoteClose` 在帧步骤中触发 Guest 回调，
    回调中 `mr_recv` 读到数据；无事件帧不阻塞；
  - `apps/web/test/networkDriver.test.ts`：假 WebSocket 验证 open / message / send /
    close / 超时 / 离线 / 错误映射；
  - `apps/web/test/audioOutput.test.ts`：`MrpAudioQueue` 欠载 / 上溢、PCM 转换与
    重采样、`WebAudioSink` 懒初始化 / 转移缓冲 / 开关 / 统计 / 失败降级；
  - `apps/web/test/audioPipeline.test.ts`：合成 ARM 音频样本通过
    `LocalEmulatorClient` 与 `WorkerEmulatorClient + SessionWorkerHost` 完成
    `mr_audioStart → mr_audioWrite → mr_audioSetVolume → 首帧 flush` 播放，
    音频块 `ArrayBuffer` 带 transfer list；
  - 浏览器实测（无头 Chrome + CDP）：加载演示样本正常，离线徽标切换；真实
    `AudioWorklet` 加载 `mrp-audio` 处理器，480 帧块被播放（`playedFrames=480`），
    欠载帧计数增长，20000 帧块超过 16000 上限触发 `overrunChunks=1`。
- 代价与限制：
  - 主循环每帧仅轮询网络事件和派发回调，WebSocket 数据先写接收缓冲；Guest
    必须注册事件回调并调用 `mr_recv` 才能取到数据；
  - 真实移动 MRP 常用的原始 TCP / HTTP 协议尚不能直接由 WebSocket 承载，
    属于已知兼容性限制（阶段 8 评估代理或协议转换）；
  - AudioWorklet 依赖浏览器支持（现代 Chrome / Firefox / Safari）；缺失时
    `WebAudioSink` 报错并静默，不影响模拟器运行。

## 被否决的备选方案

- **在主线程用 `ScriptProcessorNode` 播放**：已废弃且同样占用主线程；选择
  AudioWorklet + 独立音频线程，队列统计在 worklet 内维护。
- **在 Guest `mr_send` 后同步阻塞等待响应**：违背单线程非阻塞模型；改为状态机
  + 事件回调，宿主每帧读取事件。
- **把新 HLE API 插入到已有 API 之前**：会移动所有跳板地址并破坏合成演示样本与
  既有二进制；追加在末尾并保留旧地址的行为更安全。
