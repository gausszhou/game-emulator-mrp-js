# Roadmap 路线图

本路线图描述 MRP（Mythroad Runtime Platform）模拟器从工程骨架到「在浏览器中运行真实功能机 MRP 应用」的分阶段目标。
每个阶段以「可自动验证的验收物」为完成标准，避免只堆代码而没有可验证成果。

> 当前进度：**阶段 0–7 与阶段 9 已完成；阶段 8 部分完成**（追踪器、兼容性文档、
> 性能基线与显存回写优化已完成；真实商业样本 `start.mr` 为 Mythroad Lua 字节码，
> 已实现 Lua 5.0 VM、基础标准库与固件 API 层（ADR-0012），并实现真实 `.ext` 150 槽
> ABI 运行时、把 Lua 路径接入 `MrpSession`（ADR-0013），并接入真实图形 / 输入槽、真实
> 显存到 Web 帧缓冲的桥接与浏览器字形提供者（ADR-0014）；`pnpm e2e:real` 可启动 PvZ
> `start.mr`、显示真实主菜单并响应软键 / 指针输入；文件槽路径与存档会话 VFS 已接入
> （ADR-0015）；启动预算与真实槽表补齐后，PvZ、反恐特警2、超级魂斗罗、幻想三国四个
> 本地真实样本均可加载运行（ADR-0016），追加样本 `490111_240x320_sanguo.mrp` 经
> 平台内存 / 私有加载器补充兼容后也可运行（ADR-0022）；会话后端已统一为 `SessionBackend`，
> Lua 路径不再创建空闲合成 runtime，显存与事件归活动后端（ADR-0023）；Web 宿主已注入持久化 `SandboxStorage` 适配器，刷新页面存档可保留（ADR-0025）；真实音频 / 震动槽 55–58 已接通（ADR-0026）；真实网络槽、宿主 UI、完整读档与内部表
> Lua C API 仍待补，阶段 8 保持部分完成，见 [COMPATIBILITY.md](./COMPATIBILITY.md)、
> ADR-0009、ADR-0013、ADR-0014、ADR-0015 与 ADR-0016）。
> 阶段 9 的测试基础设施、
> CI/Pages 发布流水线、NOTICE / GPLv2 规范、
> 畸形输入安全上限与扩展评估已完成。
> 架构基线见 [DESIGN_ARCH.md](./DESIGN_ARCH.md)，首批决策见
> [ADR-0001](docs/adr/0001-web-only-host.md)（仅支持 Web）、[ADR-0002](docs/adr/0002-pnpm-workspace-packages.md)（pnpm workspace 分包）。

工程约定参考 `game-emulator-j2me-js`：

- pnpm workspace，依赖方向严格单向，由 layering 测试连同 `package.json` 守卫；
- 核心包保持 DOM-free，可在 Node 中测试；只有 `apps/web` 接触浏览器 API；
- 每个阶段在 CI 中自动验收，不依赖人工点击；
- 架构决策写入 `docs/adr/`，修改既有决策时新增 ADR；
- 图例：`[x]` 已完成 · `[ ]` 待办 · `[~]` 进行中；优先级：**P0** 必须 · **P1** 重要 · **P2** 增强。

---

## 目标与范围

**目标**：在现代浏览器中运行早期功能机的 `.mrp` 应用（含 `.ext` 扩展模块、图形、定时器、网络与音频），
不需要安装原生程序或插件。

**范围**：

- 仅支持 Web 宿主（现代浏览器，Wasm 环境）；
- 指令执行复用 Unicorn Engine 的 Wasm 构建（ARMv5TE + Thumb）；
- 自研虚拟内存规划、双向 ABI 桥接、HLE 运行时服务、MRP 包加载；
- 前端使用 Vue 3 + Vite + TypeScript + Web Canvas / Web Audio / Web Worker，VFS 使用内存字典与 OPFS / IndexedDB。

**非目标（v1 明确不做）**：

