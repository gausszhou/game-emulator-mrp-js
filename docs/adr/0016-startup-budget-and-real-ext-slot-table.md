# 启动预算与真实扩展槽表补齐

> 后续修订：真实扩展的 host / 扩展双堆 arena、平台内存、私有加载器 cacheSync 装载
> 与故障现场保留由 [ADR-0022](./0022-real-ext-platform-memory-and-private-loader.md)
> 修订；本文的启动预算与槽表结论仍沿用。

## Status

accepted（扩展 [ADR-0006](./0006-session-loop-and-input-events.md) §5 与
[ADR-0013](./0013-real-ext-abi-runtime.md)；补入三个真实样本验证结果）

## 背景

引入另外三个本地真实 MRP 样本（放在 `.tmp/roms/`，不提交）后，`pnpm e2e:real`
在加载阶段暴露两类问题：

| 样本 | 包特征 | 修复前结果 |
|---|---|---|
| 反恐特警2（308596 B） | 308 条目，CRC 有效，`start.mr` + 4 个 `.ext` | `start()` 在 1,000,000 指令预算内耗尽；提高启动预算后又在一个早期帧回调中耗尽帧预算 |
| 超级魂斗罗（171864 B） | 46 条目，重复 `start.mr`，CRC 无效 | `start()` 在 1,000,000 指令预算内耗尽；与参考固件行为无关的预算误判 |
| 幻想三国（123022 B） | 16 条目，`start.mr` + `game.ext` | `game.ext` 调用槽 82 时抛出 `RealExtUnsupportedSlotError`；原实现把 59–62 槽名称登记错位，且没有登记 81–90 |

作为对照，使用参考项目 `vmrp` 的 Web 构建加载相同 ROM：

- 反恐特警2启动后显示“开启音乐?”提示；
- 超级魂斗罗启动后显示“是否开启音乐”提示；
- 幻想三国启动后显示“冒泡网游”并在无网络环境中提示“拨号失败!”。

这说明三个包本身均可启动，问题集中在宿主预算阈值和真实 ABI 槽表，而非包解析或
Lua 启动脚本。`vmrp` 参考槽表（`mythroad/mythroad.c` 与
`mrc/mr_table_offsets.c`）给出：槽 81 = `mr_initNetwork`、82 = `mr_closeNetwork`，
59–62 分别为 `mr_sendSms` / `mr_call` / `mr_getNetworkID` / `mr_connectWAP`。

另外，Web 宿主 `loadBytes()` 之前固定传入 `frameInstructionBudget: 1_000_000`，
`scripts/e2e-real.mjs` 的默认预算同为 1,000,000，导致提高核心默认值也无法覆盖浏览器
和端到端检查。

## 决策

1. **区分启动预算与帧预算**：
   - `MrpSessionOptions` 新增可选 `startupInstructionBudget`，默认 64,000,000；
     `frameInstructionBudget` 默认由 1,000,000 调整为 8,000,000；
   - `LuaSessionBackend.start()` 在运行 `start.mr` 时临时把真实 `.ext` 的 Guest
     入口预算切到 `startupInstructionBudget`，`finally` 中恢复为帧预算；Lua VM
     启动执行也使用启动预算，进入 `step()` 后使用帧预算；
   - `RealExtRuntime` 增加 `setInstructionBudget(limit)`，仍要求正整数；预算只影响
     后续 Host → Guest 入口，不改变内存 / 路径 / 输出与事件队列上限；
   - 显式传入的 `frameInstructionBudget` / `startupInstructionBudget` 仍优先于默认值，
     既有低预算测试和恶意 Guest 中断语义保持不变。
2. **真实扩展预算耗尽归入 `budget` 故障**：
   - `RealExtBudgetError` 在会话层记录为 `SessionFault.kind = "budget"`、
     `codeName = "MRP_ERR_BUDGET"`，`budgetExceeded` 为真，并保留出错 PC 与模式；
   - 合成 ARM 路径的预算与异常语义不变。
3. **按真实固件槽表修正 150 槽登记**：
   - 更正 59–90 的可读名称，补上 51–53、63–79、81–90 等槽名；
   - 注册 51–53、59–65、67–79、81–90 的占位实现，返回与参考固件无完整宿主能力时
     一致的失败 / 忽略值：网络相关 81–90 返回 `MR_FAILED`，目录枚举与菜单创建返回
     失败，菜单显示 / 释放 / 刷新与窗口释放返回 `MR_IGNORE`，短信 / 拨号 / WAP
     返回成功；
   - 66 仍为空槽（真实固件 `NULL`）；对话框 / 文本 / 编辑框槽 69–77 暂以失败 /
     空结果占位，不声称已实现宿主 UI；音频、网络、图形扩展与内部表 Lua C API 等
     其余缺口不变。
4. **宿主与回归测试同步**：
   - `apps/web` 不再在加载时固定传 1,000,000，使用核心默认预算；
     `scripts/e2e-real.mjs` 默认预算改为 8,000,000；
   - `sessionLua.test.ts` 增加“启动阶段使用独立预算、进入帧循环后恢复帧预算”的
     自造 `.ext` 测试；`realExt.test.ts` 增加槽 82 名称与可调用实现的回归测试。

## 后果

- 四个本地真实样本（PvZ、反恐特警2、超级魂斗罗、幻想三国）现在都能通过
  `MrpSession` 创建、`start()` 进入 `running` 并步进帧；在 Web 宿主中经文件选择
  加载后按宿主快捷启动键可运行到约 60 FPS，并渲染真实画面（Node `e2e:real` 与
  浏览器无头检查均已复现）；
- 启动一次性资源解压 / 解密不再因帧预算偏低被误判为死循环；帧循环仍受有限预算
  约束，且默认值提高后恶意 Guest 仍会在预算内被中断并报告 PC；
- 预算放宽意味着单次正常但较重的初始化会比旧默认值消耗更多 Worker 时间：本地
  Node 实测反恐特警2 / 超级魂斗罗的首次 `start()` 约 1.2 s / 0.9 s；这是加载
  真实应用所需的成本，后续如需进一步降低应改为分片初始化或可恢复执行；
- 槽占位实现只解决“因未登记槽直接崩溃”的加载阻断，不等于菜单 / 对话框 / 输入框 /
  网络 / 音频能力已实现；后续接入宿主 UI / 真实网络时需替换对应处理器并补测试；
- `COMPATIBILITY.md`、`DESIGN_ARCH.md`、`ROADMAP.md` 与 `packages/mrp/README.md`
  需同步记录新默认值与真实样本加载状态。

## 被否决的备选方案

- **只把 `frameInstructionBudget` 全局提高到足够大**：能让三款游戏越过启动，但会
  同时放宽稳态帧回调的死循环上限；拆出 `startupInstructionBudget` 可把一次性初始化
  与逐帧执行分开评估；
- **让启动阶段忽略预算**：会让恶意 / 异常 `.ext` 在加载时无限执行，破坏安全边界；
- **在真实样本失败时自动重试更高预算**：无法安全恢复已执行一半的 Guest 调用现场，
  也掩盖槽表错位等确定的兼容性缺陷；
- **不登记槽 81–90，等待实现完整网络后再补**：会让离线应用在启动阶段即崩溃；
  返回 `MR_FAILED` 与参考无网络构建一致，应用可按自身逻辑显示网络错误或继续离线流程。
