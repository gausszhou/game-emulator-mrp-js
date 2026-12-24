# MRP Emulator (TypeScript / Web)

面向现代浏览器的 **Mythroad Runtime Platform（MRP）模拟器**设计仓库：让早期功能机上的 `.mrp` 应用在 Web 平台上运行。

设计核心不是"仿真硬件"，而是**虚拟内存管理 + 双向 ABI 桥接 + Mythroad 运行时重构**：指令执行复用 Unicorn Engine 的 Wasm 构建，模拟器主体通过 Emscripten 编译为 Wasm 在浏览器中运行。

> **当前状态：阶段 0–7 与 9 已完成，阶段 8 部分完成。** workspace 六包骨架、CI、Unicorn 2.1.4 ARM
> 单架构 Wasm（随仓库分发，见 [ADR-0003](./docs/adr/0003-vendored-unicorn-wasm.md)）、
> CPU 后端封装、`core` 的虚拟内存 / 双向 ABI 桥接 / 重入队列、`.mrp` 包解析 /
> gzip / VFS / `.ext` 模块加载（[ADR-0004](./docs/adr/0004-mrp-package-and-ext-abi.md)）、
> `runtime` 的 HLE 服务与 `MrpRuntime` 装配（[ADR-0005](./docs/adr/0005-unicorn-wasm-fault-and-budget.md)），
> `MrpSession` 主循环 / 帧步进 / 暂停恢复 / 输入事件 / 故障诊断
> （[ADR-0006](./docs/adr/0006-session-loop-and-input-events.md)），以及 Vue Web 宿主
> （Canvas 呈现、键盘 / 指针 / 仿功能机实体按键、OPFS / IndexedDB 样本库、Web Worker 会话与
> 帧像素转移、[ADR-0007](./docs/adr/0007-web-host-canvas-worker.md)），以及异步网络
> 事件 / WebSocket 驱动与 Web Audio + AudioWorklet 音频输出
> （[ADR-0008](./docs/adr/0008-async-network-and-web-audio.md)），以及黑盒 API 追踪器、
> 性能基线、显存回写优化与真实样本兼容性调查（[ADR-0009](./docs/adr/0009-real-sample-compatibility-and-baseline.md)、
> [COMPATIBILITY.md](./COMPATIBILITY.md)），以及阶段 9 的契约 / golden / 许可证头 /
> 畸形输入测试、CI 与 GitHub Pages 部署、`NOTICE` 与扩展边界文档
> （[ADR-0010](./docs/adr/0010-release-engineering-and-safety-guards.md)、
> [docs/EXTENSIONS.md](./docs/EXTENSIONS.md)）已落地；真实商业样本使用 `start.mr` Lua
> 字节码，已实现 Mythroad Lua 5.0 字节码解析、VM、基础标准库与固件 API 层
> （[ADR-0012](./docs/adr/0012-mythroad-lua50-runtime.md)）。真实 `.ext` 的 150 槽 ABI
> 运行时（含 `$` ram 文件同步 gzip、MD5、定时器与文件 / 内存 / 字符串基础槽）、
> `MrpSession` 的 Lua 路径以及真实图形 / 输入槽、真实显存到 Web 帧缓冲的桥接与浏览器
> 字形提供者已接入（[ADR-0013](./docs/adr/0013-real-ext-abi-runtime.md)、
> [ADR-0014](./docs/adr/0014-real-ext-graphics-input-bridge.md)）；真实文件槽按
> `mr_platEx(1204)` 工作目录解析并接入会话 VFS，PvZ 存档写入与跨 VFS 读取已有小范围
> 验证（[ADR-0015](./docs/adr/0015-real-ext-paths-and-vfs-saves.md)），Web 宿主已接入
> 持久化 `SandboxStorage`（按包 SHA-256 命名空间、OPFS→IndexedDB→内存，见
> [ADR-0025](./docs/adr/0025-web-host-sandbox-storage-persistence.md)），刷新页面后
> 同一 `.mrp` 的存档可保留。`pnpm e2e:real` 可启动
> PvZ `start.mr`、显示真实画面并响应软键 / 指针输入；追加 `--press 112 --post-frames 360`
> 可复现“提示确认 → 加载 → 主菜单”的交互与真实脏帧输出。启动预算拆分与真实 150 槽表
> 补齐后，PvZ、反恐特警2、超级魂斗罗、幻想三国四个本地真实样本均已加载运行
> （[ADR-0016](./docs/adr/0016-startup-budget-and-real-ext-slot-table.md)）；追加的本地样本
> `490111_240x320_sanguo.mrp` 在补齐 `mr_platEx(1305)`、平台内存、host / 扩展双堆 arena
> 与私有加载器 cacheSync 装载后可启动并持续运行（[ADR-0022](./docs/adr/0022-real-ext-platform-memory-and-private-loader.md)）；
> 会话执行后端已按 [ADR-0023](./docs/adr/0023-session-backend-unification.md) 统一，Lua 路径不再创建空闲合成 runtime 且只保留一个 Unicorn 实例；真实 `.ext` 音频 / 震动槽 55–58 已按 [ADR-0026](./docs/adr/0026-real-ext-audio-shake-port.md) 接通（整段 WAV / MP3 / PCM 播放与 `navigator.vibrate`），真实样本下发的 MIDI 由宿主侧 SMF 解析与离线合成渲染后播出（[ADR-0027](./docs/adr/0027-host-side-smf-midi-synthesis.md)），真实网络能力、宿主 UI 槽、内部表 Lua C API 与证书校验等仍未补齐；阶段 8 保持部分完成，
> 验收缺口见 [ROADMAP.md](./ROADMAP.md) 与
> [COMPATIBILITY.md](./COMPATIBILITY.md)。
>
> - 仅支持 Web 宿主，**不支持 iOS / Android 原生平台**，也不提供 SDL2 桌面前端（[ADR-0001](./docs/adr/0001-web-only-host.md)）
> - 工程采用 pnpm workspace 分包管理（[ADR-0002](./docs/adr/0002-pnpm-workspace-packages.md)）

