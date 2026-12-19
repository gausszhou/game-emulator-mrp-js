# 重复条目名兼容与 PvZ 真实样本端到端检查

## Status

accepted

> 现状修订：[ADR-0013](./0013-real-ext-abi-runtime.md) 接入 Lua + 真实 `.ext` ABI 后，`pnpm e2e:real` 对 PvZ 已可启动并步进 120 帧（exit 0）；本文的重复条目与 E2E 约定仍有效。

## 背景

用户提供真实样本 `https://www.gausszhou.top/static/data/roms/mrp/植物大战僵尸.mrp`
并下载到 `.tmp/roms/植物大战僵尸.mrp`（267045 字节，SHA-256
`32ffe253e448b66f7d3624c740bd84820dd5aea10c7e777e1b7f48e354ed6ae2`，不提交）作为
端到端真实样本。解析时发现该包包含两个同名 `start.mr` 条目，原
`MrpPackage.parse` 以 `DUPLICATE_ENTRY` 拒绝整个包。

进一步检查（解压结果仅本地 `/tmp`，不提交）：

- 头格式版本 3715，112 条目 / 112 数据区块，条目 / 区块一致；CRC32 字段记录
  `0x740f2b67` 与本地计算不一致（沿用警告容忍）；
- 第一个 `start.mr` 解压 2490 字节，与 `hello.mrp` / `asm.mrp` 的通用引导代码
  字节完全一致；第二个 `start.mr` 解压 3787 字节，含 `this_key`、`sdk_key.dat`、
  `mrc_loader.ext`、`game.ext` 等字符串，是应用专属 Lua 字节码；
- 含 `mrc_loader.ext`（232 B）、`game.ext`（116492 B）、`cfunction.ext`（16984 B）、
  `verdload.ext`（18984 B）四个 `MRPGCMAP` + ARM 扩展，含 `mrc_safeStorage_*`、
  `mrc_unicodeToGb2312`、`start.mr` / `shell.mr` 等 Mythroad 固件符号；应用入口仍是
  `start.mr` 字节码。

## 决策

1. **允许重复条目名**：`MrpPackage.parse` 不再因重名拒绝整个包；`entries` / `blocks`
   保留原始顺序与重复项，名称查询（`getEntry` / `requireEntry` / `readEntry`）按
   **后项覆盖前项**，并在 `diagnostics.warnings` 记录重复名称警告。`DUPLICATE_ENTRY`
   错误码从 `MrpFormatErrorCode` 移除；
2. **保持格式安全边界**：条目偏移 / 大小 / 区块匹配与 CRC / gzip 输出上限校验不变；
   重复名称只影响名称索引解析，不越界 / 不循环；
3. **真实样本 E2E CLI**：新增 `pnpm e2e:real`（`scripts/e2e-real.mjs`），默认样本
   `.tmp/roms/植物大战僵尸.mrp`，可 `--sample/--frames/--budget/--json`；流程为
   结构诊断 → `MrpSession.create` → `start` → 逐帧 `step`。进入 `running` / `stopped`
   退出 0，`UNSUPPORTED_START_MR` 退出 3，其他错误退出 1。真实样本不提交、CI 不依赖它；
4. **兼容性文档**：在 `COMPATIBILITY.md` 记录 PvZ 样本哈希、重复条目、四个 ARM 扩展与
   当前 blocked 结果；ROADMAP / README / AGENTS 同步 `e2e:real` 命令。

## 后果

- 真实 MRP 的重复条目包现在可完整解析 / 诊断；
- `pnpm e2e:real` 给出可复现的端到端状态：当前 PvZ 包解析成功，但启动仍因
  `start.mr` Lua 字节码缺少 Mythroad Lua VM / 固件运行层而在 `MrpSession.create`
  阶段以 `UNSUPPORTED_START_MR` 阻塞（exit 3），未执行 Guest 指令 / HLE API；
- 该样本的 `.ext` 含较多 ARM 原生模块，后续实现真实运行层时可用于联合调试扩展 ABI
  与资源加载，但不应把它们误当应用主程序直接运行。

## 被否决的备选方案

- **继续拒绝重复条目名**：导致真实 PvZ 样本无法诊断，且与真实包格式不符；
- **仅保留首个同名条目**：第一条 `start.mr` 是通用引导脚本，应保留应用专属后项语义；
  后项覆盖也便于未来 VFS 解包与真实格式保持一致；
- **把真实样本加入仓库 / CI**：违反 `.tmp/` 不提交与不依赖本地真实样本的约定。
