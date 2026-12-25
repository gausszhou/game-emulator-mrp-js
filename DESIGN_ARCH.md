# MRP 模拟器架构设计文档

**版本**：1.0
**许可证**：GPLv2（与 Unicorn Engine 保持一致）
**日期**：2026-12-19

---

## 1. 项目概述

本项目是一个 Mythroad Runtime Platform（MRP）模拟器，目标是在现代浏览器（Web 平台）上运行早期功能机的 MRP 应用，**仅支持 Web 宿主，不支持 iOS、Android 等原生移动端平台**（见 [ADR-0001](./adr/0001-web-only-host.md)）。设计核心不是"仿真硬件"，而是**虚拟内存管理 + 双向 ABI 桥接 + Mythroad 运行时重构**。指令执行层复用现成 CPU 引擎（Unicorn Engine 的 Wasm 构建），从而将最繁重的指令集翻译负担卸下；模拟器主体通过 Emscripten 编译为 Wasm 在浏览器中运行。

**关键约束**：Unicorn Engine 为 GPLv2 许可，本项目整体以 GPLv2 发布。

---

## 2. 总体架构：四层微内核式解耦

```
+-------------------------------------------------------------------+
|  4. 宿主前端层 (Frontend / HAL)                                    |
|     Web Canvas / Web Audio / 键盘与触摸输入 / 虚拟键盘 / VFS     |
+-------------------------------------------------------------------+
                                 ▲ ▼ (标准 C/JS 接口)
+-------------------------------------------------------------------+
|  3. Mythroad 运行时服务层 (HLE Services)                          |
|     图形绘制(RGB565) | 定时器调度 | 异步网络状态机 | 字体 | 音频   |
+-------------------------------------------------------------------+
                                 ▲ ▼ (ABI 参数解码 / 内存读写)
+-------------------------------------------------------------------+
|  2. 虚拟内存与 ABI 桥接层 (MMU & Bridge - 核心枢纽)                 |
|     内存分区映射 | 伪造函数表(Jump Table) | 回调重入栈帧管理(Re-entry)|
+-------------------------------------------------------------------+
                                 ▲ ▼ (uc_emu_start / Hook 回调)
+-------------------------------------------------------------------+
|  1. CPU 仿真内核层 (CPU Backend)                                   |
|     Unicorn Engine (Wasm 构建, ARMv5TE + Thumb 模式)               |
+-------------------------------------------------------------------+
```

各层职责边界：

| 层 | 职责 | 不负责 |
|---|---|---|
| CPU 仿真内核层 | 指令执行、寄存器状态、内存读写原语 | 系统语义、平台渲染 |
| 虚拟内存与 ABI 桥接层 | 地址空间规划、函数表分发、重入保护 | 具体 API 实现 |
| Mythroad 运行时服务层 | 系统 API 语义、定时器、网络状态机 | 宿主窗口/音频设备 |
| 宿主前端层 | 渲染输出、输入采集、音频播放、文件系统 | 任何 MRP 语义 |

---

## 3. 虚拟内存布局（Virtual Memory Map）

Unicorn 要求手动映射内存。为 MRP 规划一块隔离且按 4KB 页对齐的 32 位线性地址空间：

| 地址区间 | 分区名称 | 权限 | 用途说明 |
|---|---|---|---|
| `0x0000_0000 - 0x0000_FFFF` | 保留零页 | NONE | 故意不映射，用于捕获空指针解引用并定位崩溃点 |
| `0x0001_0000 - 0x000F_FFFF` | 桥接跳板区 (Trampoline) | RX | 伪造的 Mythroad 系统函数指针表与固定返回地址（LR 哨兵） |
| `0x0010_0000 - 0x004F_FFFF` | 代码与扩展区 (Code & .ext) | RWX | 主程序入口代码、动态解压的 .ext 扩展模块（MRP 存在自修改代码/动态重定位，需写权限） |
| `0x0050_0000 - 0x005F_FFFF` | 虚拟显存区 (FrameBuffer) | RW | 屏幕像素缓冲（常见 240x320 或 176x220 的 RGB565 数组），供宿主直接读取渲染 |
| `0x0060_0000 - 0x00DF_FFFF` | 动态堆区 (Heap) | RW | 由模拟器的 `mrc_malloc` / `mrc_free` 分配器（移植 dlmalloc 或简易双向链表）管理 |
| `0x00E0_0000 - 0x00FF_FFFF` | 运行栈区 (Stack) | RW | 向下增长的 ARM 调用栈（初始化 SP = `0x0100_0000`） |

**设计要点**：

- 零页不映射，任何空指针访问立即触发 Unicorn 异常，配合寄存器快照可快速定位崩溃。
- 跳板区与代码区分离，便于用 `UC_HOOK_CODE` 按地址区间精确拦截 Guest → Host 调用。
- 显存区独立于堆区，渲染循环可直接读取，无需经过堆分配器。
- 真实 `.ext` 运行时（ADR-0022）将堆区进一步分为 host arena `0x0060_0000 - 0x00BF_FFFF`
  （6 MiB，宿主 `mr_malloc` / 运行时缓冲区）与扩展内存管理器 arena
  `0x00C0_0000 - 0x00DF_FFFF`（2 MiB，`LG_mem_*` / `mr_mem_get`）；两者互不重叠。
  该运行时还额外映射 `0x4000_0000 - 0x401F_FFFF` 平台内存（2 MiB，每实例独立、
  零初始化、RWX），供部分私有加载器在其中暂存 / 执行扩展代码；它不加入合成
  `AbiBridge` 的 `MRP_MEMORY_REGIONS`。
- 哨兵地址 `0x0001FFFF` 位于跳板区末尾，作为 Host → Guest 回调的固定返回点
  （Thumb interworking 地址；实际停止地址为偶数 `0x0001FFFE`，该半字处放置 Thumb `b .` 兜底）。

