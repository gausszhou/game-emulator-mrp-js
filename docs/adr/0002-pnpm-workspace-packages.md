# 工程组织：pnpm workspace 分包

## Status

accepted

## 背景

MRP 模拟器的四层架构（CPU 仿真内核 / 虚拟内存与 ABI 桥接 / HLE 运行时服务 / Web 宿主）需要清晰的工程边界。若把所有代码放进单个包，容易产生跨层反向依赖、浏览器 API 泄漏进核心、以及难以独立测试的耦合问题。

参考同仓库生态中的 `game-emulator-j2me-js` 的 monorepo 实践，需要确定包拆分、依赖方向与 workspace 约定。

## 决策

仓库采用 **pnpm workspace** 管理，根目录 `pnpm-workspace.yaml` 包含 `apps/*` 与 `packages/*`，拆分为以下包：

| 包 | 路径 | 职责 |
|---|---|---|
| `@gausszhou/mrp-pal` | `packages/pal` | 平台端口接口（屏幕、音频、存储、时钟、输入等），**零依赖**，仅接口 |
| `@gausszhou/mrp-unicorn` | `packages/unicorn` | CPU 后端：Unicorn Wasm 封装与指令执行，**零依赖**，不理解 MRP 语义 |
| `@gausszhou/mrp-core` | `packages/core` | 虚拟内存布局、ABI 桥接、跳板分发表、重入保护、模块加载 |
| `@gausszhou/mrp-runtime` | `packages/runtime` | HLE 服务：图形、定时器、异步网络状态机、字体、音频语义 |
| `@gausszhou/mrp` | `packages/mrp` | 平台装配与对外门面（MRP 会话、设备档案） |
| `@gausszhou/mrp-web` | `apps/web` | 浏览器宿主（Vue 3 + Vite + TypeScript + Canvas / Web Audio） |

依赖方向严格单向：

```text
runtime ──▶ core ──┬─▶ unicorn
                   └─▶ pal
mrp ──▶ { runtime, core, pal }
apps/web ──▶ mrp

pal / unicorn ──▶ （零依赖）
```

硬边界：

- `pal`、`unicorn` 零依赖；`pal` 不含 DOM 或浏览器 API；
- `core` 是唯一同时接触 Unicorn 与 HLE 的枢纽，不依赖具体宿主；
- `runtime` 只依赖 `core` 与 `pal`，保持 DOM-free；
- `mrp` 负责装配并对下层逐级再导出；
- 只有 `apps/web` 可以使用浏览器 API；
- 依赖方向由 layering 测试连同各包 `package.json` 一起断言，防止跨层反向依赖。

workspace 约定：

- 根 `package.json` 为 `private: true`、`type: module`，根脚本统一提供 `dev` / `build` / `typecheck` / `test` / `preview`；
- 共享依赖版本集中在 `pnpm-workspace.yaml` 的 `catalog:`，各包以 `"catalog:"` 引用，避免版本漂移；
- 共享 `tsconfig.base.json` 开启 `strict`、`noUnusedLocals`、`noUnusedParameters`、`verbatimModuleSyntax`、`erasableSyntaxOnly`；各包区分 `tsconfig.json`（typecheck）与 `tsconfig.build.json`（构建）；
- ESM 源码，内部相对导入带 `.ts` 后缀；Vitest（Node 环境）测试位于 `packages/*/test/**/*.test.ts` 与 `apps/*/test/**/*.test.ts`；
- 单包操作使用 `pnpm --filter <包名> ...`；开发服务器端口避开 `game-emulator-j2me-js` 使用的 1648。

## 后果

- 各层可独立测试：`pal` / `unicorn` / `core` / `runtime` / `mrp` 可在 Node 中运行，无需浏览器；
- HLE 与 ABI 桥接的边界由包依赖强制约束，而不是仅靠文档约定；
- 构建、类型检查与测试按 workspace 递归执行，新增包必须同步更新 layering 测试；
- 需要维护 workspace catalog 与 lockfile，并确保 `pnpm install --frozen-lockfile` 可在 CI 中复现。

## 被否决的备选方案

- **单包仓库**：实现简单，但无法在工具层面阻止核心层依赖 DOM 或下层反向依赖上层，也不利于按层拆分测试与产物。
- **按四层机械地每层一个包**：会把 `core` 与 `unicorn` 绑在一起，或把宿主专用渲染挤进 HLE 层；按职责把 CPU 后端与桥接层拆开更符合「`core` 是唯一枢纽」的边界。
- **npm / yarn workspaces**：可行，但与生态内 `game-emulator-j2me-js` 已采用的 pnpm catalog 与脚本约定不一致。
