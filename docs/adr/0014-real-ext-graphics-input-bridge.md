# 真实 `.ext` 图形 / 输入桥接与 Web 字形提供者

> 后续修订：本文中 Lua 路径保留空闲合成 `AbiBridge` / `MrpRuntime` 作为真实显存
> 呈现镜像的过渡决定已由 [ADR-0023](./0023-session-backend-unification.md) 修订。

## Status

accepted（扩展 [ADR-0013](./0013-real-ext-abi-runtime.md)；真实图形 / 输入槽、真实显存到 Web
帧缓冲的桥接与浏览器字形提供者已接入）

## 背景

ADR-0013 让 `MrpSession` 可以经 Lua `start.mr` 驱动真实 `.ext` 的 150 槽 ABI，但
`mr_drawBitmap`、118–129 图形槽和输入槽大多仍是占位；Lua 模式保留的空闲合成
`AbiBridge` / `MrpRuntime` 只用于维持 `session.bridge` / `session.runtime` 与 Web
帧缓冲接口，Web 画布因此仍是空白。

真实 PvZ 样本的追踪显示：

- `start.mr` 启动后会停在“开启声音？”软键提示；按下左软键（真实输入码
  `MR_KEY_SOFTLEFT`）后，`cfunction.ext` 才继续加载 `game.ext` 的资源；
- 加载过程依次显示“我要冒泡”启动图、`OURPALM` 标志与植物大战僵尸主菜单，主菜单
  同时响应 `F1` / `F2` / OK / 指针事件，并能打开三槽存档 / 读档界面；
- 画面全部由真实扩展的 `DrawRect` / `DrawBitmap` / `DrawPoint` / `DrawText` 等槽写
  `FRAMEBUFFER_START` 得到，Web 端此前没有把这些真实显存改动交给会话 framebuffer；
- 真实 `.ext` 不携带固件的 `system/gb16.uc2`；在没有内置字库的 Web 环境中，
  `mr_getCharBitmap` 返回零位图，提示文字不可见。

## 决策

1. **在 `RealExtRuntime` 内实现真实图形槽**：
   - 槽 29 `mr_drawBitmap`、30 `mr_getCharBitmap`、118 `DispUpEx`、119 `DrawPoint`、
     120 `DrawBitmap`、121 `DrawBitmapEx`、122 `DrawRect`、123 `DrawText`、
     124 `BitmapCheck`、128 `DrawTextEx`、129 `EffSetCon`；
   - 绘制直接读写 `FRAMEBUFFER_START` 的 RGB565 显存；`DrawBitmap` 支持参考固件的
     ROP 0–9 与索引 / 旋转模式，`DrawBitmapEx` 按 `mr_bitmapDrawSt` /
     `mr_transMatrixSt` 做固定点矩阵采样，`BitmapCheck` 与 `EffSetCon` 直接读取 / 修改
     当前显存；
   - `DrawText` 同时支持 Mythroad 的 UTF-16BE Unicode 文本与 GBK 字节串；字形读取
     顺序为宿主 `glyphProvider` → 包内 `system/gb16.uc2` → 全零位图；
   - `RealSlotCallInfo.stackArgs` 提供 AAPCS 栈参数诊断，供图形槽和测试使用。

2. **真实显存更新协议**：
   - `RealExtRuntime` 维护有界脏矩形；`takeFramebufferUpdate()` 返回一次待显示的
     区域与 RGB565 像素，并清空脏标记；
   - `MrpSession` 的 Lua 路径在 `start()` 成功后和每帧输入 / 定时器派发后调用
     `#syncLuaFramebuffer()`，把更新通过 `runtime.framebuffer.blitRgb565()` 写入既有
     会话帧缓冲并 `flush()`，从而把 `frame.dirtyRegion` 原样交给 Web / Worker；
   - 暂不删除空闲合成 `AbiBridge`：它作为真实显存的呈现镜像继续提供
     `session.runtime.framebuffer`，避免改动 Web 协议与既有诊断接口。真实扩展直接写
     显存而未经绘图槽时，由 `mr_drawBitmap` / `DispUpEx` 标记整屏兜底。

3. **真实输入派发**：
   - `LuaSessionBackend.dispatchInput(event)` 把合成输入码映射为 Mythroad 按键码，
     把键盘 / 指针事件编码为真实 `mr_c_event_st`（5 个 int32：code、param0、param1、
     param2、param3）；
   - `RealExtRuntime.dispatchEvent(type, param0, param1)` 优先调用
     `_mr_TestCom(2, fn)` 注册的事件函数，否则按真实固件行为调用扩展 helper
     的 code=1 通道；返回结果回填为 `InputDispatchResult.outcome`，输入帧仍受
     单帧指令预算与重入纪律约束；
   - 浏览器键码 `F1` / `F2` / 方向键 / 数字 / `Enter` / `Escape` 等会先映射为
     `MR_KEY_*`，指针事件分别映射到 `MR_MOUSE_DOWN` / `UP` / `MOVE`。