- iOS / Android 原生应用、桌面 SDL2 前端；
- 「仿真硬件」级别的外设与芯片模拟（不模拟具体功能机 SoC、DMA、LCD 控制器）；
- DRM、运营商计费、应用商店；
- 多实例并发运行与联机；
- 未公开私有 API 的完整覆盖：优先通过调用追踪与兼容层解决高频项，不保证每个商业 MRP 都可运行；
- 闭源插件机制（GPLv2 合规问题留待后续评估）。

**安全边界**：

- `.mrp` / `.ext` 视为不可信输入：不执行原生宿主代码、不 `eval`，只通过 Unicorn 与显式桥接调用宿主实现；
- 零页不映射；返回地址与 PC 必须落在合法代码区间；
- 单次 Guest 执行与 Host → Guest 回调设置指令预算，防止死循环卡死页面；
- 网络访问仅通过浏览器异步能力，不在核心包内直接发起请求。

---

## 包结构（规划，见 ADR-0002）

| 包 | 路径 | 职责 |
|---|---|---|
| `@gausszhou/mrp-pal` | `packages/pal` | 平台端口接口：Surface、AudioSink、Storage、Clock、InputSource、NetworkSink 等。**零依赖**，仅接口 |
| `@gausszhou/mrp-unicorn` | `packages/unicorn` | CPU 后端：Unicorn Wasm 封装、寄存器/内存读写原语、代码钩子。**零依赖**，不理解 MRP 语义 |
| `@gausszhou/mrp-core` | `packages/core` | 虚拟内存布局、跳板分发表、AAPCS 参数解码、重入保护、模块加载。核心枢纽 |
| `@gausszhou/mrp-runtime` | `packages/runtime` | HLE 服务：图形、定时器、异步网络状态机、字体、音频语义 |
| `@gausszhou/mrp` | `packages/mrp` | 平台装配与门面：`MrpSession`、设备档案、逐层再导出 |
| `@gausszhou/mrp-web` | `apps/web` | 浏览器宿主：Canvas 上屏、键盘/触屏、Web Audio、IndexedDB/OPFS 文件库 |

依赖方向：

```text
runtime ──▶ core ──┬─▶ unicorn
                   └─▶ pal
mrp ──▶ { runtime, core, pal }
apps/web ──▶ mrp

pal / unicorn ──▶ （零依赖）
```

---

## 阶段 0：工程骨架（规模 S）

搭建 pnpm workspace、类型检查、测试与 CI，保证后续每层都有可落脚的边界。

- [x] **P0** `pnpm-workspace.yaml`、根 `package.json`、`pnpm-lock.yaml` 与 catalog 版本管理
- [x] **P0** `tsconfig.base.json`（strict / verbatimModuleSyntax / erasableSyntaxOnly）与各包 `tsconfig.json` / `tsconfig.build.json`
- [x] **P0** 按 ADR-0002 建立 6 个包的目录与 `package.json`，`pal` / `unicorn` 零依赖
- [x] **P0** Vitest（Node 环境）配置，根脚本 `dev` / `build` / `typecheck` / `test`
- [x] **P0** layering 测试：断言包依赖方向、`core` 以下不导入 DOM、`pal` / `unicorn` 零依赖
- [x] **P0** `apps/web` Vue 3 + Vite 最小页面（避开 j2me 的 1648 端口）
- [x] **P1** GitHub Actions CI：install / typecheck / test / build
- [x] **P1** `.gitignore` 覆盖构建产物与本地样本目录，`docs/adr/` 索引维护

**验收**：全新克隆执行 `pnpm install --frozen-lockfile && pnpm typecheck && pnpm test && pnpm build` 全绿。

---

## 阶段 1：Unicorn Wasm 与 CPU 后端（规模 M）

把现成 CPU 引擎接入 workspace，提供可重复执行的 ARMv5TE / Thumb 运行能力。