## 文档导航

| 文档 | 内容 |
|---|---|
| [DESIGN_ARCH.md](./DESIGN_ARCH.md) | 架构设计基线：四层结构、虚拟内存布局、双向 ABI 桥接、HLE 服务、包加载、工程结构 |
| [ROADMAP.md](./ROADMAP.md) | 开发路线图：阶段 0–9、里程碑、测试与验收、风险 |
| [docs/adr/README.md](./docs/adr/README.md) | 架构决策记录（ADR）索引与写作约定 |
| [LICENSE](./LICENSE) | GPLv2 许可证全文 |

## 架构总览

```text
+-------------------------------------------------------------------+
|  4. 宿主前端层 (Web Frontend / HAL)                                |
|     Web Canvas / Web Audio / 键盘与触摸输入 / 虚拟键盘 / VFS       |
+-------------------------------------------------------------------+
|  3. Mythroad 运行时服务层 (HLE Services)                          |
|     图形绘制(RGB565) | 定时器调度 | 异步网络状态机 | 字体 | 音频   |
+-------------------------------------------------------------------+
|  2. 虚拟内存与 ABI 桥接层 (MMU & Bridge - 核心枢纽)                 |
|     内存分区映射 | 伪造函数表(Jump Table) | 回调重入栈帧管理        |
+-------------------------------------------------------------------+
|  1. CPU 仿真内核层 (CPU Backend)                                   |
|     Unicorn Engine (Wasm 构建, ARMv5TE + Thumb 模式)               |
+-------------------------------------------------------------------+
```

- **Guest → Host**：跳板区为每个系统函数分配唯一地址，通过 `UC_HOOK_CODE` 拦截并按 AAPCS 解码参数，结果写回 R0。
- **CPU 后端**：当前固定 **Unicorn Engine 2.1.4** 的 ARM 单架构产物
  （`packages/unicorn/vendor`），指令中断使用指令数预算；API 与注意事项见
  [packages/unicorn/README.md](./packages/unicorn/README.md)。
- **虚拟内存与 ABI 桥接**：`packages/core` 提供 `AbiBridge`（函数签名注册、AAPCS
  参数解码、跳板分发、重入保护与事件队列、`GuestFaultError` 寄存器快照）；详见
  [packages/core/README.md](./packages/core/README.md)。