---

## 4. 双向 ABI 桥接层（核心枢纽）

MRP 与宿主之间存在频繁的双向调用，必须严格遵守 ARM AAPCS 调用约定：前 4 个参数走 R0–R3，多余参数走栈，返回值写入 R0，偶数/奇数地址区分 ARM/Thumb 模式。

### 4.1 MRP 调用宿主（Guest → Host）：函数指针表陷阱

Mythroad 运行时初始化时，会向 MRP 传入一个包含上百个系统函数指针的结构体表。模拟器的处理流程：

1. **初始化阶段**：在桥接跳板区为每个系统函数分配唯一地址（`0x00010000 + index * 4`），填入占位指令，并注册 `UC_HOOK_CODE` 拦截该地址区间。
2. **调用阶段**：MRP 跳转到某函数地址时，Unicorn 触发回调；桥接层根据函数签名从 R0–R3 和虚拟栈中提取参数，调用宿主 C++/JS 实现。
3. **返回阶段**：将结果写回 R0，PC 设为 LR（清最低位；若 LR 最低位为 1，同步设置 CPSR.T 进入 Thumb 模式）。

**实现选择**：用 `UC_HOOK_CODE` 按地址区间分发，比依赖 `SVC` 指令更可控（Unicorn 各版本对 SVC 中断钩子行为略有差异）。

### 4.2 宿主调用 MRP（Host → Guest）：回调与哨兵返回

当按键、定时器到期或网络数据包到达时，宿主需要主动触发 MRP 注册的回调函数（如 `mrc_event` 或定时器回调）：

1. **重入保护**：保存当前寄存器上下文（防止在 MRP 调用宿主期间嵌套触发回调破坏现场）。
2. **参数注入**：写入参数到 R0–R3。
3. **哨兵设置**：将 LR 设为哨兵地址 `0x0001FFFF`。
4. **执行**：调用 `uc_emu_start(cb_addr, 0x0001FFFE, ...)`；当 MRP 回调执行 `BX LR` 返回时，CPU 命中哨兵停止地址并自动停止本轮执行。
5. **恢复**：桥接层恢复上下文，解除重入保护。

**兜底措施**：哨兵地址处放置死循环指令作为兜底，并注册全局基本块守卫钩子（`UC_HOOK_BLOCK`）与返回地址校验，确保跳转 / 返回的目标 PC 落在合法可执行区间内。

---

## 5. Mythroad 运行时服务层（HLE Services）

| 服务 | 职责 | 关键实现 |
|---|---|---|
| 图形绘制 | 解析 MRP 的 RGB565 绘制调用，写入虚拟显存区 | 直接操作 FrameBuffer 分区，宿主按帧读取 |
| 定时器调度 | 维护 Mythroad 定时器队列，按高精度单调时钟触发到期回调 | 宿主主循环每帧检查，到期则走 Host → Guest 重入路径 |
| 异步网络状态机 | 实现 `mr_connect` / `mr_recv` 等 Socket 接口 | 独立线程或异步 I/O 维护 Socket 状态机与环形缓冲区，避免阻塞主循环 |
| 字体 | 渲染 MRP 请求的字符到显存 | 位图字体或预渲染字形缓存 |
| 音频 | 解析音频播放调用，输出到 Web Audio API | 环形缓冲 + AudioWorklet 输出 |

**网络解耦原则**：MRP 的 Socket 接口底层通常是非阻塞轮询加事件通知。Web 前端层使用 Web Worker 或异步 I/O 维护状态机，网络数据到达后通过 Host → Guest 重入触发 MRP 回调，绝不阻塞模拟器主循环。

**阶段 4 落地实现**（见 `packages/runtime/README.md` 与 [ADR-0005](./adr/0005-unicorn-wasm-fault-and-budget.md)）：

- `HeapAllocator`：堆区 8 字节对齐首次适配 / 合并 / 泄漏检测，块头写入 Guest 内存；
- `VgaFrameBuffer`：JS 侧 RGB565 镜像 + 脏矩形，绘制后 `flush()` 回写虚拟显存区，
  提供 `snapshotBytes()` 与 `toRgba()`；
- `TimerQueue`：按 `(dueAt, 插入序)` 排序，周期定时器从触发时刻重排；宿主每帧
  `MrpRuntime.pollTimers()` 通过 `AbiBridge.invokeGuest` 重入回调；
- `BitmapFont` / `FontRenderer`：1bpp 行位图字形（宿主注入或 resolver 缓存），支持缩放与多行；
- `AudioService`：有界环形缓冲 + 小端 16 位 PCM 转 `Int16Array` 对接 `AudioSink`；
- `NetworkStateMachine`：Socket 状态机 + 收发环形缓冲，连接完成 / 数据到达由
  `NetworkDriver` 或宿主调用 `completeConnect()` / `receive()` 推进；
- `MrpRuntime`：把以上服务注册为合成 HLE API（堆、图形、定时器、基础系统、字体、音频、网络）。

---

## 6. 包加载与 .ext 动态扩展机制

### 6.1 VFS 虚拟文件系统

- 解析 `.mrp` 头部：文件大小、入口偏移、应用名、AppID、内部文件列表。
- 路径统一映射到内存字典或浏览器沙盒存储（OPFS / IndexedDB，早期代码常假设文件在特定目录）。
- 支持从内存直接流式解压 gzip 压缩的内部资源。
- 实现见 [ADR-0004](./adr/0004-mrp-package-and-ext-abi.md)：`core` 的 `mrpPackage.ts` / `vfs.ts` /
  `gzip.ts` 负责 240 字节头、索引表与数据区块交叉校验、流式 gzip 解压与路径规范化；
  宿主持久化通过 `pal` 的 `SandboxStorage` 端口注入，核心包保持 DOM-free。

### 6.2 多模块管理