- [x] **P0** 选定 Unicorn Engine 版本与 Wasm 构建方式（Emscripten 产物或官方绑定），记录固定版本与构建脚本
- [x] **P0** `@gausszhou/mrp-unicorn`：初始化、内存映射/读写、寄存器读写、`emuStart` / `emuStop`
- [x] **P0** ARM / Thumb 模式切换（CPSR.T 位、地址最低位语义）与代码钩子注册
- [x] **P0** 指令预算：单次 `emuStart` 按指令数或时间片中断，返回可恢复状态
- [x] **P1** 构建产物纳入 CI 与许可证合规说明（GPLv2 + 源码对应义务）
- [x] **P1** Node 下的最小冒烟：运行手写 ARM/Thumb 机器码并断言寄存器结果

**验收**：Node 与浏览器中均可执行同一段 ARM/Thumb 测试代码，结果与期望寄存器一致；超预算执行可中断并恢复。

---

## 阶段 2：虚拟内存与双向 ABI 桥接（规模 XL，核心）

实现 [DESIGN_ARCH.md](./DESIGN_ARCH.md) 第 3、4 节，是后续所有功能的基础。

### 2.1 虚拟内存布局

- [x] **P0** 零页不映射，空指针访问触发可捕获异常并输出寄存器快照
- [x] **P0** 跳板区（`0x0001_0000` 起，RX）、代码与 `.ext` 区（RWX）、显存区（RW）、堆区（RW）、栈区（向下增长）
- [x] **P0** 哨兵地址 `0x0001_FFFF` 与死循环兜底指令
- [x] **P1** 内存访问越界与非法 PC 的全局守卫钩子

### 2.2 MRP 调用宿主（Guest → Host）

- [x] **P0** 跳板区按 `0x00010000 + index * 4` 生成函数指针表并注册地址区间钩子
- [x] **P0** AAPCS 参数解码：R0–R3 + 栈参数，32 位返回写回 R0
- [x] **P0** 函数签名描述表与 JS/TS 原生实现注册机制
- [x] **P0** 未知 API 的可读错误与调用日志（而非静默崩溃）
- [x] **P1** Thumb 返回地址处理（清最低位、按 LR 最低位恢复 CPSR.T）

### 2.3 宿主调用 MRP（Host → Guest）

- [x] **P0** 上下文保存/恢复与重入保护（同一时刻仅一层重入）
- [x] **P0** 参数注入、LR 设为哨兵、`emuStart` 至哨兵自动停止
- [x] **P0** 事件队列：重入期间到达的事件排队，本轮结束后再派发
- [x] **P1** 嵌套调用与异常中止后的现场清理

**验收**：合成 ARM 测试程序可完成「调用伪造系统函数 → 返回 Guest → 宿主动调 Guest 回调」闭环；参数、返回值、Thumb 模式与重入排队全部有单测。

---

## 阶段 3：MRP 包加载与 VFS（规模 L）

解析 `.mrp` 与 `.ext`，为运行提供内存镜像与虚拟文件系统。

- [x] **P0** `.mrp` 头部解析：文件大小、入口偏移、应用名、AppID、内部文件列表
- [x] **P0** 主程序代码/数据装载到代码区并设置入口 PC / SP
- [x] **P0** 内部资源读取接口与从内存流式解压 gzip 资源
- [x] **P0** VFS 路径映射（内存字典 + 宿主沙盒存储适配器）
- [x] **P0** `.ext` 模块加载：分配独立内存页、注入导出函数表指针
- [x] **P1** 模块生命周期与卸载清理，防止残留回调指针
- [x] **P1** 动态解压/自修改代码区域的写权限与重定位处理
- [x] **P1** 包结构诊断工具（只解析不执行，列出头部与文件列表）

**验收**：提供自造的合成 `.mrp` 样本（不提交商业内容），可解析并启动到入口；可加载含 `.ext` 的样本并完成一次跨模块调用。

---

## 阶段 4：HLE 核心服务（规模 XL）

实现 Mythroad 运行时系统 API 的语义层，直接落虚拟内存与 `pal` 端口。