- **HLE 运行时服务**：`packages/runtime` 提供堆分配、RGB565 帧缓冲绘制、定时器队列、
  宿主注入位图字体、音频环形缓冲与网络状态机，并由 `MrpRuntime` 注册全部合成 HLE API；
  API 列表与语义见 [packages/runtime/README.md](./packages/runtime/README.md)。
- **会话主循环**：`packages/mrp` 的 `MrpSession` 提供启动 / 暂停 / 恢复 / 停止 /
  帧步进、输入事件映射、`FrameScheduler` 驱动与运行诊断；按主程序格式选择合成 ARM
  路径或 Lua + 真实 `.ext` ABI 路径（start.mr），两条路径共享生命周期、预算、退出、
  定时器与诊断语义；详见 [packages/mrp/README.md](./packages/mrp/README.md) 与
  [ADR-0013](./docs/adr/0013-real-ext-abi-runtime.md)。
- **Web 宿主**：`apps/web` 是 Vue 3 + Vite 界面，模拟器运行在 Web Worker 中；默认只
  显示居中的仿功能机手机外壳（软键、方向键、数字键盘、侧边电源 / 音量键与长按连发）
  和顶部图标工具栏，默认进入功能机手机主页（左软键 / OK 进入应用列表、右软键进入应用
  商店，见 [ADR-0017](./docs/adr/0017-feature-phone-os-mode.md)、
  [ADR-0018](./docs/adr/0018-feature-phone-mode-default.md)、
  [ADR-0021](./docs/adr/0021-feature-phone-home-toolbar-settings.md) 与
  [ADR-0024](./docs/adr/0024-os-canvas-renderer.md)），可切换为直接
  模式；应用商店预置五个在线 `.mrp`（[ADR-0019](./docs/adr/0019-online-app-store.md)），
  不提供侧边栏 / 抽屉，设置面板参考 J2ME 宿主补齐运行、画面、按键与调试选项；Canvas
  负责 RGB565→RGBA 上屏、缩放 / 截图，样本库按 OPFS → IndexedDB → 内存降级并可在
  应用列表管理，Guest 存档经持久化沙盒存储按包命名空间落盘、刷新可恢复
  （[ADR-0025](./docs/adr/0025-web-host-sandbox-storage-persistence.md)），另带可选的 vConsole 调试面板；网络
  通过 WebSocket 异步驱动并触发 Guest 网络事件回调，音频通过 Web Audio + AudioWorklet
  播放并处理欠载 / 上溢，真实 `.ext` 的整段声音（WAV / MP3 / PCM）与震动另走独立
  通道（[ADR-0026](./docs/adr/0026-real-ext-audio-shake-port.md)），真实样本下发的
  MIDI 由宿主侧 SMF 合成器渲染后播放
  （[ADR-0027](./docs/adr/0027-host-side-smf-midi-synthesis.md)）；详见
  [apps/web/README.md](./apps/web/README.md)。
- **Host → Guest**：保存现场、注入参数、LR 指向哨兵地址 `0x0001_FFFF`，回调返回命中哨兵即停止本轮执行；同一时刻仅允许一层重入，其余事件排队。
- **虚拟内存**：零页不映射用于捕获空指针；代码与 `.ext` 区 RWX；独立 RGB565 显存区；堆区与向下增长栈区。
- **主循环**：由 `requestAnimationFrame` 驱动（约 60 FPS），处理定时器、网络、输入与显存提交。

完整细节见 [DESIGN_ARCH.md](./DESIGN_ARCH.md)。

## 包结构（pnpm workspace）

> 六个包已按 [ADR-0002](./docs/adr/0002-pnpm-workspace-packages.md) 建立骨架，各包的完整实现按 [ROADMAP.md](./ROADMAP.md) 分阶段落地。

| 包 | 路径 | 职责 |
|---|---|---|
| `@gausszhou/mrp-pal` | `packages/pal` | 平台端口接口，**零依赖**，只有接口 |
| `@gausszhou/mrp-unicorn` | `packages/unicorn` | CPU 后端：Unicorn Wasm 封装与指令执行，**零依赖** |
| `@gausszhou/mrp-core` | `packages/core` | 内核枢纽：虚拟内存布局、ABI 桥接、跳板分发表、重入保护、模块加载 |
| `@gausszhou/mrp-runtime` | `packages/runtime` | HLE 服务：图形、定时器、异步网络状态机、字体、音频语义 |
| `@gausszhou/mrp` | `packages/mrp` | 平台装配与对外门面（MRP 会话、设备档案） |
| `@gausszhou/mrp-web` | `apps/web` | 浏览器宿主：Vue 3 + Vite + TS + Canvas / Web Audio |

