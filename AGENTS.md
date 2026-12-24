# AGENTS.md

本文件写给在此仓库工作的编码代理。动手前先读 [README.md](./README.md)、[DESIGN_ARCH.md](./DESIGN_ARCH.md)、[ROADMAP.md](./ROADMAP.md) 与 [docs/adr/README.md](./docs/adr/README.md)。

## 项目概览

用 TypeScript 实现的 Mythroad Runtime Platform（MRP）模拟器，仅支持 Web 宿主（浏览器），pnpm workspace 管理。

**当前状态：阶段 0–7 与 9 已完成，阶段 8 部分完成**：workspace 六包骨架、CI、Unicorn 2.1.4 ARM 单架构 Wasm（vendored）、CPU 后端封装、`core` 的虚拟内存 / 双向 ABI 桥接 / 重入队列、`.mrp` 包解析 / VFS / `.ext` 模块加载、`runtime` 的 HLE 服务与 `MrpRuntime`、`MrpSession` 主循环、Vue Web 宿主（Canvas / 输入 / 样本库 / Web Worker 会话 / 诊断 / Pages 部署）、异步网络事件与 Web Audio / AudioWorklet 输出、黑盒 API 追踪器、性能基线与显存回写优化，以及契约 / golden / 许可证头 / 畸形输入测试、CI 与 Pages 部署、`NOTICE` 与扩展边界文档已落地；真实商业样本的 `start.mr` 为 Mythroad Lua 5.0 字节码，已实现 chunk 解析 / Lua VM / 基础标准库 / 固件 API 层（ADR-0012）；真实 `.ext` 150 槽 ABI、`MrpSession` Lua 路径、真实图形 / 输入槽、真实显存到 Web 帧缓冲的桥接与浏览器字形提供者已接入（ADR-0013 / ADR-0014），`pnpm e2e:real` 可启动 PvZ `start.mr`、显示主菜单并响应输入；真实 `.ext` 音频 / 震动槽 55–58 已接通（ADR-0026），真实样本的 MIDI(0) 音乐已由宿主侧 SMF 合成器渲染播出（ADR-0027），网络槽、内部表 Lua C API 函数项与证书校验等尚未完成（见 [COMPATIBILITY.md](./COMPATIBILITY.md)）。

## 必读文档与决策