- [x] **P0** 堆分配器：`mrc_malloc` / `mrc_free`（dlmalloc 或链式分配器）管理堆区并记录分配表
- [x] **P0** 图形绘制：RGB565 绘制调用直接写入虚拟显存区（清屏、点、线、矩形、位图、区域更新）
- [x] **P0** 定时器：维护定时器队列，按高精度单调时钟到期触发回调
- [x] **P0** 基础系统 API：字符串、内存拷贝、资源访问、事件注册、退出
- [x] **P1** 字体渲染：位图字体或预渲染字形缓存，字形数据可由宿主注入
- [x] **P1** 音频语义：播放/停止/音量等调用与宿主 `AudioSink` 对接（环形缓冲）
- [x] **P1** 异步网络状态机：`mr_connect` / `mr_recv` 等接口的 Socket 状态与环形缓冲区
- [ ] **P2** 未公开 API 的兼容垫片与参数宽容处理（按真实样本调用追踪补齐）— 留待阶段 8

**验收**：合成 MRP 测试程序可在显存区绘制出已知图案，与 golden 像素一致；定时器回调按预期顺序与时刻触发；堆分配/释放不重叠且可检测泄漏。

---

## 阶段 5：主循环与重入模型（规模 M）

把单线程协作式事件驱动接到 Web 宿主生命周期。

- [x] **P0** `MrpSession` 门面：启动、暂停、恢复、停止、单帧步进
- [x] **P0** 每帧检查定时器、轮询网络状态、采集输入事件、提交显存帧
- [x] **P0** 重入纪律实现：事件排队与单层 Host → Guest 限制
- [x] **P0** `requestAnimationFrame` 驱动与帧时间/指令预算控制
- [x] **P1** 暂停/恢复时的时钟处理（避免暂停期间定时器堆积）
- [x] **P1** 运行诊断：最近 N 条 API 调用、寄存器快照、异常报告

**验收**：无头（Node）下可运行 `MrpSession` 合成程序若干帧，断言绘制、定时器、输入回调的事件顺序；死循环样本可在预算内被中断并报告位置。

---

## 阶段 6：Web 宿主与前端（规模 L）

在浏览器中呈现模拟画面并接收输入，形成可用的 MVP。

- [x] **P0** Vue 3 + Vite 宿主：Canvas 将显存 RGB565 转为像素上屏（缩放、设备像素比处理）
- [x] **P0** 键盘与触屏实体手机按键映射为 MRP 输入事件
- [x] **P0** 文件选择与拖放 `.mrp`；本地样本库（内存 / IndexedDB / OPFS）
- [x] **P0** 运行控制：启动、暂停、重置、缩放、截图（工具条与快捷键）
- [x] **P1** 设置面板：运行模式、帧率上限、音频、缩放 / 画面平滑 / 机身位置、键盘映射 / 按键显示、FPS / vConsole（参考 J2ME 宿主补齐，移除“音频与提示”模块；[ADR-0021](docs/adr/0021-feature-phone-home-toolbar-settings.md)）
- [x] **P1** 仿功能机手机外壳：屏幕、软键 / 方向键 / 数字键盘、侧边电源与音量键、长按连发
- [x] **P1** 功能机系统模式：手机主页 / 应用列表 / 软键菜单与宿主输入路由（默认开启，可切换直接模式；[ADR-0017](docs/adr/0017-feature-phone-os-mode.md)、[ADR-0018](docs/adr/0018-feature-phone-mode-default.md)、[ADR-0021](docs/adr/0021-feature-phone-home-toolbar-settings.md)）
- [x] **P1** 功能机系统模式在线应用商店：预置五个在线 `.mrp` 目录，支持下载安装、安装状态与失败重试（[ADR-0019](docs/adr/0019-online-app-store.md)）
- [x] **P1** 错误提示与可复制诊断报告（寄存器、调用栈、最近 API 日志）
- [x] **P1** Web Worker 承载模拟器，避免阻塞 UI（含消息协议与传输帧缓冲）
- [x] **P2** 移动浏览器适配（响应式画布、安全区、禁用双击缩放）

**验收**：无商业 `.mrp` 的合成样本可在浏览器中加载、显示绘制结果、响应按键并退出；可在 GitHub Pages 部署预览。