依赖方向严格单向：

```text
runtime ──▶ core ──┬─▶ unicorn
                   └─▶ pal
mrp ──▶ { runtime, core, pal }
apps/web ──▶ mrp

pal / unicorn ──▶ （零依赖）
```

硬边界：`pal` / `unicorn` 零依赖；`core` 以下不依赖 DOM 或浏览器 API；只有 `apps/web` 使用浏览器能力；依赖方向由 layering 测试连同 `package.json` 守卫。

## 常用命令

根脚本：

```bash
pnpm install --frozen-lockfile
pnpm dev          # 浏览器宿主开发服务器（端口 7859）
pnpm typecheck    # 所有 workspace 包
pnpm test         # Vitest（Node 环境）
pnpm e2e          # tests/e2e 端到端脚本（构建后运行 Node / Web / 本地真实样本套件）
pnpm e2e:node     # 只跑 Node 端到端套件（无需浏览器）
pnpm e2e:web      # 只跑 Web 宿主端到端套件（需要 Chrome）
pnpm build        # 各库产物 + Web 静态站点
pnpm preview      # 预览构建产物
pnpm vendor:check # 校验 vendored Unicorn Wasm 产物的 SHA-256（不联网）
pnpm synthetic:mrp  # 生成合成样本 tests/fixtures/synthetic.mrp
pnpm inspect:mrp tests/fixtures/synthetic.mrp [--json]  # 包结构诊断（需先 build）
pnpm demo:mrp     # 生成浏览器演示样本 apps/web/public/samples/hello.mrp
pnpm bench:mrp    # 生成性能基线合成样本 tests/fixtures/bench.mrp
pnpm trace:mrp tests/fixtures/bench.mrp --frames 5 --json  # API 黑盒追踪（需先 build）
pnpm profile:mrp <file.mrp> [--frames N] [--json] # 性能基线（需先 build）
pnpm lua:mrp <file.mrp> [--budget N]  # Lua 5.0 / 固件层运行 start.mr（模拟 .ext 桥，需先 build）
pnpm e2e:real     # 本地真实样本（默认 .tmp/roms/植物大战僵尸.mrp）端到端检查（Lua + 真实 .ext ABI）
pnpm e2e:real --frames 120 --press 112 --post-frames 360   # 追加输入并检查真实显存变化
pnpm build:pages  # 按 GitHub Pages 子路径构建 apps/web
```

发布与许可：`NOTICE`（Unicorn / unicorn.js / Vue 3 与 GPLv2 源文件声明规范）、
`LICENSE`（GPLv2 全文）、`.github/workflows/ci.yml`（CI）与
`.github/workflows/deploy.yml`（GitHub Pages）。后续扩展评估见
[docs/EXTENSIONS.md](./docs/EXTENSIONS.md)。

> GitHub Pages 首次部署：工作流使用 `actions/configure-pages@v5` 的
> `enablement: true` 自动尝试启用 Pages；如果仓库或组织策略禁止 API 自动启用，
> 请在 GitHub 仓库 `Settings → Pages` 将 Source 设为 **GitHub Actions**，再重新运行
> Deploy Web 工作流。

单包操作：`pnpm --filter @gausszhou/mrp-core typecheck`。

## 约定与边界

- **仅 Web**：宿主前端固定为浏览器 API；核心包保持 DOM-free，可在 Node 中测试。
- **安全**：`.mrp` / `.ext` 视为不可信输入，不 `eval`、不执行宿主原生代码；零页不映射；校验 PC / LR；设置指令预算。
- **样本**：真实商业 MRP 文件只放在 `.tmp/`（已 gitignore），不提交进仓库；测试使用自造合成样本。
- **许可证**：项目整体 GPLv2（与 Unicorn Engine 一致）；第三方组件清单见 [NOTICE](./NOTICE)。

## 许可证

本项目以 GPLv2 发布，详见 [LICENSE](./LICENSE)。运行的 MRP 应用本身是独立作品，不受 GPLv2 传染。
