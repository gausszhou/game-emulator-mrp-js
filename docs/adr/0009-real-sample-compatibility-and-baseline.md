# 真实样本兼容性发现、黑盒追踪器与性能基线

## Status

accepted

## 背景

阶段 8 要求以真实 MRP 样本驱动兼容性工作，内置黑盒 API 追踪器，建立可重复的
性能基线并做热点优化。仓库本身不提交商业样本；本地 `.tmp/samples/` 中的公开样本
用于验证。

## 发现

对以下公开 MRP 样本做了包解析、Lua/ARM 结构检查与启动尝试（均只存于 `.tmp/`）：

- `jsz0402-hash/mrptool` 的 `helloworld.mrp`（8354 B，SHA-256 `ddb0…4fe0`）；
- `vmrp/vmrp` 的 `asm.mrp`（3948 B，SHA-256 `226f…d03f`）；
- `vmrp/MythroadSDK` 的 `gamedemo_sdk_240.mrp`（34127 B，SHA-256 `d9ef…24fb`）。

结论：

1. 包结构为 `MRPG`（格式版本 287/459），现有解析器可以读取头、CRC、条目表与 gzip 条目；
2. 真实包的主程序条目名为 `start.mr`，解压后以 `\x1bMRP` 开头，内容包含 Lua /
   Mythroad 符号（`@start.mr`、`_mr_c_load`、`dealtimer`、`gc_times` 等），是
   **Lua 字节码**而非 ARM 机器码；
3. `cfunction.ext` 是 `MRPGCMAP` 头 + ARM ELF 代码段（`vmrp/mrpbuilder` 的打包工具
   说明其由 ELF 去掉 52 字节头并保留程序段得到），属于原生扩展/固件桥接，不是应用主程序；
4. 之前的加载器在缺少 `main.bin`/`main.ext` 时把 `cfunction.ext` 当作主程序运行，
   在 `PC=0x0010101c` 读取未映射内存（`UC_ERR_READ_UNMAPPED`），期间 0 次 HLE API 调用。
   因此失败原因是缺少真实 MRP 主程序（Lua 字节码）运行层，而不是缺少某个 HLE API；
5. 当前 ARM-only 架构没有 Mythroad Lua VM，无法启动真实商业样本。阶段 8 验收中的
   「真实样本进入可交互画面」不能通过补齐 HLE 垫片达成。

## 决策

### 1. 显式识别 `start.mr` 并拒绝误加载

- `MrpModuleLoader.#selectMainEntry` 仍优先 `main.bin` / `main.ext`；
- 若二者不存在但包内存在 `start.mr`，抛出 `MrpLoadError`，新错误码
  `UNSUPPORTED_START_MR`，提示「只支持 ARM 主程序、尚未实现 Lua 字节码运行时、
  见 COMPATIBILITY.md」；
- 其他仅含 `.ext`/`.bin` 条目（例如合成的 `game.bin`）仍按原约定回退，保持阶段 3
  行为与测试不变。

### 2. 常驻黑盒 API 追踪器（`ApiTracer`）

- 在 `MrpSession.create` 中创建 `ApiTracer` 并挂到 `AbiBridge.create({ onApiCall })`；
- 聚合维度：已知 API 调用次数 / 失败次数 / 最近结果或错误、未注册跳板调用
  `(index, address)` 的次数与首末序号、失败 `(name, error)` 计数；
- 有界：未知 API 256 条、失败类别 64 条，溢出计入 `droppedRecords`；
- 通过 `session.tracer`、`diagnostics().apiTrace`、诊断报告与
  `pnpm trace:mrp` CLI 暴露；不保存完整流水（`recentCalls` 仍负责最近 N 条）；
- 未知跳板调用会产生 `ApiCallRecord.name = null` 并由追踪器聚合，后续若真实
  主程序可运行即可据此补齐 HLE API。

### 3. 性能基线工具与基准样本

- 新增 `tests/fixtures/bench.mrp`（`pnpm bench:mrp` 生成）：主程序注册 16ms 周期
  定时器，每帧回调执行 12 次 `mr_fillRect`，用于稳定测量 API 分发 / 绘制 / 显存回写；
- 新增 `summarizeTimings()`（`packages/mrp/src/performance.ts`）：最近秩百分位统计；
- 新增 `pnpm profile:mrp`：固定 16.67ms 假时钟逐帧 `step()`，测量每帧墙钟耗时、
  包装 `framebuffer.flush` 的显存回写耗时、`process.memoryUsage()`、追踪统计与故障；
- 浏览器帧率通过 Web 顶栏 `data-testid="fps"`（500ms 窗口）在无头 Chrome 中读取。

### 4. 显存回写热点优化

- `VgaFrameBuffer.flush()` 复用构造时分配的整屏回写缓冲（`#transferBytes` /
  `#transferWords` / `#transferView`），小端平台用 `Uint16Array` 批量复制，非小端
  回退 `DataView`；跨整屏宽度仍一次 `writeMemory`，否则逐行写入复用缓冲切片；
- 基准样本（200 帧、2400 次 flush）3 次均值：flush 均值 0.0714 → 0.0415 ms（约 −42%），
  每帧 `step` 均值 0.3534 → 0.3344 ms（约 −5.4%）；测试以像素 / 脏区 golden 守卫语义不变。

## 后果

- 真实样本载入时会得到可读的 `UNSUPPORTED_START_MR` 错误，而非误导性的访存故障；
- 追踪器已就位但真实样本尚未运行到 HLE 调用阶段，因此「缺失 API 清单」目前为空；
- 阶段 8 验收项「真实样本进入可交互画面」未满足，需要在后续架构工作中实现 Lua 字节码
  运行时 / 固件层，或明确调整项目范围；ROADMAP 中该项以 `[~]` 标记；
- 性能基线可重复（命令与结果见 [COMPATIBILITY.md](../../COMPATIBILITY.md)），
  优化收益可复测；Node 内存数值受 V8 / Wasm 初始化影响，趋势参考即可。

## 被否决的备选方案

- **把 `cfunction.ext` 当作主程序继续运行**：会在错误位置崩溃且掩盖真正的格式不兼容；
  显式错误更诚实，也便于追踪真实格式。
- **现在从头实现完整 Lua 5.1 + Mythroad 固件 API**：工作量与风险远超本阶段及 ARM-only
  架构假设；应先以真实样本研究 `start.mr` / `cfunction.ext` 的 CMAP 与固件调用约定，
  作为独立架构演进评估。
- **在测试中提交真实商业样本**：违反仓库约定与许可证风险；只保留哈希与追踪记录。