---

## 阶段 7：网络与音频完善（规模 M）

补齐联网应用与声音输出的实际可用性。

- [x] **P0** 网络状态机接入浏览器异步 I/O（Web Worker 内保持非阻塞，数据到达触发 Guest 回调）
- [x] **P0** 音频输出接入 Web Audio API 与 AudioWorklet，处理队列下溢/上溢
- [x] **P1** 网络超时、断开、错误码与连接状态查询
- [x] **P1** 多声道/音效音量语义与宿主音频开关
- [x] **P2** 离线与无网络环境下的优雅降级与提示

**验收**：合成样本可完成一次异步数据接收回调与一段音频播放；网络阻塞不会卡住主循环。

---

## 阶段 8：真实应用兼容与性能（规模 L）

以真实 MRP 样本（放在 gitignore 的 `.tmp/` 中，不提交）驱动兼容性工作。

- [x] **P0** 内置黑盒追踪器：按 API 调用流水统计缺失/未实现接口，输出可读报告
- [~] **P1** 典型样本启动、渲染、输入、存档小范围验证（合成样本已覆盖；真实 PvZ 样本已通过 Lua + 真实 `.ext` ABI 启动、显示主菜单并响应软键 / 指针输入，`pnpm e2e:real --press 112 --post-frames 360` 有真实脏帧与扩展调用增长；真实文件槽按 `mr_platEx(1204)` 工作目录解析并接入会话 VFS，PvZ 300 字节存档写入与跨 VFS 读取已验证（ADR-0015）；反恐特警2 / 超级魂斗罗 / 幻想三国经启动预算与槽表补齐后可加载并运行 120 帧，Web 无头验收约 60 FPS（ADR-0016）；网络 / 短信 / 拨号槽在离线环境假装成功，幻想三国越过“拨号失败”进入“正在连接服务器”，字符串 / 文件指针区按 guest 释放回收并与堆同限（ADR-0020）；追加样本 `490111_240x320_sanguo.mrp` 在补齐 `mr_platEx(1305)`、平台内存、双堆 arena 与私有加载器 cacheSync 装载后可运行 3000 帧（ADR-0022）；真实震动 / 整段声音槽 55–58 已接通核心同步端口与 Web 整段播放 / `navigator.vibrate`（ADR-0026，真实样本下发的 MIDI 由宿主侧 SMF 解析 + 离线合成渲染后播出（ADR-0027），仅 AMR 明确失败；真实样本的 MIDI 已在无头 Chrome 内录制系统输出做机器验收：4 个会调 `mr_playSound` 的样本均录到音乐且与 `AudioBufferSourceNode` 时长吻合，主观音色试听与震动仍未人工确认）；真实网络、宿主 UI、完整读档与完整玩法仍待验证；见 COMPATIBILITY.md）
- [x] **P1** 兼容性文档 `COMPATIBILITY.md`：已知可用/部分可用/不可用与原因
- [x] **P1** 性能基线：每帧模拟耗时、绘制耗时、内存占用与浏览器帧率
- [x] **P2** 热点优化（钩子开销、显存提交、分配器、API 分发）

**验收**：至少一个真实样本完成启动并进入可交互画面（未依赖未公开 API 的部分），性能基线可重复测量，缺失 API 有追踪依据。

