# 宿主范围：仅支持 Web 浏览器

## Status

accepted

## 背景

MRP 模拟器最初的设计目标是覆盖桌面、移动端与 Web 等多种宿主平台，前端层因此列举了 SDL2、Web Canvas、Android Surface 等多个后端。实际落地阶段需要收敛平台范围，集中工程资源，并确定唯一需要维护的宿主运行时形态。

## 决策

本项目**仅支持 Web 宿主（现代浏览器）**，明确不支持 iOS、Android 等原生移动端平台，也不提供 SDL2 等桌面原生前端：

- 模拟器主体通过 Emscripten 编译为 Wasm 在浏览器中运行；
- 指令执行层复用 Unicorn Engine 的 Wasm 构建；
- 宿主前端层固定为 Web Canvas、Web Audio、键盘与触摸输入、虚拟键盘、浏览器 VFS（OPFS / IndexedDB）；
- 主循环由 `requestAnimationFrame` 驱动（约 60 FPS）；
- 网络与异步 I/O 由 Web Worker 或浏览器异步能力承载，不阻塞主循环；
- 音频通过 Web Audio API 输出，使用 AudioWorklet 承载音频回调。

## 后果

- 只需维护一套 Web 前端与构建产物，不使用 SDL2；
- 内置 `NOTICE` 第三方组件清单移除 SDL2，保留 Unicorn Engine（GPLv2）、dlmalloc 等；
- 架构文档中不再保留 iOS 解释器降级、Android Surface 等扩展方向；
- 无头核心（`pal` / `unicorn` / `core` / `runtime` / `mrp`）仍保持 DOM-free 且可在 Node 中测试，浏览器 API 只允许出现在 `apps/web`。

## 被否决的备选方案

- **多宿主（SDL2 + Web + 移动端 Surface）**：需要同时维护多套输入、渲染、音频与文件系统后端，且移动端原生封装会引入 JIT 限制与额外发布流程，在项目尚无实现时即过早扩张范围。
- **仅保留 Web 但同时抽象出原生端口层**：与最终方案并不冲突，`pal` 接口仍保持宿主无关；但不再为未支持的平台编写具体适配器或保留扩展承诺。
