# 架构决策记录（ADR）

一条决策一个文件，先写 ADR 再改代码。已被取代的结论保留原文，在文首注明被哪一条修订。

| 编号 | 决策 | 状态 |
|---|---|---|
| [ADR-0001](./0001-web-only-host.md) | 宿主范围：仅支持 Web 浏览器，不支持 iOS / Android 原生平台 | 接受 |
| [ADR-0002](./0002-pnpm-workspace-packages.md) | 工程组织：pnpm workspace，按 pal / unicorn / core / runtime / mrp / web 分包 | 接受 |
| [ADR-0003](./0003-vendored-unicorn-wasm.md) | CPU 后端：固定版本 Unicorn 2.1.4 ARM 单架构 Wasm 产物随仓库分发 | 接受 |
| [ADR-0004](./0004-mrp-package-and-ext-abi.md) | MRP 包解析、合成 `.ext` 模块加载约定与 VFS 存储解耦 | 接受 |
| [ADR-0005](./0005-unicorn-wasm-fault-and-budget.md) | Unicorn Wasm 访存异常缺陷规避：基本块粒度指令预算、无全局代码钩子、映射清零 | 接受 |
| [ADR-0006](./0006-session-loop-and-input-events.md) | 会话主循环：六步帧顺序、输入事件映射、FrameScheduler 端口与故障报告 | 接受 |
| [ADR-0007](./0007-web-host-canvas-worker.md) | Web 宿主：Worker 会话协议与帧像素转移、Canvas 呈现、输入映射、样本库与 Pages 部署 | 接受 |
| [ADR-0008](./0008-async-network-and-web-audio.md) | 异步网络事件与错误码、浏览器 WebSocket 驱动、Web Audio / AudioWorklet 输出与离线降级 | 接受 |
| [ADR-0009](./0009-real-sample-compatibility-and-baseline.md) | 真实样本是 start.mr Lua 字节码的发现、黑盒 API 追踪器、性能基线与显存回写优化 | 接受 |
| [ADR-0010](./0010-release-engineering-and-safety-guards.md) | 契约 / golden / 畸形输入 / 许可证头测试、gzip 输出上限、NOTICE 与 CI/Pages 发布护栏 | 接受 |
| [ADR-0011](./0011-duplicate-entries-and-pvz-e2e.md) | 重复条目名后项覆盖、PvZ 真实样本发现与 `pnpm e2e:real` 端到端检查 | 接受 |
| [ADR-0012](./0012-mythroad-lua50-runtime.md) | Mythroad Lua 5.0 字节码运行时、整数语义、安全预算与真实 ABI 隔离 | 接受 |
| [ADR-0013](./0013-real-ext-abi-runtime.md) | 真实 `.ext` 150 槽 ABI 运行时、同步 ram 文件 / gzip、Lua 会话接入与兼容边界 | 接受 |
| [ADR-0014](./0014-real-ext-graphics-input-bridge.md) | 真实 `.ext` 图形 / 输入槽接入、真实显存到 Web 帧缓冲的桥接与浏览器字形提供者 | 接受 |
| [ADR-0015](./0015-real-ext-paths-and-vfs-saves.md) | 真实 `.ext` 路径语义、会话 VFS 与存档持久化 | 接受 |
| [ADR-0016](./0016-startup-budget-and-real-ext-slot-table.md) | 启动预算 / 帧预算分离、真实扩展槽表补齐与多真实样本加载验证 | 接受 |
| [ADR-0017](./0017-feature-phone-os-mode.md) | Web 宿主仿功能机 OS 模式：桌面、应用列表、软键菜单与输入路由 | 接受 |
| [ADR-0018](./0018-feature-phone-mode-default.md) | 功能机系统模式默认开启与直接模式切换、真实样本加载验收 | 接受 |
| [ADR-0019](./0019-online-app-store.md) | 功能机系统模式在线应用商店：预置目录与在线安装流程 | 接受 |
| [ADR-0020](./0020-real-ext-fake-network-and-pointer-reclaim.md) | 真实扩展网络槽假装成功与字符串指针区回收 | 接受 |
| [ADR-0021](./0021-feature-phone-home-toolbar-settings.md) | 功能机主页、工具栏顺序与设置面板完善 | 接受 |
| [ADR-0022](./0022-real-ext-platform-memory-and-private-loader.md) | 真实扩展平台内存、私有加载器 cacheSync 装载、堆 arena 隔离与故障现场保留 | 接受 |
| [ADR-0023](./0023-session-backend-unification.md) | 会话后端统一：移除 Lua 路径空闲合成 runtime，显存与事件归活动后端 | 接受 |
| [ADR-0024](./0024-os-canvas-renderer.md) | OS 界面改用 zrender Canvas 渲染（apps/web 内快照/布局/渲染器分层，不搬包） | 接受 |
| [ADR-0025](./0025-web-host-sandbox-storage-persistence.md) | Web 宿主 SandboxStorage 持久化适配器（内存缓存 + 异步落盘） | 接受 |
| [ADR-0026](./0026-real-ext-audio-shake-port.md) | 真实 `.ext` 音频 / 震动端口（核心同步转发 + Web 整段播放） | 接受 |
| [ADR-0027](./0027-host-side-smf-midi-synthesis.md) | 宿主侧 SMF / MIDI 合成（真实 `.ext` 音乐从「明确失败」改为「可播放」） | 接受 |

## 写作约定

- 文件名：`NNNN-短横线英文.md`，编号递增，不复用；
- 结构：背景、决策、后果（含被否决的备选方案）；
- 代码与测试必须能指向具体 ADR；修改既有决策时新增 ADR，而不是原地重写历史。