- 主程序启动后常加载 `.ext`（本质是位置无关或重定位的 ARM 二进制块）。
- 加载器在代码区为其分配独立内存页，把导出的宿主函数表指针注入其入口参数。
- 维护模块生命周期与卸载清理，防止扩展模块卸载后残留回调指针。
- 当前落地的是 **合成 v1 模块约定**（决策见 [ADR-0004](./adr/0004-mrp-package-and-ext-abi.md)）：
  代码区起始处一页扩展目录（每槽 `[entryAddress, exportTableAddress]`），
  `.ext` 为 gzip 压缩的 `MRPGCMAP` + ARM 代码，入口 `R0 = 导出表地址`，导出表默认
  按 `AbiBridge.listApis()` 顺序写入宿主 API 桩地址；卸载时清空目录槽位、零填充代码与导出表页并刷新翻译缓存。
  真实 `.ext` 的 `CMAP` 符号表与动态重定位细节留待阶段 8 以真实样本追踪验证。

---

## 7. 主循环与异步模型适配

早期功能机是单线程协作式事件驱动。Web 宿主通过 `requestAnimationFrame` 维护一个主循环（例如 60 FPS）：

1. 每帧检查高精度单调时钟，触发到期的 Mythroad 定时器回调（走 Host → Guest 重入路径）。
2. 轮询异步网络状态机，有数据到达则触发对应 MRP 回调。
3. 读取虚拟显存区，提交到宿主渲染后端。
4. 采集宿主输入事件（按键、触摸），转换为 MRP 事件并排队。

**重入纪律**：同一时刻只允许一层 Host → Guest 重入。若回调执行期间又有事件到达，事件排队等待本轮重入结束后再处理，避免嵌套破坏现场。

**阶段 5 落地实现**（见 `packages/mrp/README.md` 与 [ADR-0006](./adr/0006-session-loop-and-input-events.md)）：

- `MrpSession`（`packages/mrp`）：`ready → running ⇄ paused → stopped / faulted`；`start()`
  运行主程序初始化，`step(now?)` 推进一步帧，`pause()` / `resume()` 用 `TimerQueue.shift()`
  平移未触发定时器与帧时刻，`stop()` / `dispose()` 清理资源；
- 每帧固定顺序：定时器回调 → 宿主 `networkPoller()` → 输入事件
  （`enqueueInput` 队列 → `InputSource.poll()`）→ 重入排队事件（上限
  `maxEventsPerFrame`）→ 显存提交（`framebuffer.flush()` +
  `takeCommittedRegion()`）→ 音频刷新；
- 帧驱动：`pal` 的 `FrameScheduler` 端口 + `apps/web/src/rafScheduler.ts` 的
  `requestAnimationFrame` 适配（无头缺省 `setTimeout` 兜底），`startDriving()` /
  `stopDriving()` 逐帧 `step()`；
- 故障：主程序初始化 / 真实扩展启动回调使用 `startupInstructionBudget`（默认
  64,000,000），进入帧循环后的回调使用 `frameInstructionBudget`（默认 8,000,000）；
  死循环按预算中断，访存异常、真实扩展预算耗尽与内部错误统一转为 `SessionFault`
  （kind / codeName / pc / mode / 寄存器快照），会话进入 `faulted`；`diagnostics()`
  提供最近 API 调用、堆泄漏、定时器 / Socket、寄存器快照与模块信息。

**阶段 6 落地实现（宿主层）**（见 `apps/web/README.md` 与 [ADR-0007](./adr/0007-web-host-canvas-worker.md)）：

- **Worker 会话**：主线程 `WorkerEmulatorClient` 通过 `protocol.ts` 与 Worker 内
  `SessionWorkerHost`（`session.worker.ts`）通信，命令包含 load / start / pause /
  resume / stop / input / step / diagnostics / dispose；帧像素（RGBA `ArrayBuffer`）
  仅在初始快照或脏帧时通过 transfer list 转移；rAF tick 带 `tickInFlight` 背压；
  无 Worker 时回退 `LocalEmulatorClient`；
- **Canvas 呈现**：Canvas 按 240px 设计宽度贴合仿功能机屏幕，`computeCanvasLayout`
  处理设备像素比与缩放，`CanvasPresenter`（离屏源画布 `putImageData` + `drawImage`
  缩放，像素化 / 平滑可切换、截图 `captureDataUrl`）；机身缩放通过手机外壳的 CSS zoom
  实现，不改写 Canvas 的 CSS 尺寸；
- **输入**：`InputQueue` 实现 `pal InputSource`；键盘映射（默认 / WASD 两套）、Pointer
  Events 坐标换算、仿功能机实体按键（软键 / 方向 / OK / 数字 / 返回，支持长按连发与
  指针捕获）以及侧边电源 / 音量键；宿主控制快捷键（Ctrl+Enter 启停、Ctrl+Backspace
  重置、Ctrl+Shift+S 截图、Ctrl+=/- 缩放）；焦点在输入框、contenteditable 或 vConsole
  面板内部时跳过键盘采集与宿主快捷键；
- **极简界面**：页面默认只有居中手机外壳与顶部图标工具栏（选择文件、设置、功能机
  系统模式、主页、截图、熄屏、全屏，顺序参考 J2ME 宿主）；启动 / 暂停 / 继续 / 停止 /
  重置按钮由 `config.ts` 的 `SHOW_RUN_CONTROLS` 控制，当前为隐藏（宿主快捷键仍可用）；
  不提供侧边栏 / 抽屉，应用列表与应用商店在手机屏幕内管理，设置对话框按需打开；状态
  （状态 / 帧数 / FPS / 后端 / 音频 / 离线 / 模式 / 视图）保留在无障碍隐藏区并继续
  暴露既有 `data-testid`，提示以底部 toast 呈现；
