# 会话执行后端统一：移除 Lua 路径的空闲合成 runtime

## Status

accepted（修订 [ADR-0013](./0013-real-ext-abi-runtime.md) / [ADR-0014](./0014-real-ext-graphics-input-bridge.md)
中“Lua 路径保留空闲合成 `AbiBridge` / `MrpRuntime` 作为显存镜像”的过渡决定）

## 背景

Lua + 真实 `.ext` ABI 路径接入后，`MrpSession` 在构造时先无条件创建合成
`AbiBridge`、`MrpRuntime` 与 `MrpModuleLoader`，再根据 `start.mr` 选择实际执行路径。
Lua 路径下这三者没有加载任何主程序，也不会执行 Guest 指令，却保留着：

- 一个每个会话额外的 Unicorn 实例（Lua 路径同时存在合成实例与 `RealExtRuntime`
  实例）；
- 一份只通过 `#syncLuaFramebuffer()` 接收真实显存复制镜像的 `runtime.framebuffer`；
- `MrpSession` 内按 `#lua !== undefined` 分叉的启动、帧步进、定时器平移、停止、
  释放与诊断逻辑；
- Web 宿主 / 脚本 / 测试被迫区分 `session.runtime.framebuffer` 与 Lua 后端的
  `takeFramebufferUpdate()`，而前者在 Lua 路径下只是一份空闲运行时的呈现镜像。

真实显存本来就是 `RealExtRuntime` 在自身 Unicorn 中维护的 `FRAMEBUFFER_START`
区域，事件派发也只需要由当前执行后端处理；继续保留空闲合成 runtime 既不参与
执行，也不承载真实显存状态。

## 决策

1. **引入统一的会话后端契约**（`packages/mrp/src/backend.ts`）：
   - 后端提供 `start()` / `step()` / `shiftTimers()` / `stop()` / `dispose()`、
     `framebuffer`、`modules`、`exited` / `exitCode`、`captureSnapshot()` 与
     `diagnostics()`；
   - 帧入口接收统一输入队列采集回调（先排入的宿主输入，再 `InputSource.poll()`），
     返回定时器、输入派发、网络事件、脏区、音频字节、扩展 / 固件定时器标志与
     会话故障；宿主只维护状态机、帧调度、输入队列与故障状态，不再按主程序类型
     分叉帧循环；
   - 故障对象保留 `SessionFault` 结构（kind / message / codeName / pc / mode /
     snapshot），由后端按自身 CPU 现场生成；输入源异常等宿主错误统一归类为
     `internal`。
2. **两个实现**：
   - `ArmSessionBackend`（`packages/mrp/src/armSessionBackend.ts`）包装合成
     `AbiBridge` / `MrpRuntime` / `MrpModuleLoader`，负责原有六步帧顺序、合成事件
     映射与堆 / 调用栈诊断；
   - `LuaSessionBackend`（`packages/mrp/src/lua/sessionBackend.ts`）包装 Lua VM /
     `MythroadFirmware` / `RealExtRuntime`，负责 Lua 固件与扩展定时器轮询、真实
     输入事件映射与真实显存同步。
   Lua 路径不再创建 `AbiBridge`、`MrpRuntime` 或 `MrpModuleLoader`，每个会话只保留
   `RealExtRuntime` 一个 Unicorn 实例。
3. **显存与事件归属单一后端**：
   - 每个会话只有一个活动显存对象，由 `MrpSession.framebuffer` 暴露（类型
     `VgaFrameBuffer`）；合成路径的 framebuffer 绑定 `AbiBridge.cpu`，Lua 路径的
     framebuffer 绑定 `RealExtRuntime.cpu` 并通过 `takeFramebufferUpdate()` 把真实
     脏区同步进 `VgaFrameBuffer`，随后 `flush()` / `takeCommittedRegion()` 产生
     帧脏区；
   - 输入事件与帧步进全部由活动后端处理：合成路径映射为合成 `MRP_INPUT_EVENT`
     并调用 `runtime.dispatchEvent`，Lua 路径映射为 Mythroad 按键 / 指针事件并调用
     `RealExtRuntime.dispatchEvent`；`InputSource` 两条路径都通过同一输入阶段采集；
   - 会话共享的 VFS 由 `MrpSession.vfs` 暴露；两条路径使用同一个 VFS 实例。
4. **兼容访问器收窄**：
   - `session.framebuffer`、`session.vfs`、`session.modules`、`session.diagnostics()`
     成为跨路径 API；
   - `session.bridge`、`session.runtime`、`session.loader` 仅表示合成 ARM 路径的
     实现；Lua 路径访问它们时抛出说明性错误，不再返回空闲合成对象；
   - Web 宿主（Worker 与本地直连）、脚本与测试改用 `session.framebuffer`，不再把
     Lua 帧像素写到合成 runtime 的镜像。

## 后果

- Lua 会话只创建一个 Unicorn 实例，显存帧缓冲直接来自真实扩展的
  `FRAMEBUFFER_START` 同步；`frame.dirtyRegion` 与 Web / Worker 像素传输路径不变；
- `MrpSession` 的生命周期与帧循环对两条执行路径统一，新增后端只需实现
  `SessionBackend` 契约；诊断字段由后端按 CPU 现场生成，合成路径的堆泄漏 / Socket /
  疑似调用栈与 Lua 路径的 `lua` 统计保持原语义；
- Lua 路径同样支持 `InputSource` 采集，并通过 `session.framebuffer` 暴露帧缓冲；
  现有 Web 宿主与脚本改用统一访问器；
- `session.bridge` / `session.runtime` / `session.loader` 的 Lua 路径访问会显式
  报错，调用方必须改用 `session.framebuffer` / `session.vfs` / `session.modules`；
- 不改变两条路径的 Guest 语义、预算、重入纪律与故障报告格式；真实音频 / 网络、
  内部表 Lua C API、槽 147 / 148 等剩余兼容缺口仍按原路线图推进。

## 被否决的备选方案

- **让 Lua 路径复用合成 `AbiBridge` 的 33 槽跳板并去掉 `RealExtRuntime`**：真实
  `.ext` 期望 150 槽、R9 与真实固件内存布局，会破坏已接受的真实 ABI 契约；
- **只把 `runtime.framebuffer` 改名为 `framebuffer`，仍保留空闲合成 runtime**：仍然
  每个 Lua 会话多创建一个 Unicorn 实例，也没有消除会话内的双路径分叉，只是隐藏了
  问题；
- **把 Lua 路径的真实显存继续逐帧复制到合成 runtime 的 framebuffer**：显存归属仍
  在两个后端之间，无法统一事件派发与故障现场；改为在 `RealExtRuntime.cpu` 上直接
  维护唯一的 `VgaFrameBuffer` 呈现镜像。