> 阶段 8 当前验收状态：追踪器、兼容性文档、性能基线与显存回写优化均已完成并可复测；
> 公开真实样本（`helloworld.mrp` / `asm.mrp` / `gamedemo_sdk_240.mrp`）的包解析正常，
> 其主程序 `start.mr` 是 Mythroad Lua 字节码；Lua 5.0 VM、基础标准库、固件 API 层
> （[ADR-0012](docs/adr/0012-mythroad-lua50-runtime.md)）以及真实 `.ext` 150 槽 ABI
> 运行时、Lua 路径会话接入（[ADR-0013](docs/adr/0013-real-ext-abi-runtime.md)）已实现。
> 用户提供的 `植物大战僵尸.mrp`（`.tmp/roms/`，不提交；112 条目 / 重复 `start.mr` /
> 4 个 ARM 扩展）现可经 `MrpSession` 启动 `start.mr`（93 条 Lua 指令）、由真实 `.ext`
> 加载 `mrc_loader.ext` / `cfunction.ext` / `game.ext`，并在 120 帧内运行 40ms 扩展
> 定时器；`pnpm e2e:real` 退出码 0。真实图形 / 输入槽与 Web 显存 / 输入桥接已经接入
> （[ADR-0014](docs/adr/0014-real-ext-graphics-input-bridge.md)），追加软键输入后 PvZ
> 可显示“我要冒泡”/ `OURPALM` / 主菜单桌面并打开存档界面，真实脏帧与扩展调用有可复现
> 增长；真实文件槽路径语义与会话 VFS 存档已接入（[ADR-0015](docs/adr/0015-real-ext-paths-and-vfs-saves.md)），
> PvZ 存档写入与跨 VFS 读取已有小范围验证；启动阶段独立预算与真实 150 槽表补齐后，
> 反恐特警2 / 超级魂斗罗 / 幻想三国与 PvZ 四个本地真实样本均可加载并步进帧，Web 无头
> 验收约 60 FPS（[ADR-0016](docs/adr/0016-startup-budget-and-real-ext-slot-table.md)）；
> 追加样本 `490111_240x320_sanguo.mrp` 在补齐 `mr_platEx(1305)`、平台内存、双堆 arena 与
> 私有加载器 cacheSync 装载后进入运行 3000 帧（[ADR-0022](docs/adr/0022-real-ext-platform-memory-and-private-loader.md)）；
> 真实震动 / 整段声音槽已接通（[ADR-0026](docs/adr/0026-real-ext-audio-shake-port.md)），
> 真实样本下发的 MIDI 由宿主侧 SMF 解析与离线合成渲染后播出
> （[ADR-0027](docs/adr/0027-host-side-smf-midi-synthesis.md)，5 个真实样本中 4 个实测
> 只调 `mr_playSound(type=0)` 且载荷为 `MThd` 标准 MIDI）；浏览器音频已用无头 Chrome
> （不加 `--mute-audio`）+ PulseAudio 录制系统输出做机器验收：4 个样本均录到音乐，
> 电平与 `AudioBufferSourceNode` 时长同 Node 侧渲染结果吻合；该验收依赖本地 Chrome /
> PulseAudio 与真实样本，未进 CI，主观音色与震动仍未人工确认；
> 真实网络槽、宿主 UI 槽、内部表 Lua C API 函数项、证书校验、完整读档与玩法尚未验收
> （详见 [COMPATIBILITY.md](./COMPATIBILITY.md)）。阶段 8 的最低“真实样本进入可交互
> 画面”有证据，但整阶段保持部分完成。

---

## 阶段 9：工程化与发布（规模 M）

- [x] **P0** 扩展单元测试、ABI 契约测试与合成样本 golden 测试
- [x] **P0** CI 流水线：install / typecheck / test / build / Pages 部署
- [x] **P1** `NOTICE` 第三方组件清单与 GPLv2 源文件声明规范
- [x] **P1** 各包 `README.md` 与 API 示例
- [x] **P1** 安全与稳定性：异常输入（畸形 `.mrp`/`.ext`）不崩溃、不越界、有上限
- [x] **P2** 后续扩展评估：闭源插件隔离边界、更多平台 API 覆盖

**验收**：CI 全绿；发布产物可在浏览器加载并运行内置合成演示，许可证与第三方声明齐全。

---

## 里程碑总览