- **仿功能机 OS 模式**（[ADR-0017](./adr/0017-feature-phone-os-mode.md) /
  [ADR-0018](./adr/0018-feature-phone-mode-default.md) /
  [ADR-0024](./adr/0024-os-canvas-renderer.md)）：宿主默认开启的功能机系统
  桌面层（[ADR-0021](./adr/0021-feature-phone-home-toolbar-settings.md)）：默认先进入
  带时钟 / 日期的手机主页，左软键 / OK 进入九宫格应用列表、右软键进入应用商店；样本库
  中的 `.mrp` 作为已安装应用，应用仍经既有 `loadBytes()` / `MrpSession` 管线启动，
  运行期间按键照常进入 Guest，工具栏主页按钮或应用退出返回手机主页。OS 界面由
  `apps/web/src/os/` 内的纯快照（`snapshot.ts`）、纯布局（`layout.ts`）与
  zrender Canvas 渲染器（`renderer.ts`）合成到同一块屏幕 Canvas（见 ADR-0024，
  替代原 Vue DOM 叠层）；`shell.ts`／`store.ts` 纯逻辑继续 DOM-free 可测试，
  键盘采集通过 `interceptKey` 回调让宿主优先消费桌面按键；不新增核心或 `.ext` 接口，
  也不新增 workspace 包；
- **在线应用商店**（[ADR-0019](./adr/0019-online-app-store.md)）：OS 桌面固定提供
  “应用商店”入口，预置五个在线 `.mrp` 地址，用户在手机屏幕内按条下载并写入样本库，
  支持安装中 / 已安装 / 失败重试状态与安装后打开；目录与状态逻辑位于
  `apps/web/src/os/store.ts`，下载与持久化复用宿主 `fetch` 与 `SampleStore`；
- **样本库**：`SampleStore` 的 OPFS / IndexedDB / 内存后端与自动降级；文件选择 / 拖放
  导入 `.mrp`；`apps/web/public/samples/hello.mrp` 仅保留为测试用合成样本
  （`pnpm demo:mrp` 生成），不再作为产品内置示例自动加载；
- **诊断**：`diagnostics()` 增加 `guestCallStack`（从 SP 向上扫描栈上指向代码段的返回
  地址，启发式）；`formatDiagnosticsReport` 输出状态、故障、寄存器、疑似调用栈、
  最近 API 调用、堆泄漏与 Socket，可一键复制；设置面板可按需开启 vConsole 调试
  面板（默认关闭、动态加载、开关持久化）；
- **部署**：`pnpm build:pages` 以 `/game-emulator-mrp-js/` 为 base 构建，
  `.github/workflows/deploy.yml` 在 main 上自动构建并部署到 GitHub Pages。

**阶段 7 落地实现（网络与音频）**（见 [ADR-0008](./adr/0008-async-network-and-web-audio.md)）：

- **网络事件**：`NetworkStateMachine` 新增 `NetworkHost` 回调宿主（驱动 `bind` 后
  可异步调用 `completeConnect` / `receive` / `fail` / `remoteClose`）、
  `NETWORK_EVENT_KIND`、`lastError` 与待派发事件队列（DATA 聚合、上限 128）；
  `NET_ERROR` 增加 `TIMEOUT` / `CONNECTION_FAILED` / `CONNECTION_CLOSED` /
  `HOST_UNAVAILABLE`；HLE 末尾追加 `mr_getSocketError`（既有跳板地址不变）；
- **事件派发**：`MrpSession.step()` 步骤 ② 先 `networkPoller()`，再派发网络事件：
  `R0 = MRP_NETWORK_EVENT (6)`、`R1 = socketId`、`R2 = NETWORK_EVENT_KIND`，帧结果
  携带 `networkEvents`；Guest 回调中用 `mr_getSocketState` / `mr_getSocketError` /
  `mr_recv` 查询与读取；
- **浏览器驱动**：`BrowserNetworkDriver` 在 Worker 内使用 WebSocket 异步 I/O
  （`ws://` / `wss://`、可注入超时 / 离线判断 / URL 映射），数据先写入接收环形缓冲，
  下帧回调通知；离线 / 无 WebSocket 报 `HOST_UNAVAILABLE`；
- **音频输出**：`WebAudioSink` 懒创建 `AudioContext` + `GainNode` +
  `AudioWorkletNode("mrp-audio")`；主线程把 PCM 转 Float32 并线性重采样后转移声道
  缓冲；`MrpAudioQueue` 在 worklet 中处理上溢（丢弃整块计数）与欠载（静音补齐计数）
  并回报统计；宿主音频开关、Guest 音量、失败静默降级；
- **Worker 协议**：新增 `audio`（`ArrayBuffer` 转移）、`audio-stop`、`audio-volume`
  响应与 `audio-enabled` 命令；`LocalEmulatorClient` 通过同语义 `AudioSink` 适配器
  工作；音频 / 离线状态保留在隐藏状态镜像中，设置面板提供音频开关与统计。

**阶段 8 落地实现与发现**（见 [COMPATIBILITY.md](./COMPATIBILITY.md) 与 [ADR-0009](./adr/0009-real-sample-compatibility-and-baseline.md)）：

- **真实样本格式发现**：公开 MRP 样本的 `start.mr` 是 Mythroad Lua 字节码（`\x1bMRP` 头 + Lua
  符号），`cfunction.ext` 是 `MRPGCMAP` + ARM 原生扩展；主程序不是 ARM 代码。加载器在
  无 `main.bin`/`main.ext` 但存在 `start.mr` 时返回 `MrpLoadError("UNSUPPORTED_START_MR")`
  （独立使用加载器时；`MrpSession` 会在此之前选择 Lua 路径，见 ADR-0013），
  不再误把 `cfunction.ext` 当主程序；已实现 Mythroad Lua 5.0 chunk 解析、VM、基础
  标准库与固件 API 层（见下文与 [ADR-0012](./adr/0012-mythroad-lua50-runtime.md)）；
  后续真实 `.ext` 150 槽 ABI 与 `MrpSession` Lua 路径已由
  [ADR-0013](./adr/0013-real-ext-abi-runtime.md) 接入，真实图形 / 输入槽与 Web 显存 /
  输入桥接由 [ADR-0014](./adr/0014-real-ext-graphics-input-bridge.md) 接入；真实音频 /
  震动槽 55–58 已由 [ADR-0026](./adr/0026-real-ext-audio-shake-port.md) 接通（整段声音
  播放与 `navigator.vibrate`），网络槽仍为离线假成功，内部表 Lua C API 仍未完成；