- 架构基线：`DESIGN_ARCH.md`
- 路线图与验收：`ROADMAP.md`（阶段 0–7 与 9 已完成，阶段 8 部分完成）
- 兼容性现状：`COMPATIBILITY.md`（真实样本只放在 `.tmp/`，不提交）
- 后续扩展评估：`docs/EXTENSIONS.md`（闭源插件隔离边界、API 覆盖优先级）
- 已接受决策：
  - [ADR-0001](docs/adr/0001-web-only-host.md)：仅支持 Web 浏览器，不支持 iOS / Android / SDL2 桌面
  - [ADR-0002](docs/adr/0002-pnpm-workspace-packages.md)：pnpm workspace 六包分包与依赖方向
  - [ADR-0003](docs/adr/0003-vendored-unicorn-wasm.md)：固定版本 Unicorn 2.1.4 ARM 单架构 Wasm 产物随仓库分发
  - [ADR-0004](docs/adr/0004-mrp-package-and-ext-abi.md)：MRP 包解析、合成 `.ext` 模块加载约定与 VFS 存储解耦
  - [ADR-0005](docs/adr/0005-unicorn-wasm-fault-and-budget.md)：基本块粒度指令预算、无全局代码钩子与映射清零（规避 Unicorn Wasm 访存异常缺陷）
  - [ADR-0006](docs/adr/0006-session-loop-and-input-events.md)：会话主循环六步帧顺序、输入事件映射、FrameScheduler 端口与故障报告
  - [ADR-0007](docs/adr/0007-web-host-canvas-worker.md)：Web 宿主：Worker 会话协议与帧像素转移、Canvas 呈现、输入映射、样本库与 Pages 部署
  - [ADR-0008](docs/adr/0008-async-network-and-web-audio.md)：异步网络事件与错误码、浏览器 WebSocket 驱动、Web Audio / AudioWorklet 输出与离线降级
  - [ADR-0009](docs/adr/0009-real-sample-compatibility-and-baseline.md)：真实样本 start.mr Lua 字节码发现、黑盒 API 追踪器、性能基线与显存回写优化
  - [ADR-0010](docs/adr/0010-release-engineering-and-safety-guards.md)：契约 / golden / 畸形输入 / 许可证头测试、gzip 输出上限、NOTICE 与 CI / Pages 发布护栏
  - [ADR-0011](docs/adr/0011-duplicate-entries-and-pvz-e2e.md)：重复条目名后项覆盖、PvZ 真实样本发现与 e2e:real 端到端检查
  - [ADR-0012](docs/adr/0012-mythroad-lua50-runtime.md)：Mythroad Lua 5.0 字节码运行时、整数语义、安全预算与真实 ABI 隔离
  - [ADR-0013](docs/adr/0013-real-ext-abi-runtime.md)：真实 `.ext` 150 槽 ABI 运行时、同步 ram 文件 / gzip、Lua 会话接入与兼容边界
  - [ADR-0014](docs/adr/0014-real-ext-graphics-input-bridge.md)：真实 `.ext` 图形 / 输入槽、真实显存到 Web 帧缓冲的桥接与浏览器字形提供者
  - [ADR-0015](docs/adr/0015-real-ext-paths-and-vfs-saves.md)：真实 `.ext` 路径语义、会话 VFS 与存档持久化
  - [ADR-0016](docs/adr/0016-startup-budget-and-real-ext-slot-table.md)：启动预算 / 帧预算分离、真实扩展槽表补齐与多真实样本加载验证
  - [ADR-0017](docs/adr/0017-feature-phone-os-mode.md)：Web 宿主仿功能机 OS 模式：桌面、应用列表、软键菜单与输入路由
  - [ADR-0018](docs/adr/0018-feature-phone-mode-default.md)：功能机系统模式默认开启、直接模式切换与真实样本加载验收
  - [ADR-0019](docs/adr/0019-online-app-store.md)：功能机系统模式在线应用商店：预置目录与在线安装流程
  - [ADR-0020](docs/adr/0020-real-ext-fake-network-and-pointer-reclaim.md)：真实扩展网络槽假装成功与字符串指针区回收
  - [ADR-0021](docs/adr/0021-feature-phone-home-toolbar-settings.md)：功能机主页、工具栏顺序与设置面板完善
  - [ADR-0022](docs/adr/0022-real-ext-platform-memory-and-private-loader.md)：真实扩展平台内存、私有加载器 cacheSync 装载、堆 arena 隔离与故障现场保留
  - [ADR-0023](docs/adr/0023-session-backend-unification.md)：会话执行后端统一、移除 Lua 路径空闲合成 runtime、显存与事件归活动后端
  - [ADR-0024](docs/adr/0024-os-canvas-renderer.md)：OS 界面改用 zrender Canvas 渲染（搬骨架，不搬包）
  - [ADR-0025](docs/adr/0025-web-host-sandbox-storage-persistence.md)：Web 宿主 SandboxStorage 持久化适配器（内存缓存 + 异步落盘）
  - [ADR-0026](docs/adr/0026-real-ext-audio-shake-port.md)：真实 `.ext` 音频 / 震动端口（核心同步转发 + Web 整段播放）
  - [ADR-0027](docs/adr/0027-host-side-smf-midi-synthesis.md)：宿主侧 SMF / MIDI 合成（真实 `.ext` 音乐从「明确失败」改为「可播放」）
- 修改既有架构决策时**新增 ADR**并更新 `docs/adr/README.md`，不要原地重写历史 ADR；同步更新 `DESIGN_ARCH.md` 对应段落。

## 硬边界

- **仅 Web**：只有 `apps/web` 可以使用浏览器 API（DOM、Canvas、Web Audio、Web Worker、OPFS / IndexedDB）。核心包（`pal` / `unicorn` / `core` / `runtime` / `mrp`）保持 DOM-free，可在 Node 中实例化与测试。
- **分包与依赖方向**（由 layering 测试连同 `package.json` 断言）：

```text
runtime ──▶ core ──┬─▶ unicorn
                   └─▶ pal
mrp ──▶ { runtime, core, pal }
apps/web ──▶ mrp

pal / unicorn ──▶ （零依赖）
```

