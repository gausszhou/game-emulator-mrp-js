# 真实 `.ext` 150 槽 ABI 运行时与 Lua 会话接入

> 后续修订：真实图形 / 输入槽与 Web 显存 / 输入桥接已由 [ADR-0014](./0014-real-ext-graphics-input-bridge.md)
> 接入；本文中“真实绘制 / 输入 / 音频槽多为占位、Web 仍看到空闲帧缓冲”的表述代表
> 当时边界，音频 / 网络 / Lua C API 内部表等缺口仍沿用本文记录。
> 真实扩展的 host / 扩展双堆 arena、平台内存、私有加载器 cacheSync 装载与故障
> 现场保留已由 [ADR-0022](./0022-real-ext-platform-memory-and-private-loader.md) 修订。
> 会话层保留空闲合成 `AbiBridge` / `MrpRuntime` 作为真实显存呈现镜像的过渡决定
> 已由 [ADR-0023](./0023-session-backend-unification.md) 修订（Lua 路径不再创建空闲合成 runtime）。

## Status

accepted（修订 ADR-0011 / ADR-0012 中「真实样本仍被 `UNSUPPORTED_START_MR` 阻塞」的现状说明）

## 背景

[ADR-0012](./0012-mythroad-lua50-runtime.md) 决定把 Mythroad Lua 5.0 运行时与真实
`.ext` ABI 和合成 `AbiBridge` 隔离，并让 `MrpSession` 在存在 `start.mr` 且无
`main.bin` / `main.ext` 时走 Lua 路径；当时真实 `.ext` 的 ARM 执行桥与会话接入尚未
实现，`pnpm e2e:real` 在 `MrpSession.create` 阶段以 `UNSUPPORTED_START_MR`（exit 3）
阻塞。

本地真实样本 `植物大战僵尸.mrp` 的启动链路进一步确认了真实固件契约：

- `start.mr` 通过 `_strCom(800)` / `_strCom(801)` 加载 `mrc_loader.ext`，再由
  `mrc_loader` 的 helper 读取 `cfunction.ext`（`_mr_readFile`）并调用
  `cfunction.ext` 的 code 0；
- `cfunction.ext` 在外层 pack 内再解析一个 `$` ram 文件，以 `"abc"` 条目做 MRC
  self-test；条目的数据是原始 gzip 压缩的 `game.ext`，解压后由同一个 code 0 加载并
  调用 `game.ext` 的 ARM 入口；
- 真实 `.ext` 期望 150 槽函数表（`0x0001_0000`）、独立桩区、`_mr_c_internal_table`
  的宿全局变量、`md5_state_t`（88 字节）、`$` ram 文件格式与同步 gzip；它还会在
  文件缓冲区尾部写 MRC 内存管理元数据、并把缓冲区尾部内部指针交回 `mr_free`；
- 真实 `.ext` 在解码 gzip 时处于 Guest 的同步调用栈内，现有 `core/gzip.ts` 只有
  `DecompressionStream` 异步接口，不能直接复用。

## 决策

1. **独立 `RealExtRuntime`**（`packages/mrp/src/realExt.ts`）：
   - 使用独立 Unicorn 实例与内存布局，不复用合成 33 槽 `AbiBridge`；
   - 表位于 `0x0001_0000`，函数槽指向独立桩区，代码钩子按桩地址分派；数据槽在
     guest 内存中分配变量 / 数组，表项保存这些地址；
   - `.ext` 镜像从代码区分配，加载时写入 `image+0 = table`，调用入口 `+8`，由
     `_mr_c_function_new` 把 P 写回 `image+4`；host → `.ext` 调用遵循 R0=P、R1=code、
     R2=input、R3=len、R9=ER_RW 与栈上的输出指针 / 长度指针；
   - 零页不映射、所有 guest 访存检查范围、单次 guest 调用设指令预算；未实现槽抛
     `RealExtUnsupportedSlotError`。

2. **真实固件全局与槽**：
   - 初始化 `_mr_c_internal_table` 的数据项：`mr_m0_files`、`vm_state` 占位、`mr_state =
     MR_STATE_RUN`、`bi`、`mr_timer_*`、`mr_gzInBuf` / `mr_gzOutBuf`、
     `LG_gzinptr` / `LG_gzoutcnt`、`mr_sms_cfg_need_save`；Lua C API 函数项暂留 0；
   - 实现基础槽（内存、字符串 / 内存操作、`_mr_c_function_new`、printf、定时器、
     时间 / 用户信息、文件 API、`mr_exit`、`mr_getScreenInfo`、`_mr_getCharBitmap`、
     除 / 取模等）；
   - 实现 MD5 槽 113 / 114 / 115：上下文严格使用 guest 的 88 字节 `md5_state_t`
     布局（`count[2]` + `abcd[4]` + `buf[64]`），算法为 RFC 1321 的独立 TypeScript
     实现（`packages/mrp/src/md5.ts`），不复制第三方 C 实现。

3. **同步 ram 文件与 gzip**：
   - 槽 125 的 host 实现识别当前 `pack_filename` 以 `$` 开头，读取数据槽 104 / 105
     的 ram 文件，按 `$` 分支格式查找条目；条目带 gzip 魔数时用
     `packages/mrp/src/syncGzip.ts` 在同步调用内解压；
   - `syncGzip` 是纯 TypeScript 的 gzip/deflate 解码器（存储块、固定 / 动态 Huffman、
     CRC32 与 ISIZE 校验、输出上限），不依赖 `node:zlib` 或异步浏览器流；
   - `MrpPackage.rawBytes()` 提供原始 `.mrp` 字节，供真实扩展通过 `mr_open` 重新读取
     包文件。