| 里程碑 | 内容 | 对应阶段 | 规模 | 状态 |
|---|---|---|---|---|
| M0 | workspace 骨架、CI、最小 Web 页面 | 阶段 0 | S | 已完成 |
| M1 | Unicorn Wasm 后端 + 指令预算 | 阶段 1 | M | 已完成 |
| M2 | 虚拟内存 + 双向 ABI 桥接 + 重入 | 阶段 2 | XL | 已完成 |
| M3 | `.mrp` / `.ext` 加载与 VFS | 阶段 3 | L | 已完成 |
| M4 | 堆、图形、定时器、基础 API | 阶段 4 | XL | 已完成（P2 垫片待阶段 8） |
| M5 | 主循环、`MrpSession`、诊断 | 阶段 5 | M | 已完成 |
| M6 | Web 宿主可玩 MVP（Canvas + 输入 + 文件） | 阶段 6 | L | 已完成 |
| M7 | 网络状态机 + Web Audio 完整接入 | 阶段 7 | M | 已完成 |
| M8 | 真实样本兼容、追踪器、性能基线 | 阶段 8 | L | 部分完成（四个真实样本加载 / 启动 / 帧循环 / 真实画面 / 输入已可运行，存档写入接入会话 VFS；真实音频 / 震动槽已接通（ADR-0026）；网络 / 宿主 UI / 完整读档待完成） |
| M9 | 发布、文档、安全、合规收尾 | 阶段 9 | M | 已完成 |

---

## 测试与验收基础设施

### 1. 单元测试

Vitest（Node 环境）覆盖各包：内存映射、参数解码、跳板分发表、VFS 解析、定时器、分配器、状态机与前端逻辑。测试位于 `packages/*/test/**/*.test.ts` 与 `apps/*/test/**/*.test.ts`。

### 2. 合成样本与 golden

不依赖商业 MRP 文件：手写最小 ARM 程序 / 合成 `.mrp` 包，验证入口执行、ABI 往返、显存输出与事件序列；像素与事件结果作为 golden 提交进仓库，CI 只比对不联网。

### 3. 真实样本冒烟（本地）

真实 `.mrp` 放在 `.tmp/`（已 gitignore），仅用于本地验证与兼容性统计，不提交、不进入 CI 硬依赖。

### 4. 浏览器验收

使用无头浏览器验证 `apps/web` 能加载合成样本、Canvas 呈现正确像素、按键事件驱动画面变化、（阶段 7 后）音频与网络回调可达。

### 5. 性能基线

记录单帧模拟与提交耗时、指令钩子开销、内存占用峰值，作为回归对比基线。

---

## 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| Unicorn Wasm 构建/包体积与许可证合规 | 高 | 固定版本与构建脚本；保留对应源码与声明；评估按需裁剪功能 |
| `.mrp` / `.ext` 格式与重定位细节缺失公开规范 | 高 | 以黑盒追踪与真实样本逆向验证；解析器结构与格式知识分离，便于迭代 |
| 商业 MRP 使用未公开 API 或私有标志位 | 高 | 内置 API 调用日志与缺失统计；按命中率优先补兼容垫片；不承诺 100% 兼容 |
| ABI 细节（Thumb、栈对齐、结构体传参、重入）出错难排查 | 高 | 零页保护 + 返回地址校验 + 寄存器快照 + 最近调用流水；合成 ABI 契约测试 |
| 浏览器主线程卡顿 | 中 | Web Worker 承载模拟器；指令预算与帧时间片；传输帧缓冲而非频繁拷贝 |
| 内存越界或恶意输入导致宿主异常 | 中 | 零页不映射、代码/堆/栈分区、异常输入解析上限、统一异常捕获与报告 |
| 网络异步与重入破坏现场 | 中 | 单层 Host → Guest 重入 + 事件排队；核心状态机与宿主 I/O 解耦 |
| 范围蔓延到原生平台或额外外设 | 中 | ADR-0001 明确仅 Web；新增范围需先写 ADR 评估 |

---

## 参考

- 架构基线：[DESIGN_ARCH.md](./DESIGN_ARCH.md)
- 决策记录：[docs/adr/README.md](./docs/adr/README.md)
- Unicorn Engine（GPLv2）：ARM 指令执行与 Wasm 构建
- 同生态工程参考：`game-emulator-j2me-js`（pnpm workspace、layering 测试、CI 与发布约定）