- **黑盒追踪**：`ApiTracer` 常驻 `AbiBridge.onApiCall`，有界聚合未知跳板调用、失败调用与
  API 使用统计，`session.tracer` / `diagnostics().apiTrace` / 诊断报告 / `pnpm trace:mrp`
  可读输出；未知跳板调用直接作为「缺失 API」证据；
- **性能基线**：`tests/fixtures/bench.mrp`（16ms 定时器每帧 12 次 `fillRect`）+
  `pnpm profile:mrp`（每帧 step、framebuffer flush、内存、追踪统计；固定 16.67ms 假时钟）；
  Web 状态镜像显示 FPS（无头 Chrome 实测约 60 FPS）；
- **热点优化**：`VgaFrameBuffer.flush()` 复用整屏回写缓冲并批量复制（小端 `Uint16Array`），
  2400 次 flush 基准下 flush 均值约 0.071 → 0.042 ms（约 −42%），每帧 step 均值约
  0.353 → 0.334 ms。

**阶段 9 落地实现（工程化、发布与安全）**（见 [ADR-0010](./adr/0010-release-engineering-and-safety-guards.md) 与 [docs/EXTENSIONS.md](./docs/EXTENSIONS.md)）：

- **测试护栏**：`packages/runtime/test/abiContract.test.ts` 固定 33 个 HLE API 的顺序 /
  地址 / 参数 / 返回类型；`tests/goldenSamples.test.ts` 对 `hello.mrp` 与 `bench.mrp`
  帧缓冲做 SHA-256 golden；`tests/malformed.test.ts` 覆盖随机字节、截断、翻转、损坏
  gzip 与畸形 `.ext`；`tests/licenseHeaders.test.ts` 守卫全仓 GPLv2 源文件声明头；
  `tests/releaseConfig.test.ts` 守卫 CI / Pages 工作流与 NOTICE / README；
- **安全上限**：`gunzipStream` 新增 `maxOutputBytes`（默认 64 MiB，超限抛 `RangeError`
  并取消流），`MrpPackage.readEntry` 包装为 `MrpFormatError("BAD_GZIP")`；与零页不映射、
  指令预算、事件 / Socket / 样本库上限共同形成防御；
- **合规**：补齐 `env.d.ts` / `style.css` / `vitest.config.ts` 的 GPLv2 声明；`NOTICE`
  增补 Vue 3.5.48 MIT 许可、开发工具清单与源文件声明规范；
- **CI / 发布**：`ci.yml`（install / vendor:check / typecheck / test / build /
  build:pages）与 `deploy.yml`（Pages 权限、concurrency、构建校验、upload + deploy）；
- **扩展边界**：`docs/EXTENSIONS.md` 记录闭源插件的 GPLv2 风险与 Worker / 消息白名单
  隔离方案、API 覆盖优先级与「追加 API 表尾」纪律。

**真实 PvZ 样本补充**（[ADR-0011](./adr/0011-duplicate-entries-and-pvz-e2e.md)）：

- `.tmp/roms/植物大战僵尸.mrp`（267045 B，SHA-256 `32ffe2…6ae2`，不提交）头版本
  3715、112 条目 / 112 区块；含重复 `start.mr` 与 `mrc_loader.ext` / `game.ext` /
  `cfunction.ext` / `verdload.ext` 四个 `MRPGCMAP` ARM 扩展；
- `MrpPackage` 允许重复条目名，查询按后项覆盖前项并给出警告（原 `DUPLICATE_ENTRY`
  拒绝逻辑移除）；
- 新增 `pnpm e2e:real` 本地真实样本端到端 CLI：结构诊断 → 会话创建 / 启动 / 逐帧；
  ADR-0013 后 PvZ 走 Lua + 真实 `.ext` ABI 路径，`start.mr` 执行 93 条 Lua 指令、真实
  扩展 code 0/6 加载完成、40ms 扩展定时器在 120 帧内运行，CLI 退出码 0；真实绘制 /
  输入槽与 Web 显存 / 输入桥接已由 ADR-0014 接入，追加 `--press 112 --post-frames 360`
  可验证软键输入、真实脏帧与主菜单；真实音频 / 震动槽已由
  [ADR-0026](./adr/0026-real-ext-audio-shake-port.md) 接通（WAV / MP3 / PCM 整段播放，
  震动经 `navigator.vibrate`），真实网络槽仍未实现；

**Mythroad Lua 5.0 运行时**（[ADR-0012](./adr/0012-mythroad-lua50-runtime.md)）：

- `packages/mrp/src/lua/` 提供 `parseLuaChunk` / `decodeLuaInstruction`（`\x1bMRP`
  0x80 / 0x50 头、35 条 opcode、RK 常量按 `MAXSTACK=250` 区分寄存器与常量）、
  `LuaVm` / `LuaTable` / `LuaClosure` 等值模型、VM（闭包伪指令、vararg `arg` 表、
  元方法、`pcall`、调用深度上限 200、指令预算 `LuaBudgetError` 不可被 `pcall` 吞掉）
  与基础标准库（base / string / table / math 子集，字符串按 0..255 字节串、number
  按 32 位有符号整数）；
