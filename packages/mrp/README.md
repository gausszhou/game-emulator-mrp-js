# @gausszhou/mrp

MRP 模拟器的 **平台装配与对外门面**：在 `@gausszhou/mrp-core`、
`@gausszhou/mrp-runtime`、`@gausszhou/mrp-pal` 之上提供 `MrpSession`
（主循环、帧步进、输入、暂停 / 恢复与诊断），并逐层再导出所需类型。
本包保持 DOM-free。

```ts
import { MrpSession, createRafScheduler } from "@gausszhou/mrp";

const session = await MrpSession.create({
  packageBytes,                     // 或已解析的 package
  clock: hostClock,                 // pal Clock，可选
  audio: webAudioSink,              // pal AudioSink，可选
  font,                             // BitmapFont / GlyphResolver，可选
  inputSource: domInputSource,      // pal InputSource，可选
  networkPoller: () => pollNetwork(), // 每帧网络轮询，可选
  scheduler: createRafScheduler(window), // 浏览器宿主注入 rAF
  frameInstructionBudget: 8_000_000,
  startupInstructionBudget: 64_000_000,
});

session.start();                    // 运行主程序初始化
session.startDriving((frame) => {
  // frame.dirtyRegion → 把显存提交到 Canvas；frame.fault 报告故障位置
});
// 或手动逐帧：const frame = session.step(nowMs);
```

## 会话状态与生命周期

```text
ready ──start()──▶ running ──pause()──▶ paused
                    │  ▲                  │
                    │  └─────resume()─────┘
                    ├──step()（单帧）
                    ├──stop() / mr_exit ──▶ stopped
                    └──预算耗尽 / Guest 异常 / 内部错误 ──▶ faulted
```

| API | 说明 |
|---|---|
| `MrpSession.create(options)` | 装配桥接器 / 运行时 / 加载器；按主程序格式选择合成 ARM 路径或 Lua + 真实 `.ext` ABI 路径（后者执行 `start.mr`，真实扩展由 ABI 运行时加载）；返回 `ready` |
| `start()` | 运行主程序初始化（受 `startupInstructionBudget` 限制，默认 64,000,000）；`mr_exit` / `Exit` → `stopped`，异常 / 超预算 → `faulted`（记录 `fault`）；Lua 路径同时启动真实 `.ext` 定时器，进入帧循环后恢复 `frameInstructionBudget` |
| `step(now?)` | 推进一帧（仅 `running`）；`now` 缺省取 `Clock.now()`；Lua 路径轮询 Lua 固件与真实扩展定时器，并在帧结果中给出 `firmwareTimerFired` / `extensionTimerFired` |
| `pause()` / `resume()` | 暂停时记录时钟；恢复时把未触发定时器与上一帧时刻整体平移暂停时长 |
| `startDriving(cb?)` / `stopDriving()` | 通过 `FrameScheduler` 逐帧 `step()`；故障 / 离开 `running` 时自动停止 |
| `stop()` | 取消防驱动、清空定时器与待派发输入，进入 `stopped`（幂等） |
| `enqueueInput(...events)` | 把输入事件排入下一帧（先于 `InputSource.poll()` 派发） |
| `diagnostics()` | 状态、帧号、退出码、最近 API 调用、堆泄漏、定时器数、Socket、寄存器快照、疑似调用栈（合成路径）、故障、`modules`；Lua 路径额外提供 `lua`（VM 指令数、真实扩展加载 / 调用 / 定时器统计与扩展输出） |
| `modules`（getter） | 当前主程序与扩展模块列表；合成路径来自加载器，Lua 路径为主程序 `start.mr` 与包内 `.ext` |
| `framebuffer`（getter） | 当前活动后端的呈现帧缓冲（`VgaFrameBuffer`）；合成路径绑定 AbiBridge CPU，Lua 路径绑定真实 `.ext` CPU，Web 宿主从这里取帧 |
| `vfs`（getter） | 当前会话共享的 `VirtualFileSystem`；两条路径使用同一实例 |
| `dispose()` | 释放活动后端（运行时 / 桥接器 / 真实 `.ext` CPU，幂等） |

`bridge` / `runtime` / `loader` 仅表示合成 ARM 路径内部对象；Lua / 真实 ABI 路径不创建
空闲合成 `AbiBridge` / `MrpRuntime` / `MrpModuleLoader`（见
[ADR-0023](../../docs/adr/0023-session-backend-unification.md)），访问这些 getter 会抛出
说明性错误。

