# 真实扩展的平台内存、私有加载器与堆 arena 隔离

## Status

accepted（修订 [ADR-0013](./0013-real-ext-abi-runtime.md) / [ADR-0016](./0016-startup-budget-and-real-ext-slot-table.md) 中真实扩展内存与故障诊断的实现）

## 背景

本地真实样本 `490111_240x320_sanguo.mrp`（幻想三国）在 Web 宿主中出现：

```text
LuaError / guest-fault
真实 .ext 执行失败：uc_emu_start 失败：UC_ERR_READ_UNMAPPED（code 6）
Invalid memory read (UC_ERR_READ_UNMAPPED)（PC=0x6ec444）
```

复现后发现它不是单一 API 缺失，而是一条连续的兼容链：

1. 启动时 `game.ext` 调用 `mr_platEx(1305)` 查询 `C:` 盘容量。原先该槽返回成功
   但把输出指针 / 长度写成 0，Guest 随后直接解引用空指针，在 `PC=0x6ec444`
   产生 `UC_ERR_READ_UNMAPPED`。
2. 修复 1305 后，真实 `.ext` 自带的 MRC 内存管理器开始工作。它通过固件数据槽
   108–111 / 135 / 136 读取 `LG_mem_*` 全局并直接管理整块堆；宿主 `mr_malloc`
   （slot 0）使用 `HeapAllocator` 管理同一堆并写入自己的块头，双方的块头 / 空闲
   链表互相破坏，最终在 `PC=0x102d54` 的空闲链表扫描中耗尽启动预算。
3. 通过堆隔离后，私有加载器把扩展镜像读到临时缓冲区，写入 `{ mr_table, P }`
   记录头并调用 `mr_TestCom1(9)`（cacheSync），但固件没有在 cacheSync 阶段把
   `MRPGCMAP` 正文搬到记录头之后，加载器从全零正文执行并一路滑到 `0x40200000`。
4. 该样本的 `game.ext` / `graph.ext` 还使用固定的 `0x4000_0000` 平台地址（例如
   `0x4001_8800`）作为扩展代码 / 数据暂存区，并在其中取指；此前没有映射该区域。
5. 原故障报告中的 `pc: 0` 和全零寄存器快照来自 `#runGuestCall` 在 `finally`
   中恢复保存寄存器后才由会话抓取现场；真实故障 PC 只存在于错误消息里。
   同时 Lua VM 把宿主错误包装成 `LuaError` 时丢弃了 `cause`，诊断无法回溯
   原始 `RealExtError`。

## 决策

1. **实现 `mr_platEx(1305)` 磁盘容量查询**：按盘符返回 16 字节
   `{ total, tunit, account, unit }`；A 盘与参考固件一致，B / C 盘作为可写
   存储卡返回同一名义容量，未知盘符返回 `MR_IGNORE`；不写输出时返回 `MR_FAILED`。
2. **拆分真实扩展的两个堆 arena**：
   - host arena：`0x0060_0000 - 0x00BF_FFFF`（6 MiB），由宿主
     `HeapAllocator` 管理，服务 slot 0 / 1（`mr_malloc` / `mr_free`）以及运行时
     自己的字符串、文件缓冲区；
   - 扩展内存管理器 arena：`0x00C0_0000 - 0x00DF_FFFF`（2 MiB），由真实固件
     `LG_mem_*` 全局与真实 `.ext` 自带的 MRC 分配器使用，`mr_mem_get` 返回该区域。
   初始化时按参考 `_mr_mem_init` 写入首块空闲节点、`LG_mem_left` / `LG_mem_min`
   与 `LG_mem_top`；两侧互不重叠，避免 host 块头破坏 MRC 空闲链表。
3. **映射参考平台内存**：真实扩展运行时额外映射
   `0x4000_0000 - 0x401F_FFFF`（2 MiB，RWX），每个会话实例独立、初始为零；
   该区域只属于真实 ABI 路径，不加入合成 `AbiBridge` 的 `MRP_MEMORY_REGIONS`。
4. **补齐私有加载器的 cacheSync 装载语义**：slot 125 读到以 `MRPGCMAP` 开头的
   文件时记录最近镜像；slot 131 code 9 在目标记录已写入 `mr_table` / `P` 且正文
   （`+8` / `+12`）仍为空、镜像长度匹配时，把镜像 `+8` 之后的正文复制到目标
   `+8`。正文已存在时绝不覆盖；仅对已映射范围执行，先做范围校验再复制。
5. **保留故障现场**：`RealExtError` 携带 `#runGuestCall` 恢复寄存器前抓取的
   `RegisterSnapshot`；Lua VM 在包装宿主错误时保留 `cause`；`MrpSession` 沿
   `cause` 链取回原始快照，使故障对象中的 `pc` / `mode` / 寄存器与消息一致。

## 后果

- `490111_240x320_sanguo.mrp` 可通过 `MrpSession` 启动并持续运行（本地 3000 帧
  无故障）；`mr_platEx(1305)`、私有加载器 cacheSync 装载和平台内存均有单元测试
  或直接断言覆盖；
- 整体 host 堆由 8 MiB 变为 6 MiB，扩展内存管理器独立获得 2 MiB；该限制低于
  原 host 堆上限，若后续真实样本需要更大 host 堆，应优先调整两侧 arena 比例并在
  本 ADR 基础上新增决策，而不是恢复共享堆；
- 平台内存是可执行的 guest 内存，仍受真实扩展的指令预算、访存范围检查与
  `cacheSync` 映射校验约束；它不暴露给合成路径；
- 故障报告现在给出真实故障 PC（如 `0x6ec444`），不再是恢复后的 `0`；
- `mr_platEx(1305)` 的 B / C 盘容量是面向离线模拟器的名义值，不代表真实设备
  容量；依赖具体剩余空间阈值的应用行为可能与真机不同。

## 被否决的备选方案

- **继续让 host 与 `.ext` 共享 8 MiB 堆**：真实样本需要在 guest 内存中维护 MRC
  空闲链表，而宿主 `HeapAllocator` 直接写块头；无法在不重写整个内存管理器的前提下
  避免相互覆盖。
- **把平台内存仅映射为 RW**：样本会在 `0x4000_0000` 区域的缓冲区中取指，RW 会立即
  触发 `UC_ERR_FETCH_PROT`；按参考平台将其视为可执行的平台状态内存。
- **在 cacheSync 时无条件把最近镜像复制到目标**：会覆盖普通扩展已经写好的代码；
  只接受记录头已存在且正文为空、长度完全匹配的目标。
- **只修正错误对象的 PC 而不保留快照**：故障寄存器仍是恢复保存寄存器后的全零值，
  无法定位 Guest 空指针或非法地址的来源。