- `MythroadFirmware` 固件层（`_com` / `_strCom` / `GetSysInfo` / `_t` / `_gc` /
  `_error` / `Exit`、单定时器、`file`、绘制 DrawCommand 记录、`string.subV` /
  `string.pack` / `string.unpack`）与可注入的 `extensions` 扩展桥；字符串指针登记、
  绘制记录、文件句柄均有上限，文件句柄当前以 table 近似真实 userdata；
- 本地 `pnpm lua:mrp` 仍使用模拟 `.ext` 桥执行 PvZ `start.mr`（93 条指令，无 `Exit`），
  用于 Lua / 固件层独立验证；真实 ABI 验证走 `pnpm e2e:real`。

**真实 `.ext` ABI 与 Lua 会话接入**（[ADR-0013](./adr/0013-real-ext-abi-runtime.md)）：

- `packages/mrp/src/realExt.ts`：独立 Unicorn 实例、150 槽表（`0x0001_0000`）与独立
  桩区、`_mr_c_internal_table` 数据项、基础内存 / 字符串 / 文件 / 定时器槽、MD5
  113–115、`_mr_c_function_new` 与输出 / 重入约定；零页不映射、访存范围检查、指令预算；
- `packages/mrp/src/syncGzip.ts` 与 `md5.ts`：Guest 同步调用所需的 gzip / deflate 解码
  与 88 字节 `md5_state_t` 实现；`MrpPackage.rawBytes()` 提供原始包字节；
- `packages/mrp/src/lua/sessionBackend.ts` 与 `session.ts`：`MrpSession` 按 `start.mr` +
  无 `main.bin` / `main.ext` 选择 Lua 路径，装配 Lua VM / `MythroadFirmware` /
  `RealExtRuntime`（同时作为 `extensions` 与 `pointerStore`）；共享生命周期、预算、
  退出、故障和诊断；`step()` 轮询 Lua 固件与真实扩展定时器，`pause()` / `resume()` 平移
  两条定时器；`modules` getter 与 `diagnostics().lua` 暴露真实 ABI 计数，真实槽调用进入
  `ApiTracer`；
- 兼容措施：ram 文件解压缓冲区预留尾部 padding、`$` ram 文件路径写 `filelen+4`、忽略
  真实 `mr_free` 对缓冲区内部指针的释放；这些措施不作用于合成 `AbiBridge`；
- **真实图形 / 输入桥接**（[ADR-0014](./adr/0014-real-ext-graphics-input-bridge.md)）：
  `RealExtRuntime` 实现 `mr_drawBitmap`、`mr_getCharBitmap`、118–124、`DrawTextEx`、
  `EffSetCon` 等槽，直接写 `FRAMEBUFFER_START` 并维护脏区；`MrpSession` 的 Lua 路径把
  `takeFramebufferUpdate()` 镜像到活动后端的 `VgaFrameBuffer`（`session.framebuffer`），使 `frame.dirtyRegion` 与 Web 帧
  像素来自真实显存；输入事件映射为 Mythroad 按键 / 指针事件并通过 helper code 1 或
  `_mr_TestCom(2)` 事件函数派发。Web Worker 可注入 `OffscreenCanvas` 字形提供者，在
  包内没有 `system/gb16.uc2` 时显示中文文字；
- **真实音频 / 震动槽**（[ADR-0026](./adr/0026-real-ext-audio-shake-port.md)）：
  `RealExtRuntime` 新增同步端口 `RealExtAudioPort`（`playSound` / `stopSound` /
  `startShake` / `stopShake`），经 `RealExtRuntimeOptions.audio` →
  `LuaSessionBackendOptions.audio` → `MrpSessionOptions.extAudio` 逐级注入；槽 55–58
  按参考签名读取 Guest 参数（`arg(1)` 为数据指针、`arg(2)` 为长度，裁剪到
  `maxInputBytes`），读失败或端口抛错返回 `-1` 不中断 Guest，未注入端口时仍返回 0
  保持旧兼容语义。Web 宿主 `WebAudioSink` 以独立的 `AudioBufferSourceNode` 通道播放
  整段声音（PCM 按 8 kHz 16 位单声道同步建缓冲，WAV / MP3 经 `decodeAudioData` 异步
  解码，AMR 与未知类型同步返回 `-1` 并计入 `clipFailed`），震动经可注入的
  `AudioHost.vibrate`（默认 `navigator.vibrate`）；Worker 路径新增 `ext-sound` /
  `ext-shake` 响应消息，以 transfer 回传整段数据，端口按类型同步拒绝 AMR
  （`isExtSoundPlayable`），Local 路径直接注入同一组回调并把宿主返回值同步回给 Guest；
  `dataLen` 上限为 `maxInputBytes`（默认 256 KiB，8 kHz PCM 约 16 秒）；
- **宿主侧 SMF / MIDI 合成**（[ADR-0027](./adr/0027-host-side-smf-midi-synthesis.md)）：
  实测真实样本的 `mr_playSound` 全部是 `type=0` 且载荷为 `MThd` 开头的标准 MIDI，
  浏览器又没有通用合成器，因此 `apps/web/src/midi/` 自带 `smf.ts`（有界解析：
  chunk 长度先校验、VLQ ≤ 4 字节、轨道 / 事件 / 时长上限、running status 只在已读
  状态字节时生效）与 `synth.ts`（确定性波表加法合成：GM 16 音色族映射 8 组谐波、
  固定 ADSR、等功率声像、复音上限 32、默认最长 60 秒、峰值保护整体缩放）。两者都是
  纯函数、不接触 DOM / Web Audio，因此留在 `apps/web` 而不进 `pal` / `core` /
  `runtime` / `mrp`，依赖方向不变。`WebAudioSink.#startClip` 的 MIDI 分支同步渲染成
  `AudioBuffer` 后走既有整段通道（采样率跟随 `AudioContext.sampleRate`），`loop`
  照常透传；MIDI 因此从「同步 `-1`」改为「成功 0 / 失败 `-1`」，`App.vue` 的
  `onExtSound` / `onExtShake` 也改为把端口返回值原样回传，失败可同步到 Guest；