每帧固定顺序（合成 ARM 路径，详见 [ADR-0006](../../docs/adr/0006-session-loop-and-input-events.md)）：

1. 到期定时器回调（`runtime.pollTimers(now, { instructionBudget })`）
2. 网络轮询（宿主 `networkPoller()`）并派发网络事件回调
3. 输入事件（`enqueueInput` 队列 → `InputSource.poll()`，经 `runtime.dispatchEvent` 调 Guest 回调）
4. 重入排队事件（每帧至多 `maxEventsPerFrame`，默认 256）
5. 显存提交（`framebuffer.flush()` + `takeCommittedRegion()` → `frame.dirtyRegion`）
6. 音频刷新（`runtime.flushAudio()` → `frame.audioBytes`）

Lua / 真实 ABI 路径沿用相同的生命周期与帧计数，但由 `LuaSessionBackend` 执行：
`step()` 轮询 Lua 固件定时器与真实扩展定时器（PvZ 的 40ms 游戏循环由后者驱动），并把
输入事件映射为 Mythroad 事件派发给真实扩展；真实图形槽写入 `FRAMEBUFFER_START` 后，
`step()` / `start()` 会把脏区同步到绑定 `RealExtRuntime.cpu` 的唯一会话帧缓冲
`session.framebuffer`，因此 `frame.dirtyRegion` 与 Web / Worker 帧像素来自真实显存，
且每个 Lua 会话不再额外创建空闲合成 runtime（[ADR-0023](../../docs/adr/0023-session-backend-unification.md)）。
音频 / 震动槽 55–58 已由 [ADR-0026](../../docs/adr/0026-real-ext-audio-shake-port.md)
接通（经 `extAudio` 端口转发给宿主）；MIDI 载荷的合成在宿主侧完成
（[ADR-0027](../../docs/adr/0027-host-side-smf-midi-synthesis.md)），核心包不参与。
网络槽与 `_mr_c_internal_table` 的 Lua C API
仍待补。传入带 `SandboxStorage`
的 `vfs` 时，真实文件槽与 Lua 文件库共用它并写穿持久化，因此存档可跨会话保留；省略时
使用仅本次会话有效的内存 VFS。

## 输入事件映射

`MRP_INPUT_EVENT`：`KEY_DOWN=1`、`KEY_UP=2`、`POINTER_DOWN=3`、`POINTER_UP=4`、
`POINTER_MOVE=5`。键盘事件 `R1 = code`、`R2 = 0`；指针事件 `R1 = x`、`R2 = y`。
`encodeInputEvent(event)` 可直接得到 `{ eventCode, p1, p2 }`。

网络事件回调使用 `MRP_NETWORK_EVENT = 6`：`R0 = 6`、`R1 = socketId`、
`R2 = NETWORK_EVENT_KIND`（1=CONNECTED、2=DATA、3=DISCONNECTED、4=ERROR）。
回调内可调用 `mr_getSocketState` / `mr_getSocketError` / `mr_recv` 查询状态并读取
数据；`MrpFrameResult.networkEvents` 列出本帧派发的事件。无网络事件的帧不会等待
I/O（事件队列空时立即继续）。

## 故障与诊断

`SessionFault` 包含 `kind`（`guest-fault` / `budget` / `internal`）、`message`、
`codeName`、`pc`、`mode?` 与 `RegisterSnapshot`。主程序或回调中的死循环在指令
预算内被中断后，会话进入 `faulted`，帧结果 `frame.fault` 与 `session.fault`
给出中断位置，`diagnostics()` 可输出最近 API 调用与完整寄存器快照。

## Mythroad Lua 5.0 与真实 `.ext` ABI

`packages/mrp/src/lua/` 提供纯 TypeScript 的 Lua 5.0 字节码运行时（不经过
Unicorn，保持 DOM-free，Node / 浏览器共用，见
[ADR-0012](../../docs/adr/0012-mythroad-lua50-runtime.md)）；真实 `.ext` 由
`RealExtRuntime` 在独立 Unicorn 实例中执行（见
[ADR-0013](../../docs/adr/0013-real-ext-abi-runtime.md)）。