4. **宿主字形提供者**：
   - 新增 `RealExtGlyphProvider` 选项（`MrpSession.extGlyphProvider` →
     `LuaSessionBackend` → `RealExtRuntime`），字形按 Unicode 返回 1bpp 位图；
   - Web Worker 入口用 `OffscreenCanvas` 懒生成 8x16 / 16x16 点阵并按字符缓存，
     字体栈优先使用宿主 CJK 字体；Node 测试不注入提供者时保持原有零位图 / 包内字库
     回退；
   - 该能力只依赖注入的函数，不把 DOM 或 Canvas API 引入 `mrp` 核心包。

5. **可重复的真实交互检查**：`pnpm e2e:real` 增加可选 `--press <键码>` 与
   `--post-frames <N>`，在初始帧循环后注入一次按键并追加步进，报告输入事件数、脏帧、
   扩展调用增量与显存是否变化。PvZ 的本地验证使用
   `pnpm e2e:real --frames 120 --press 112 --post-frames 360`：480 帧内进入主菜单，
   扩展调用从 46 增至约 167，期间有真实脏帧输出。

## 后果

- 真实 PvZ 样本在 Node / Web 都可以显示真实显存；`MrpSession` 的 Lua 路径现在会
  按帧产生 `dirtyRegion`，Web Worker 不再只转移空闲合成帧缓冲的空白像素；
- 主菜单可接收软键 / OK / 指针输入；真实 ABI 的输入与图形不再被追踪器记为“未知
  占位”；
- 增加的自造 `.ext` 测试覆盖 `DrawPoint` / `DrawRect` / `DrawText` / `mr_getCharBitmap`
  与输入事件派发，不依赖商业样本；Web 测试覆盖 `OffscreenCanvas` 点阵转换与
  `SessionWorkerHost` 的提供者透传；
- 仍未完成：真实音频 / 网络槽、`_mr_c_internal_table` 的 Lua C API 函数项、
  `mrc_verifyMrpCertificate_V1` 证书校验、`mr_transbitmapDraw` / `mr_drawRegion`
  （槽 147 / 148）与完整存档读写；`DrawBitmapEx` 的复杂矩阵变换与
  `DrawTextEx` 的边界处理也需要更多真实样本验证；
- 仍保留空闲合成 `AbiBridge` / `MrpRuntime`（每个 Lua 会话两个 Unicorn 实例），后续
  可把帧缓冲和 API 门面进一步下沉为共享后端；
- Node 环境没有 `OffscreenCanvas`，如果不提供 `glyphProvider` 且包内没有字库，文字
  仍不会显示；Web 显示文字依赖宿主/浏览器实际具备的 CJK 字体；
- 本地 PvZ 在加载期间会打印 `Mem-S: WARNING:no memory,need[...]`：这来自
  `cfunction.ext` 自带的约 600 KiB 控制内存池（宿主 `mr_malloc` 的 8 MiB 堆并未
  耗尽），目前不阻塞主菜单；后续仍需结合真实设备日志确认是否需要额外兼容；
- 阶段 8 的最低“真实样本进入可交互画面”验收已出现可复现证据，但存档 / 音频 /
  网络与完整玩法路径仍未验收，因此阶段 8 保持部分完成。

## 被否决的备选方案

- **在 `MrpSession` 外新增一个只供 Web 读取的真实 framebuffer 接口**：会改动 Worker
  协议、UI 与测试的既有帧缓冲假设；先把真实更新镜像到 `runtime.framebuffer` 能以最小
  接口变化交付，后续再整体替换空闲 runtime；
- **现在删除空闲合成 `AbiBridge` / `MrpRuntime`**：会导致 `session.bridge`、
  `session.runtime`、`diagnostics().snapshot` 与现有 Web / 诊断代码全部失效；
- **把真实输入直接当合成 `MRP_INPUT_EVENT` 回调派发**：真实扩展读取的是 Mythroad
  `mr_c_event_st` / 事件函数约定，键码和事件码都不同；必须映射到真实 ABI；
- **随仓库打包一套 CJK 字库**：会引入字体许可与较大二进制资产；先由 Web 宿主按需
  光栅化系统字体，保留未来替换为包内字库 / 嵌入式字体的可能性；
- **仅凭 `e2e:real` 的 120 帧退出码宣称阶段 8 完成**：该检查不覆盖输入、画面和存档；
  必须把真实脏帧、输入派发与主菜单显示纳入可复现检查后再缩小验收缺口。