4. **受控兼容措施（仅真实 ABI 运行时，不改合成桥）**：
   - ram 文件解压缓冲区额外保留 0x2000 字节 padding：MRC 装载器会在缓冲区尾部写
     内存管理元数据；
   - 仅 `$` ram 文件读取把返回文件指针写到 `filelen+4`：PvZ `cfunction.ext` 的 MRC
     装载器不会把 `_mr_readFile` 的返回指针回填到自己的文件缓冲区输出变量。普通 pack
     读取不写第二个字；`mrc_loader.ext` 把 `filelen` 放在一个 8 字节堆对象的后半部，
     全局写入 `filelen+4` 会越界破坏该对象，因此只能限定在 ram 文件路径；
   - guest `mr_free` 对非法 / 内部指针采取忽略策略：MRC 收尾会释放缓冲区尾部等内部
     指针，严格校验的 host 分配器会中断 Guest；参考固件的 `mr_free` 同样不校验分配
     起点。该策略只影响真实 ABI；合成 `AbiBridge` 仍保持严格校验。

5. **`MrpSession` 双路径**：
   - 存在 `start.mr` 且无 `main.bin` / `main.ext` 时创建 `LuaSessionBackend`
     （`packages/mrp/src/lua/sessionBackend.ts`）：`createLuaVm` + `MythroadFirmware` +
     `RealExtRuntime`，并让真实运行时同时实现 `MythroadExtensionBridge` 与
     `MythroadPointerStore`；
   - 两条路径共享 `start()` / `step()` / `pause()` / `resume()` / `stop()` /
     `dispose()` / 预算 / 故障报告；Lua 路径 `step()` 轮询 Lua 固件定时器与真实扩展
     定时器（返回 `firmwareTimerFired` / `extensionTimerFired`），`pause()` / `resume()`
     平移两条定时器；
   - 新增 `MrpSession.modules` 与 `diagnostics().lua`；真实槽调用按槽号映射为
     `ApiCallRecord` 并进入既有 `ApiTracer`；`exitCode` 在 Lua 路径退出时为 0；
   - 为保持现有 `session.bridge` / `session.runtime` / Web `framebuffer` 接口，
     Lua 模式仍创建一个空闲的合成 `AbiBridge` / `MrpRuntime`；真实显存、输入与音频
     尚未桥接到该空闲 runtime。这是阶段性过渡实现，后续需改为共享显存 / 事件后端。

6. **真实样本 E2E**：`pnpm e2e:real` 用 16ms 步进的可控时钟驱动 40ms 扩展定时器；
   验证 PvZ `start.mr` 93 条 Lua 指令、2 次扩展加载、120 帧、46 次扩展 helper 调用、
   扩展定时器保持运行；退出码 0 表示启动 / 帧循环成功，不代表画面已渲染。PvZ 打印的
   `mrc_verifyMrpCertificate_V1 ... errorcode = 25` 来自样本自身的证书校验失败后按
   Normal MODE 继续，是已知警告。

## 后果

- PvZ `start.mr` 可经 `MrpSession` 的 Lua 路径启动并步进 120 帧；真实 `.ext` 的 150 槽
  ABI 执行、`$` ram 文件与同步 gzip、MD5、定时器、内存 / 字符串 / 文件基础槽已经
  可运行；`pnpm e2e:real` 由 exit 3 变为 exit 0；
- 仍**未**满足阶段 8 的「真实样本进入可交互画面」验收：真实 ABI 的绘制 / 输入 / 音频 /
  网络槽多为占位（例如 `mr_drawBitmap` 与 118–129 图形槽不写真实显存），真实扩展的
  绘图不会进入会话 framebuffer；`_mr_c_internal_table` 的 Lua C API 函数项仍为空；
  其他真实固件槽未实现时仍会抛 `UNSUPPORTED_SLOT`；`mrc_verifyMrpCertificate_V1` 的
  certificate 校验未实现；
- Lua 模式创建两个 Unicorn 实例（空闲合成实例 + 真实实例），且 Web / Worker 仍看到
  合成空闲 framebuffer；真实显存与输入桥接、图形槽实现是下一步工作；
- 新增单元测试 `syncGzip` / `md5` / `realExt` / `sessionLua`；`realExt` 测试用自造极小
  ARM `.ext` 覆盖加载、调用、内部表、ram 文件 gzip 与 `filelen+4` 行为，不依赖商业
  样本；真实样本 E2E 仍只使用 `.tmp/`，CI 不依赖。

## 被否决的备选方案

- **复用合成 `AbiBridge` 的 33 槽跳板执行真实 `.ext`**：真实 `.ext` 期望 150 槽、R9 与
  `_mr_c_internal_table` 等真实固件语义，会破坏既有合成 ABI 契约与测试；
- **把 ram 文件的 gzip 解压改成 async**：Guest 的 `_mr_readFile` 是同步调用，无法在
  ARM 调用栈中等待 `DecompressionStream`；
- **对所有 `_mr_readFile` 调用都写 `filelen+4`**：`mrc_loader.ext` 的 `filelen` 位于
  8 字节堆对象中，写第二个字会越界；只在 ram 文件 self-test 路径兼容；
- **继续用严格 host 分配器处理 guest `mr_free`**：MRC 释放尾部 / 内部指针会直接让
  PvZ 的 code 0 失败；忽略无效释放更接近参考固件的宽松行为，且真实运行时仍有地址
  空间与预算保护；
- **现在就把真实 ABI 图形槽接入 Web 并宣称阶段 8 完成**：真实绘制 / 输入 / 音频槽、
  内部表 Lua C API 与证书校验仍未实现，e2e 目前只能证明启动和帧循环，不能证明可交互
  画面。
