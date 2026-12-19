# Unicorn Wasm 后端：固定版本产物随仓库分发

## Status

accepted

## 背景

CPU 后端（`@gausszhou/mrp-unicorn`）需要执行 ARMv5TE 与 Thumb 指令，并要求：

- 在 Node 与浏览器（含 Web Worker）中加载同一份实现；
- 保持 `@gausszhou/mrp-unicorn` 零运行时依赖（[ADR-0002](./0002-pnpm-workspace-packages.md)）；
- 可固定版本、可校验来源，并满足 Unicorn Engine 与 Emscripten 封装的 GPLv2 义务；
- 不要求每个开发者在本地安装 Emscripten 才能构建或运行测试。

候选方案包括：在本仓库用 Emscripten 从 Unicorn 源码构建 Wasm；在 `package.json`
中直接依赖 npm 上的 JS 绑定；或将固定版本的预构建产物纳入仓库并配校验脚本。

## 决策

将 **Unicorn Engine 2.1.4** 的 ARM 单一架构 Emscripten 产物（来自
`@alexaltea/unicorn-js@2.1.4` 的 `dist/unicorn_arm.js`）以未修改内容、仅改扩展名为
`.cjs` 的形式随仓库分发于 `packages/unicorn/vendor/unicorn_arm.cjs`：

- 版本、SHA-256 与来源固定在 `packages/unicorn/vendor/README.md` 与 `NOTICE`；
- `scripts/fetch-unicorn-wasm.mjs` 负责从固定 URL 获取并校验 tarball 与产物哈希，
  `pnpm vendor:check` 在 CI 中只做离线校验；
- 不把 `@alexaltea/unicorn-js` 写入任何 `package.json` 的运行时依赖，`mrp-unicorn` 维持零依赖；
- 许可证合规：项目整体 GPLv2，`NOTICE` 列明 Unicorn 与 unicorn.js 的来源、版本与对应源码获取方式；
- 该 Emscripten 产物为单线程构建，**不支持 `uc_emu_start` 的 timeout 参数**
  （会触发 `qemu_thread_create: Not supported`），因此指令中断只使用指令数预算；
  墙钟时间片由上层按预算分片调用实现。

## 后果

- 仓库增加约 818 KB 的单一产物；升级 Unicorn 需按 ADR 流程更新产物、哈希、vendor 文档、`NOTICE` 与测试；
- Node 与浏览器使用完全相同的内嵌 Wasm 字节码，无需在网络环境下载额外二进制；
- Vite 构建时该产物内 Node 专用分支的 `node:fs` 会被外部化并给出提示，但浏览器分支不会执行到它；
- 上游产物内嵌了 Node 分支，若未来需要更小的浏览器产物或修复上游缺陷，可在保留本 ADR 后果说明的前提下转为自建 Emscripten 产物并新增 ADR；
- 商业与安全边界仍由上层保证：本包只提供执行、寄存器与内存原语，不解释 MRP 语义。

## 被否决的备选方案

- **直接依赖 `@alexaltea/unicorn-js` npm 包**：会把外部依赖引入零依赖的 `mrp-unicorn`，破坏 ADR-0002 的依赖边界，且需要额外约束版本与校验。
- **每次构建从 Unicorn 源码自建 Emscripten 产物**：需要 Emscripten/CMake 工具链与较长的构建时间，离线与非专业环境不可复现；版本漂移风险高。
- **使用全架构 `unicorn.js` 构建**：体积约为 ARM 单架构的数倍，而本项目只需要 ARM / Thumb。
