# MRP 包解析与合成模块加载约定

## Status

accepted

## 背景

阶段 3 需要实现 `.mrp` 包解析、内部资源读取与 gzip 流式解压、VFS 映射、
`.ext` 扩展模块加载及生命周期清理。Mythroad 平台已停止运营，`.mrp` / `.ext`
没有官方公开规范，社区有若干逆向资料（如 `vmrp` 系列仓库、
[`mrptool` FORMAT.md](https://github.com/jsz0402-hash/mrptool/blob/main/FORMAT.md)、
以及 [mrp-docs-ru](https://mrp-docs-ru.readthedocs.io/ru/latest/02_files/mrp_file.html)
格式文档），彼此在部分字段上存在出入，且真实商业样本不能提交进仓库。

需要确定：以哪一版结构为准、畸形输入如何处理、跨模块调用的初始 ABI 如何约定，
以及哪些格式知识允许进入解析器。

## 决策

### 1. 以公开逆向资料的 `.mrp` 容器结构为解析基线

`packages/core/src/mrpPackage.ts` 解析 240 字节头 + 索引表 + 数据区块：

| 偏移 | 字段 |
|---|---|
| `0x00` | 魔数 `MRPG` |
| `0x04` | 格式版本 u32（样本常见 282 / 287 / 507 / 519） |
| `0x08` | 声明文件大小 u32 |
| `0x0C` | 索引表（条目表）起始偏移 u32，常见 `0xF0`；`< 0xF0` 视为旧格式并报不支持 |
| `0x10` | 编译时文件名 12 字节（ASCII） |
| `0x1C` | 应用显示名 24 字节（GBK） |
| `0x34` | 鉴权串 16 字节 |
| `0x44` | AppID u32；`0x48` 应用版本 u32 |
| `0x4C` | 标志位（bit0 可见、bit1-2 CPU、bit3 shell） |
| `0x50` | 编译 / 格式版本 u32 |
| `0x54` | 头部 CRC32（计算时本字段视为 0） |
| `0x58` | 厂商 40 字节（GBK）；`0x80` 描述 64 字节（GBK） |
| `0xC0` / `0xC4` | AppID / 版本的大端副本 |
| `0xC8` | 保留 u32；`0xCC` / `0xCE` 屏幕宽高 u16；`0xD0` 平台 u8 |

- **索引表**（从 `entryTableOffset` 起）：`u32 nameLen` + `name[nameLen]`（含结尾 NUL）+
  `u32 dataOffset` + `u32 dataSize` + `u32 flags`，紧凑无对齐；
- **数据区块**（紧随索引表）：`u32 nameLen` + `name` + `u32 size` + `gzip 数据`；
- 两份索引互为冗余，诊断时交叉校验并给出不一致告警，解析结果以索引表为准；
- gzip 数据用 Web Streams 的 `DecompressionStream("gzip")` 流式解压
  （`gzip.ts`，默认 16 KiB 分块），不依赖 `node:zlib`，Node 与浏览器共用；
- 格式错误以 `MrpFormatError`（带 `code`）抛出：`SHORT_FILE` / `BAD_MAGIC` /
  `TRUNCATED` / `UNSUPPORTED_FORMAT` / `BAD_HEADER` / `NO_ENTRIES` /
  `DUPLICATE_ENTRY` / `ENTRY_NOT_FOUND` / `BAD_GZIP`；
- 所有偏移 / 长度都对照声明文件大小与输入长度做上限与溢出检查；解析器只读不执行；
  条目名与数据不依赖任何宿主路径或 `eval`。

### 2. 合成模块（v1）加载与跨模块调用约定

真实 `.ext` 是由 ARM 编译器生成、运行期依赖基址 / GOT 重定位的 PIC 代码，
其导出符号表（`CMAP` 段）细节尚未确证（见 FORMAT.md 第 7 节）。本项目先在
代码与 `.ext` 区（RWX）上定义一套**合成 v1 模块约定**，用于测试与后续 HLE 装配；
真实 `.ext` 的重定位与符号表将在此约定之上迭代：

- 代码区起始处保留一页「扩展目录」：每个槽位 8 字节 `[entryAddress, exportTableAddress]`
  （小端 u32 × 2），最多 512 个扩展；
- 主程序条目默认选择 `main.bin` / `main.ext`，否则选择首个 `.ext` / `.bin`；
  条目数据以 `MRPGCMAP` 开头时入口偏移 +8，否则为 0（可用 `entryOffset` 覆盖）；
- 启动主程序时寄存器约定：`R0 = 扩展目录地址`、`SP = 0x0100_0000`、`LR = 0x0001_FFFF`（哨兵）、
  `PC = 入口地址`；`startMain()` 每次启动都恢复该约定；
- 扩展 `.ext` 条目必须为 gzip 压缩的 `MRPGCMAP` + ARM 代码；加载器为代码与导出表分别
  分配独立页，导出表默认按 `AbiBridge.listApis()` 顺序写入宿主 API 桩地址
  （可显式覆盖 `exports`）；
- 调用扩展模块时以 `R0 = 导出表地址` 为首参（其余参数按 AAPCS），入口为
  `模块基址 + 8`，返回走哨兵或调用方 LR；
- 动态解压、自修改代码与运行期重定位通过代码区 RWX 权限 + 每次写入后
  `flushTranslationCache()` 支持；导入符号在运行期通过导出表指针绑定，不写死宿主地址；
- 卸载顺序为「清空目录槽位 → 零填充代码页与导出表页 → 回收页分配 → 刷新 TB」，
  防止卸载后残留入口 / 回调指针；Guest 执行 / 重入期间拒绝加载 / 卸载（`BRIDGE_BUSY`）。

### 3. VFS 与宿主存储解耦

- `VirtualFileSystem`（`core/src/vfs.ts`）以规范化绝对路径为键，内部为内存字典；
- 路径规范化支持 `\` → `/`、折叠空段与 `.`、`..` 不得越出根目录，非法路径抛出 `VfsError`；
- 宿主沙盒能力由 `@gausszhou/mrp-pal` 的 `SandboxStorage` 接口承接（`list/read/write/remove`），
  VFS 构造时预加载、写入 / 删除时写穿、`flush()` 全量刷写；浏览器端由 `apps/web` 以
  OPFS / IndexedDB / 内存字典实现（阶段 6）；
- `extractMrpToVfs(pkg, vfs, { decompress? })` 将包内条目解包到 VFS，不执行任何内容。

### 4. 诊断与工具

- `inspectMrp(bytes)` 只解析不执行，输出头部字段、条目列表与告警；
- `scripts/inspect-mrp.mjs`（`pnpm inspect:mrp <file> [--json]`）读取已构建的 core 产物；
- `scripts/build-synthetic-mrp.mjs`（`pnpm synthetic:mrp`）生成合成样本
  `tests/fixtures/synthetic.mrp`；测试内置 `mrpBuilder.ts` 构造更多合成变体。

## 后果

- 测试与 CI 不依赖真实商业 `.mrp`；真实样本只放在 `.tmp/` 做本地冒烟；
- 格式知识集中在 `mrpPackage.ts`，字段若与真实样本不符可局部修正而不影响 VFS / 加载器；
- gzip 解压基于 Web Streams，需要运行时提供 `DecompressionStream`（现代浏览器与 Node 18+ 均有）；
  GBK 解码通过 `TextDecoder("gbk")`，不支持时退化为 latin1；
- `.ext` 的 `CMAP` 导出表 / 重定位与真实 Lua 解释器执行是后续阶段（阶段 4+ / 阶段 8）的工作，
  当前 v1 约定不被包装为对真实 `.ext` 完整兼容；
- 安全边界：`.mrp` / `.ext` 始终视为不可信输入，解析上限、零页不映射、PC 守卫与指令预算继续生效。

## 被否决的备选方案

- **直接引入 `node:zlib` / `fflate`**：`node:zlib` 不可用于浏览器；引入第三方解压库会增加依赖与许可证审计面，而 Web Streams 的 `DecompressionStream` 已足够并保持零依赖。
- **等待确证真实 `.ext` 的 `CMAP` 重定位格式后再实现加载器**：会阻塞阶段 3 验收；先定义自造 v1 约定把「分页加载、导出表注入、生命周期、TB 刷新」验证完整，再在阶段 8 以真实样本追踪迭代重定位。
- **只保留数据区块、忽略索引表**：索引表可直接定位条目且与数据区块冗余，二者交叉校验才能发现损坏；只读一种会失去诊断能力。