```ts
import { MythroadFirmware, RealExtRuntime, createLuaVm } from "@gausszhou/mrp";

const realExt = await RealExtRuntime.create({
  filesystem: { read: (name) => preloadedEntries.get(name) },
  packFilename: "app.mrp",
  clock: () => clock.now(),
});
const vm = createLuaVm({ instructionBudget: 1_000_000 }); // 已安装基础标准库
const firmware = new MythroadFirmware(vm, {
  filesystem: { read: (name) => preloadedEntries.get(name) },
  extensions: realExt,   // _strCom(800/801) → 真实 150 槽 ABI
  pointerStore: realExt, // string.subV / _strCom 指针令牌
  clock: () => clock.now(),
}).install();
const results = vm.execute(startMrBytes); // 执行 .mrp 中解压出的 start.mr
```

- `parseLuaChunk` / `decodeLuaInstruction` 解析 `\x1bMRP`（Lua 5.0.2 魔改）字节码与
  指令（RK 常量按 `MAXSTACK=250` 判定）；`LuaBudgetError` 不可被 Lua `pcall` 捕获，
  调用深度默认上限 200；
- `MythroadFirmware` 安装 `_com` / `_strCom` / `GetSysInfo` / `_t` / `_gc` /
  `_error` / `Exit`、`TimerStart` / `TimerStop`、`file`、绘制全局与
  `string.subV` / `string.pack` / `string.unpack`；字符串指针、绘制记录与文件句柄
  有上限，文件句柄当前以 table 近似真实 userdata；
- `RealExtRuntime` 实现真实固件 150 槽表（`0x0001_0000`）、独立桩区与
  `_mr_c_internal_table` 数据项、基础内存 / 字符串 / 文件槽、`_mr_c_function_new`、
  定时器、MD5（113–115）与 `_mr_readFile` 的 `$` ram 文件路径；`syncGzip.ts` 提供
  Guest 同步调用内的纯 TS gzip / deflate 解码，`md5.ts` 使用 88 字节 `md5_state_t`；
  图形槽 29 / 30 / 118–124 / 128 / 129 与真实显存脏区、输入事件派发已实现；
  文件槽按当前工作目录（`mr_platEx(1204)` 的 `Y` / `Z` / `X` / `A` / `B` / `C`）
  解析为相对 VFS 路径，`..` 不得逃出盘根；
- `MrpSession` 在存在 `start.mr` 且无 `main.bin` / `main.ext` 时创建
  `LuaSessionBackend`，装配 Lua VM、`MythroadFirmware` 与 `RealExtRuntime`，并共享
  生命周期 / 预算 / 故障 / 退出 / 诊断语义；真实文件槽与 Lua 文件库共用会话
  `VirtualFileSystem`（读优先 VFS、回退只读包内条目，写 / 删除可经 `SandboxStorage`
  写穿），配置持久化存储即可跨会话保留存档（[ADR-0015](../../docs/adr/0015-real-ext-paths-and-vfs-saves.md)）；
  `pnpm e2e:real` 可启动 PvZ `start.mr` 并步进 120 帧；
- 启动阶段使用独立预算 `startupInstructionBudget`（默认 64,000,000），进入帧循环后
  恢复为 `frameInstructionBudget`（默认 8,000,000）；真实扩展预算耗尽同样报告为
  `budget` 故障（[ADR-0016](../../docs/adr/0016-startup-budget-and-real-ext-slot-table.md)）。
  真实 150 槽表已按参考固件更正 51–90 名称并登记网络 / 菜单等占位槽，`pnpm e2e:real`
  可加载并运行四个本地真实样本（PvZ、反恐特警2、超级魂斗罗、幻想三国）；
- 真实扩展内存与平台兼容（[ADR-0022](../../docs/adr/0022-real-ext-platform-memory-and-private-loader.md)）：
  堆区分为 host arena（6 MiB）与扩展 MRC 内存管理器 arena（2 MiB）互不重叠；
  映射每实例独立、零初始化的 `0x4000_0000` 平台内存 2 MiB；`mr_platEx(1305)` 返回
  盘符容量；slot 125 记录最近读到的 `MRPGCMAP` 镜像，slot 131 code 9（cacheSync）在
  目标记录头已存在且正文为空时补齐 `+8` 之后的镜像；故障报告保留恢复寄存器前的现场。
  本地样本 `490111_240x320_sanguo.mrp` 可启动并持续运行；