- **路径与存档**（[ADR-0015](./adr/0015-real-ext-paths-and-vfs-saves.md)）：
  `RealExtRuntime` 按 `c:/` 工作目录与 `mr_platEx(1204)` 的 `Y` / `Z` / `X` / `A` / `B` /
  `C` 语义解析文件槽路径（A/B 盘落到 `a/`、`b/` 前缀，`..` 不得逃出盘根）；
  `MrpSession` 把会话共享的 `session.vfs` 传入 `LuaSessionBackend`，真实文件槽与 Lua 文件库共用
  同一个文件系统适配器：读优先 VFS、回退包内只读条目，写 / 删除走 VFS 并可经
  `SandboxStorage` 写穿持久化。PvZ 的 300 字节存档可写入 VFS，新会话可看到并读取
  存档槽位元数据；`apps/web` 已通过宿主适配器注入持久化 `SandboxStorage`
  （[ADR-0025](./adr/0025-web-host-sandbox-storage-persistence.md)），Web 端刷新页面后存档可保留；
- **启动预算与真实槽表补齐**（[ADR-0016](./adr/0016-startup-budget-and-real-ext-slot-table.md)）：
  `MrpSession` 拆分启动预算与帧预算，`LuaSessionBackend.start()` 在启动阶段使用
  `startupInstructionBudget`（默认 64,000,000）并在帧循环恢复 `frameInstructionBudget`
  （默认 8,000,000）；真实扩展预算耗尽归入 `budget` 故障。`RealExtRuntime` 按参考
  固件更正 51–90 槽名并登记网络 / 菜单等占位槽；网络 81–90 在离线环境假装成功，
  字符串 / 文件指针在 guest `mr_free` 时回收且上限与 guest 堆一致
  （[ADR-0020](./adr/0020-real-ext-fake-network-and-pointer-reclaim.md)），同时
  以自造扩展测试锁定启动预算隔离与槽 82。四个本地真实样本（PvZ、反恐特警2、
  超级魂斗罗、幻想三国）可创建会话、启动并步进帧；
- **平台内存、私有加载器与双堆 arena**（[ADR-0022](./adr/0022-real-ext-platform-memory-and-private-loader.md)）：
  真实扩展映射 2 MiB 平台内存 `0x4000_0000`；host 堆 6 MiB 与扩展 MRC 内存管理器
  arena 2 MiB 隔离，避免宿主块头破坏 `LG_mem_*` 空闲链表；`mr_platEx(1305)` 返回
  盘符容量结构；slot 125 记录最近 `MRPGCMAP` 镜像，slot 131 code 9（cacheSync）
  在目标记录头已存在且正文为空时把镜像正文复制到目标 `+8`。故障对象保留
  `#runGuestCall` 恢复寄存器前的现场，错误通过 Lua VM 包装时保留 `cause`，使诊断中的
  `pc` / 寄存器和消息一致；
- 当前限制：真实网络能力、宿主对话框 / 菜单等 UI 槽（69–77 目前为占位）、
  `mr_transbitmapDraw` / `mr_drawRegion`（槽 147 / 148）与
  `_mr_c_internal_table` 的 Lua C API 函数项仍待补（真实音频 / 震动槽 55–58 已按
  [ADR-0026](./adr/0026-real-ext-audio-shake-port.md) 接通，MIDI 由宿主侧合成器
  渲染（[ADR-0027](./adr/0027-host-side-smf-midi-synthesis.md)），仅 AMR 无浏览器
  解码器时明确失败）；会话执行后端已按
  [ADR-0023](./adr/0023-session-backend-unification.md) 统一为 `SessionBackend`：
  Lua 路径不再创建空闲合成 `AbiBridge` / `MrpRuntime`，`session.framebuffer` 绑定
  `RealExtRuntime.cpu`，每个 Lua 会话仅保留一个 Unicorn 实例；
  PvZ 的 `mrc_verifyMrpCertificate_V1 ... errorcode = 25` 与加载期的
  `Mem-S: WARNING:no memory,need[...]`（cfunction 内部 600 KiB 池）是已知但不阻塞主菜单的
  警告；`mr_plat(1106)` 仍按无副作用返回（PvZ 当前忽略其返回值）；阶段 8 最低“可交互画面”
  验收已有可复现证据，四个真实样本均可加载运行，存档写入与读取已有小范围验证，但完整
  玩法 / 读档流程 / 网络尚待验证；音频已能整段播放，真实样本的 MIDI 已在无头 Chrome 内
  录制系统输出做机器验收（4 个会调 `mr_playSound` 的样本均录到音乐，探针时长与 Node 侧
  渲染吻合；脚本依赖本地 Chrome / PulseAudio 与真实样本，未进 CI），但主观音色与震动
  仍未人工确认。

---

## 8. 工程落地与防踩坑

### 8.1 内置黑盒追踪器

在桥接分发器中加入开关日志，打印每次调用的 API 名称与参数/返回值：

```
[API] mr_malloc (0x00000080) -> 0x00600000
[API] mr_drawBitmap (0x00500000, 0x00000010, ...) -> 0x00000000
```

早期商业 MRP 常使用未公开参数或私有标志位，调用流水能瞬间定位缺失的 API。

### 8.2 内存越界与 LR 校验

每次从宿主返回 MRP 时，校验目标 PC 是否落在合法代码段内。一旦跑飞，立即打印寄存器快照与最近 20 条调用栈，排查效率远高于盲调。

### 8.3 零页保护

零页不映射，空指针解引用直接触发 Unicorn 异常，配合寄存器快照可定位崩溃点。