- `pal` 只有平台端口接口，零依赖；`unicorn` 只封装 Unicorn Wasm 执行与内存原语，不理解 MRP 语义。
- `core` 是唯一同时接触 Unicorn 与 HLE 的枢纽，不依赖具体宿主。
- `runtime` 只依赖 `core` 与 `pal`。
- `mrp` 负责装配并向下逐级再导出所需类型。
- 不允许跨层反向依赖；新增依赖前先确认符合上述方向，必要时先写 ADR。

- **安全边界**：`.mrp` / `.ext` 视为不可信输入，不 `eval` / `new Function`，不执行宿主原生代码；零页不映射；校验返回 PC / LR 落在合法代码段；Guest 执行与 Host → Guest 重入设指令预算，防止死循环卡住页面。
- **重入纪律**：同一时刻只允许一层 Host → Guest 重入，其余事件排队；不要在绘制或回调执行中途嵌套触发 Guest。

## 工程约定

- 根 `package.json`：`private: true`、`type: module`；版本统一写在 `pnpm-workspace.yaml` 的 `catalog:`，包内用 `"catalog:"` 引用，不要写死版本；非必要不改 `pnpm-lock.yaml`。
- ESM + TypeScript：内部相对导入必须带 `.ts` 后缀；类型导入用 `import type`（`verbatimModuleSyntax`）；不要留下未使用 import / 变量 / 参数（`noUnusedLocals` / `noUnusedParameters` 会失败）。
- `tsconfig.base.json` 开启 `strict`、`erasableSyntaxOnly`；每个包区分 `tsconfig.json`（typecheck）与 `tsconfig.build.json`（构建）。
- 源码与文档注释以中文为主；导出 API 清晰，尽量少用 `any`。
- 测试用 Vitest（Node 环境），位于 `packages/*/test/**/*.test.ts` 与 `apps/*/test/**/*.test.ts`；跨包 / 浏览器端到端脚本位于 `tests/e2e/`（见其 README）；修复缺陷补回归测试。
- 测试使用自造 ARM 程序 / 合成 `.mrp` 样本与 golden；真实商业 MRP 只放在 `.tmp/`（已 gitignore），不得提交，也不要让测试依赖本地真实样本。
- 开发服务器端口固定为 `7859`（避开 `game-emulator-j2me-js` 使用的 1648）。

## 常用命令

```bash
pnpm install --frozen-lockfile
pnpm vendor:check
pnpm synthetic:mrp
pnpm inspect:mrp tests/fixtures/synthetic.mrp
pnpm demo:mrp
pnpm bench:mrp
pnpm typecheck
pnpm test
pnpm e2e          # tests/e2e 端到端脚本（默认先构建）
pnpm e2e:node     # 仅 Node 端到端（无需浏览器）
pnpm e2e:web      # 仅 Web 宿主端到端（需要 Chrome）
pnpm build
pnpm build:pages
pnpm trace:mrp tests/fixtures/bench.mrp --frames 5
pnpm profile:mrp tests/fixtures/bench.mrp --frames 200
pnpm lua:mrp .tmp/roms/植物大战僵尸.mrp   # Lua 5.0 / 固件层运行 start.mr（模拟 .ext 桥）
pnpm e2e:real     # 本地真实样本（.tmp/roms/，不提交）端到端检查（Lua + 真实 .ext ABI）
pnpm e2e:real --frames 120 --press 112 --post-frames 360   # 追加软键输入与真实显存变化检查
pnpm dev          # apps/web
pnpm preview
```

单包/单测：

```bash
pnpm --filter @gausszhou/mrp-core typecheck
pnpm vitest run packages/core/test/xxx.test.ts
```

## 文档与提交

- 行为 / 兼容性变化同步更新 `README.md`、`DESIGN_ARCH.md`、`ROADMAP.md` 与对应包 README；路线图条目只有在验收通过后才能勾选。
- 提交信息沿用中文 Conventional Commits 风格，例如 `feat(core): ...`、`fix(runtime): ...`、`docs: ...`。
- 不要提交 `.tmp/`、`dist/`、`node_modules/` 或本地生成的样本与产物。
- 许可证为 GPLv2：源文件需包含 GPLv2 声明块与版权信息；新增第三方组件需同步维护 `NOTICE`。