- 兼容注意：ram 文件解压缓冲区预留尾部 padding；仅 `$` ram 文件路径把返回指针写到
  `filelen+4`；真实 `mr_free` 对缓冲区内部指针的释放采取忽略策略。这些措施不影响
  合成 `AbiBridge`；详见 ADR-0013；
- 真实 `.ext` 的绘制 / 输入 / 音频震动已接入（音频震动经 `RealExtAudioPort` 端口转发，
  见 [ADR-0026](../../docs/adr/0026-real-ext-audio-shake-port.md)）；网络 / 短信 / 拨号槽在离线环境假装成功（81–90
  返回成功 / 伪句柄，见 [ADR-0020](../../docs/adr/0020-real-ext-fake-network-and-pointer-reclaim.md)），
  真实网络能力仍未实现、宿主对话框 / 菜单等 UI 槽（69–77 为占位）、
  `mr_transbitmapDraw` / `mr_drawRegion`（槽 147 / 148）与
  `_mr_c_internal_table` 的 Lua C API 函数项仍待补。
  字符串 / 文件指针区按 guest `mr_free` 回收并与 guest 堆同上限，避免长流程中误报
  `guest 字符串指针区超出上限`。
  `pnpm e2e:real --press 112 --post-frames 360` 可验证 PvZ 从软键确认到主菜单的真实脏帧
  输出；无 `glyphProvider` 的 Node 环境在没有包内 `system/gb16.uc2` 时仍不显示文字；
- `pnpm lua:mrp <file.mrp>` 仍使用模拟 `.ext` 桥运行 Lua / 固件层（需先 `pnpm build`）。

## API 黑盒追踪与性能基线

- `diagnostics().apiTrace` 与常驻的 `session.tracer`（`ApiTracer`）聚合调用统计：
  每个已知 API 的调用次数 / 失败次数 / 最近返回值或错误；缺失跳板调用按
  `(index, address)` 统计 `trampoline[index]` 调用次数与首末序号；失败类别按
  `(name, error)` 统计；聚合表有界（未知 API 256、失败类别 64），溢出计入
  `droppedRecords`。`tracer.report()` / `tracer.format()` 可输出可读报告；
- CLI：`pnpm trace:mrp <file.mrp> [--frames N] [--budget N] [--json]`（需先 `pnpm build`）；
- `summarizeTimings(samples)` 提供最近秩百分位统计；`pnpm profile:mrp <file.mrp>`
  测量每帧 `step`、`framebuffer.flush`、内存与追踪摘要（基准样本
  `tests/fixtures/bench.mrp`）；
- 测试：`packages/mrp/test/apiTracer.test.ts`、`performance.test.ts`、
  `session.test.ts`（未注册跳板 33 → `UNKNOWN_API` 并记录缺失 API）；
- Lua / 真实 ABI 路径把真实 150 槽调用按槽号映射为 `ApiCallRecord`（已登记
  `mr_malloc`、`mr_readFile`、`DrawRect` 等名称）并送入同一 `ApiTracer`，未登记槽按
  未知 API 统计；相关测试见 `realExt.test.ts` 与 `sessionLua.test.ts`。

限额选项：`frameInstructionBudget`（默认 8,000,000，按基本块粒度保守中断，见
ADR-0005 / ADR-0016）、`startupInstructionBudget`（默认 64,000,000，仅启动阶段，
进入帧循环后恢复帧预算）、`maxEventsPerFrame`（默认 256）、`diagnosticsLimit`
（默认 50）。
真实 ABI 相关选项：`extGlyphProvider` 可按 Unicode 提供 8x16 / 16x16 的 1bpp 字形，
用于包内没有 `system/gb16.uc2` 时绘制文字（Web Worker 用 `OffscreenCanvas` 注入）；
`extAudio` 可注入 `RealExtAudioPort`，把真实音频 / 震动槽 55–58 转给宿主播放
（不注入时槽仍返回成功但不出声，见 [ADR-0026](../../docs/adr/0026-real-ext-audio-shake-port.md)）。

## 脚本

```bash
pnpm --filter @gausszhou/mrp typecheck
pnpm vitest run packages/mrp/test/
```

## 许可证

GPLv2。