### 8.4 Thumb 模式处理

写 PC 时清最低位；若原调用 LR 最低位为 1，需同步设置 CPSR.T 位。这是 ARM/Thumb 混合代码最常见的踩坑点。

---

## 9. 许可证与合规

- **项目整体许可**：GPLv2（与 Unicorn Engine 的 GPLv2 保持一致，避免许可证冲突）。
- **源文件头部**：每个源文件包含 GPLv2 声明块与版权信息。
- **分发义务**：分发二进制时提供完整对应源码（含修改过的 Unicorn 源码，如有）；保留版权与许可声明；修改文件需标注修改事实与日期；不得附加额外限制。
- **第三方组件清单**：Unicorn Engine 2.1.4（GPLv2，ARM 单架构 Wasm 产物随仓库分发，见 [ADR-0003](./adr/0003-vendored-unicorn-wasm.md) 与 `NOTICE`）、dlmalloc（CC0/公有领域）等，需在 `NOTICE` 文件中列明。
- **MRP 应用本身**：模拟器运行的用户 MRP 程序是独立作品，不受 GPLv2 传染。

---

## 10. 模块依赖关系

```
Frontend/HAL ──► HLE Services ──► MMU & Bridge ──► Unicorn Engine
     │                │                │
     │                │                └── 内存分区表 / 函数表 / 重入栈
     │                └── 定时器 / 网络状态机 / 图形 / 字体 / 音频
     └── Web Canvas / Web Audio / Web Worker / VFS
```

依赖方向严格单向：上层调用下层，下层不反向依赖上层。桥接层是唯一同时接触 Unicorn 与 HLE Services 的模块，是系统的核心枢纽。工程上对应 pnpm workspace 的 `core` 包（见第 10 节）。

---

## 10. 工程结构与 pnpm workspace 管理

仓库采用 **pnpm workspace monorepo** 组织（参考 `game-emulator-j2me-js` 的工程实践；决策记录见 [ADR-0001](./adr/0001-web-only-host.md)、[ADR-0002](./adr/0002-pnpm-workspace-packages.md)），
所有层拆分为独立的 TypeScript 包，严格单向依赖，并由 layering 测试连同 `package.json` 一起断言。

### 10.1 目录与包结构

```text
apps/
  web/                    @gausszhou/mrp-web    浏览器宿主（Vue 3 + Vite + TS + Canvas/Web Audio）
packages/
  pal/                    @gausszhou/mrp-pal    平台端口接口（零依赖，仅接口）
  unicorn/                @gausszhou/mrp-unicorn CPU 后端：Unicorn Wasm 封装与指令执行
  core/                   @gausszhou/mrp-core 虚拟内存布局、ABI 桥接、模块加载、重入调度
  runtime/                @gausszhou/mrp-runtime HLE 服务：图形/定时器/网络/字体/音频语义
  mrp/                    @gausszhou/mrp    平台装配与对外门面（MRP 会话、设备档案）
scripts/                  构建、验收、基准与检查脚本
docs/                     架构设计、ADR（架构决策记录）
tests/                    跨包集成测试
tests/e2e/                端到端脚本（Node / Web 宿主 / 本地真实样本）
```

依赖方向：

```text
runtime ──▶ core ──┬─▶ unicorn
                   └─▶ pal
mrp ──▶ { runtime, core, pal }
apps/web ──▶ mrp

pal / unicorn ──▶ （零依赖）
```

硬边界（与第 10 节模块依赖方向一致）：

- `pal` 只有接口，零依赖；不包含 DOM 或任何浏览器 API。
- `unicorn` 只封装 CPU 执行与内存读写原语，不理解 MRP 语义、不依赖 `pal`。
- `core` 是唯一同时接触 Unicorn 与 HLE 的枢纽，负责地址空间规划、跳板分发表、重入保护；
  不依赖具体宿主。
- `runtime` 只依赖 `core` 与 `pal`，实现 HLE 服务语义；同样不依赖 DOM。
- `mrp` 负责装配各层并暴露稳定的会话 API，向下逐级再导出所需类型。
- 只有 `apps/web` 依赖浏览器 API（Canvas、Web Audio、Web Worker、OPFS/IndexedDB）。

### 10.2 workspace 约定

- 根目录 `package.json`：`private: true`、`type: module`，版本统一写在 `pnpm-workspace.yaml` 的 `catalog:` 中，各包用 `"catalog:"` 引用，避免版本漂移。
- `pnpm-workspace.yaml`：`packages: [apps/*, packages/*]`。
- 共享 `tsconfig.base.json` 开启 `strict`、`noUnusedLocals`、`noUnusedParameters`、`verbatimModuleSyntax`、`erasableSyntaxOnly`；每个包有 `tsconfig.json`（typecheck）与 `tsconfig.build.json`（产物构建）。
- ESM 源码，内部相对导入带 `.ts` 后缀；测试用 Vitest（Node 环境），位于 `packages/*/test/**/*.test.ts` 与 `apps/*/test/**/*.test.ts`。
- 根脚本统一入口：`pnpm dev`（`apps/web`）、`pnpm build`、`pnpm typecheck`、`pnpm test`、`pnpm preview`；单包操作使用 `pnpm --filter <包名> ...`。
- 开发服务器端口避开 `game-emulator-j2me-js` 使用的 1648。
- 依赖守卫测试（`packages/core/test/layering.test.ts` 或独立 `tests/layering.test.ts`）检查各包 `package.json` 的依赖与源码导入，防止跨层反向依赖。

---

## 11. 后续扩展方向

- **插件机制**：若需允许闭源插件，需谨慎设计隔离边界（GPLv2 下的灰色地带，建议咨询法律意见）。

---

*本文档为架构设计基线，具体实现细节（跳板区分发代码、哨兵重入代码、VFS 解析器、定时器调度器）见各模块设计文档。*
