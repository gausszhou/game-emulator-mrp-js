# MRP 兼容性说明

本文件记录当前模拟器对 **合成样本** 与 **真实 Mythroad MRP 样本** 的兼容性状态、
黑盒追踪证据与已知限制。真实商业 MRP 样本只放在 gitignore 的 `.tmp/` 中，
**不会提交进仓库**；下面的哈希与结果来自本地追踪，任何人可按步骤复现。

## 1. 结论速览

| 范围 | 状态 | 说明 |
|---|---|---|
| 合成 `.mrp`（`main.bin` ARM 主程序） | ✅ 可运行 | `tests/fixtures/synthetic.mrp`、`apps/web/public/samples/hello.mrp`、`tests/fixtures/bench.mrp` |
| Web 宿主 / Worker / Canvas / 输入 / 样本库 / 音频 / 网络 | ✅ 可用 | 阶段 6–7 实现；浏览器无头实测通过 |
| `.mrp` 包结构解析（MRPG 头、CRC、条目表、gzip） | ✅ 可用 | 真实样本 `helloworld.mrp` / `asm.mrp` / `gamedemo_sdk_240.mrp` 均可解析并列出条目 |
| 真实商业 MRP 应用启动（`start.mr`） | ⚠️ 部分 | 已实现 Lua 5.0 VM / 固件 API、真实 `.ext` 150 槽 ABI、真实图形 / 输入槽与 Web 显存 / 输入桥接（ADR-0012 / ADR-0013 / ADR-0014）；PvZ、反恐特警2、超级魂斗罗、幻想三国四个本地样本均可加载并进入 `running`（ADR-0016）；追加的本地样本 `490111_240x320_sanguo.mrp` 在补齐 `mr_platEx(1305)`、平台内存与私有加载器 cacheSync 装载后也可启动并运行（ADR-0022）；PvZ 可显示启动图 / `OURPALM` / 植物大战僵尸主菜单并响应软键 / 指针输入，`pnpm e2e:real --press 112 --post-frames 360` 输出真实脏帧；文件槽按 `mr_platEx(1204)` 工作目录解析并接入会话 VFS，PvZ 300 字节存档可写入并在新会话中读到（ADR-0015）；Web 宿主已注入持久化 `SandboxStorage` 适配器（OPFS → IndexedDB → 内存，ADR-0025），刷新页面后存档可保留；真实 `.ext` 音频 / 震动槽 55–58 已接通 Web 整段播放与震动端口（ADR-0026），真实样本下发的 MIDI（SMF）由宿主侧合成器渲染后播放（ADR-0027，AMR 仍明确失败）；真实网络、宿主 UI 与完整玩法仍未验证 |
| 真实 `.ext` 原生模块（`MRPGCMAP` + ARM） | ⚠️ 部分 | 真实 150 槽 ABI 已可加载 / 执行 `mrc_loader.ext` 与 `cfunction.ext`，并由 cfunction 内部加载 `game.ext`；基础内存 / 字符串 / 文件 / 定时器 / MD5、`$` ram 文件同步 gzip、图形 / 输入槽 29 / 30 / 118–124 / 128 / 129 可用；文件槽按工作目录解析并共享会话 VFS（ADR-0015）；51–90 槽名已按参考固件更正，网络槽 81–90 在离线环境中假装成功、不再返回 `MR_FAILED`（ADR-0016 / ADR-0020）；真实扩展平台内存 `0x4000_0000`（2 MiB）、私有加载器在 cacheSync 阶段的镜像装载与 host / 扩展双堆 arena 已补齐（ADR-0022）；震动 / 整段声音槽 55–58 已接通（核心同步端口转发 + WebAudioSink 整段通道 + `navigator.vibrate`，WAV / MP3 / PCM / MIDI 可播，AMR 明确失败，ADR-0026 / ADR-0027）；宿主对话框与菜单 UI、槽 147 / 148、Lua C API 内部表项与证书校验未补齐 |
| 真实 HLE API 覆盖 | ⚠️ 部分 | 合成路径 33 个 HLE API；真实路径按 150 槽 ABI 实现基础槽、图形 / 输入槽、网络 / 菜单等占位槽（ADR-0016）；`mr_platEx(1204)` 已实现路径切换 / 查询、`mr_platEx(1305)` 已实现盘符容量查询，文件槽接入会话 VFS；伤害震动 / 整段声音槽 55–58 已接通（ADR-0026），其中 MIDI 由宿主侧 SMF 合成器渲染（ADR-0027），网络真实能力与部分图形扩展槽仍为占位；追踪器可记录真实槽号并映射已登记名称 |
| 真实输入键码 / 存档路径 / 资源格式（BMP/MID 等） | ⚠️ 部分 | 真实输入已按 Mythroad `mr_c_event_st` 映射（软键 / 方向 / OK / 指针，PvZ 主菜单已响应）；BMP 等资源仍以原始字节读取，由游戏自行解码；PvZ 存档文件名 / 槽位元数据读写已小范围验证，Web 刷新持久化已由宿主适配器与回归测试覆盖（ADR-0025），完整读档进入关卡未验证；真实字体可由 Web `OffscreenCanvas` 提供者或包内 `system/gb16.uc2` 提供，Node 无提供者且无字库时文字为空 |

## 2. 真实样本追踪记录（本地 `.tmp/`，不提交）

样本来源（开源/公开仓库，仅用于本地兼容性研究）：

| 样本 | 来源 | 字节数 | SHA-256 |
|---|---|---|---|
| `helloworld.mrp` | [`jsz0402-hash/mrptool` samples](https://github.com/jsz0402-hash/mrptool) | 8354 | `ddb0d7e92411a357dfacb5edf3ffedb11ec36afe6002a6ea9e55371d7bab4fe0` |
| `asm.mrp` | [`vmrp/vmrp` mrc/asm](https://github.com/vmrp/vmrp) | 3948 | `226f8ea41d3a89a2176feb20ca11d5084fff9e8aa2ddaaa46a64ecb8789ad03f` |
| `gamedemo_sdk_240.mrp` | [`vmrp/MythroadSDK` samples](https://github.com/vmrp/MythroadSDK) | 34127 | `d9ef2de7c2c39e9a1b74df70af6ea6f839eb48a849604b845e93d9fcb7dc24fb` |
| `植物大战僵尸.mrp`（PvZ） | `https://www.gausszhou.top/static/data/roms/mrp/植物大战僵尸.mrp` | 267045 | `32ffe253e448b66f7d3624c740bd84820dd5aea10c7e777e1b7f48e354ed6ae2` |

解析结果：

- 三个包均为 `MRPG` 头（格式版本 287 或 459），CRC32 有效，条目表 / 数据区块数量一致；
- 条目结构示例（`helloworld.mrp`）：`start.mr`（1018 字节 gzip）+ `cfunction.ext`（7002 字节 gzip）；
- `start.mr` 解压后以 `1b 4d 52 50`（`\x1bMRP`）开头，包含 `@start.mr`、`_mr_c_load`、
  `dealtimer`、`gc_times` 等 Lua / Mythroad 符号（详见 [ADR-0009](./docs/adr/0009-real-sample-compatibility-and-baseline.md)）；
- `cfunction.ext` 解压后以 `MRPGCMAP` 开头，随后是 ARM ELF 代码（与 [`vmrp/mrpbuilder`](https://github.com/vmrp/mrpbuilder) 描述的「ELF 去头 + 8 字节 MRPGCMAP」一致）；
- 在加入 `start.mr` 显式识别之前，加载器会把 `cfunction.ext` 当作主程序执行：在
  `PC=0x0010101c` 读取未映射地址（`UC_ERR_READ_UNMAPPED`），启动阶段 0 次 HLE API 调用，
  说明失败根因不是缺少某个 HLE API，而是主程序格式不同；
- 直接使用 `MrpModuleLoader` 时，在「存在 `start.mr` 且无 `main.bin` / `main.ext`」下
  仍返回 `MrpLoadError`（code `UNSUPPORTED_START_MR`）并给出明确提示，不再把
  `cfunction.ext` 误当主程序；`MrpSession` 会在此之前选择 Lua + 真实 `.ext` ABI 路径
  （ADR-0013）。

### PvZ 样本补充（`.tmp/roms/植物大战僵尸.mrp`）

- 头格式版本 3715，112 个条目 / 112 个数据区块（一致），CRC32 字段与本地计算不一致
  （头部记录 `0x740f2b67`，解析器按警告容忍，条目数据仍可读）；
- 含 **重复条目名 `start.mr`**：第一条 1018 B（解压后 2490 B，与 `hello.mrp` /
  `asm.mrp` 的通用引导字节码完全相同），第二条 1514 B（解压后 3787 B 应用专属
  Lua 字节码）；解析器现允许重复条目名并按后项覆盖前项（`getEntry` / `readEntry`
  返回后项），在诊断中给出警告；这是由该真实样本发现的格式兼容点；
- 含 4 个 ARM 扩展条目：`mrc_loader.ext`（解压 232 B）、`game.ext`（116492 B）、
  `cfunction.ext`（16984 B）、`verdload.ext`（18984 B），均为 `MRPGCMAP` + ARM 代码，
  内部字符串包含 `mrc_safeStorage_*`、`mrc_unicodeToGb2312`、`game.ext` /
  `cfunction.ext` / `start.mr` / `shell.mr` 等 Mythroad 固件/加载器符号；它们提供
  原生函数 / 系统能力，但应用主流程入口仍是 `start.mr` Lua 字节码；
- 当前运行结果（`pnpm e2e:real`）：包结构诊断成功；`MrpSession` 选择 Lua 路径，启动
  `start.mr`（93 条 Lua 指令），真实 `.ext` 加载 2 次（`mrc_loader.ext`、`cfunction.ext`，
  cfunction 内部再加载 `game.ext`），120 帧内 40ms 扩展定时器运行、扩展 helper 调用
  46 次；CLI 退出码 0。扩展输出包含 `MEM-I:...` 与
  `mrc_verifyMrpCertificate_V1 as Normal MODE ret = 0 errorcode = 25`（证书校验失败后
  按 Normal MODE 继续，属于已知警告）；
- 现在可显示真实画面：`start.mr` 启动后先显示“我要冒泡”与 `OURPALM` 启动图，随后停在
  “开启声音？”软键提示。`pnpm e2e:real --frames 120 --press 112 --post-frames 360` 在
  该提示处注入一次左软键输入，之后 `cfunction.ext` 继续加载 `game.ext` 并显示植物大战
  僵尸主菜单；该次运行共 480 帧，交互阶段有 120 个真实脏帧、扩展调用从 46 增至 167，
  显存指纹发生变化。主菜单可响应软键 / OK / 指针输入并打开存档 / 读档界面；
- 加载期间 cfunction 还会打印 `Mem-S: WARNING:no memory,need[...]`。这是它用
  `mr_malloc` 建立的约 600 KiB 内部控制内存池耗尽后的告警；当时宿主 8 MiB 堆仍有约
  6.8 MiB 空闲，主菜单仍能加载（ADR-0022 后 host 堆为 6 MiB、扩展 MRC arena 为 2 MiB）。
  该告警目前不阻塞主流程，后续需要与真实设备日志对照；
- 真实扩展使用 `mr_platEx(1204)` 查询 / 切换路径：启动与打开存档界面时调用
  `mr_platEx(1204, "Y")` 取当前路径，再以空串回到 C 盘根目录；文件槽以
  `gzwdzjs.mrp`（包内只读条目）和 `gzwdzjs\植物大战僵尸.sav` 等相对路径打开文件。
  `mr_plat(1106)` 只在启动阶段调用一次，`cfunction.ext` 对该调用的返回值未使用
  （短信中心能力探测），当前无副作用返回不阻塞主流程（ADR-0015）。
- 存档小范围验证（[ADR-0015](./docs/adr/0015-real-ext-paths-and-vfs-saves.md)）：
  主菜单按 F1 打开三槽存档界面时，空存档的 `mr_fileInfo` 返回 8；按 F1 保存会在
  `gzwdzjs/植物大战僵尸.sav` 写入 300 字节（`mr_open` mode=12，`mr_write` 每 4 字节
  一次）。同一份 VFS 重建后，新会话的存档界面 `mr_fileInfo` 返回 1，且会用
  `mr_open(mode=1)` / `mr_seek` / `mr_read` 读取三个槽位的元数据。保存 / 读取过程中
  `Mem-S` 告警仍会反复出现，但没有阻止 300 字节写入和后续读取；完整读档进入关卡与
  Web 刷新后的持久化仍未验证。

### 追加真实样本：反恐特警2 / 超级魂斗罗 / 幻想三国（本地 `.tmp/`，不提交）

三个样本来自 `https://www.gausszhou.top/static/data/roms/mrp/`，仅用于本地验证：

| 样本 | 字节数 | SHA-256 | 包结构摘要 | 参考 vmrp 加载结果 |
|---|---|---|---|---|
| `反恐特警2.mrp` | 308596 | `28b32336736b4979aace2ef9f9bb796e4b81a8448accd10e876d2636b56314f3` | 308 条目 / 308 区块，CRC 有效；`start.mr` + 4 个 `.ext` | 显示“开启音乐?”软键提示 |
| `超级魂斗罗.mrp` | 171864 | `fa596bb0560c76a631d7944a22b05121b5daae38cf3dc3f30fc6be9d4f310de9` | 46 条目 / 46 区块，CRC 无效；重复 `start.mr` + 4 个 `.ext` | 显示“是否开启音乐”软键提示 |
| `幻想三国.mrp` | 123022 | `a3a3ecfd9e9292c90ffb1be97b1290383850ba9d65454f6ece323ffa01ddc91a` | 16 条目 / 16 区块，CRC 有效；`start.mr` + 3 个 `.ext` | 显示“冒泡网游”，离线环境下提示“拨号失败!” |

参考验证使用 `vmrp` 的 Web 构建（`vmrp.js` / `vmrp.wasm` 与参考固件 `cfunction.ext`），
把样本作为 `dsm_gm.mrp` 注入后加载：三个样本都能越过包解析 / Lua 启动并显示上述画面；
“拨号失败!”来自 `vmrp` 的无网络构建，与真实设备有网络时不同。

本模拟器修复过程与结果（[ADR-0016](./docs/adr/0016-startup-budget-and-real-ext-slot-table.md)）：

- 修复前：`反恐特警2` / `超级魂斗罗` 在 1,000,000 指令预算下以
  `RealExtBudgetError` 结束启动（实测启动阶段需要约 10M 指令，`反恐特警2` 的早期帧
  回调需要约 1–2M 指令）；`幻想三国` 的 `game.ext` 调用槽 82
  `mr_closeNetwork` 时抛出 `RealExtUnsupportedSlotError`，同时旧槽名表把 59–62 错位；
- 修复：`MrpSession` 拆分 `startupInstructionBudget`（默认 64,000,000）与
  `frameInstructionBudget`（默认 8,000,000）；`RealExtRuntime` 按参考槽表更正 51–90
  名称并登记网络 / 菜单等占位槽；真实扩展预算耗尽归入 `budget` 故障；
- 修复后（本地 `pnpm e2e:real --sample .tmp/roms/<name>.mrp --frames 120`）：
  三个样本均进入 `running` 并步进 120 帧、无故障，扩展调用计数与定时器运行正常，
  API 追踪缺失 / 失败均为 0；
- Web 宿主验收（无头 Chrome，经文件选择上传样本后按 `Ctrl+Enter` 启动）：
  PvZ、反恐特警2、超级魂斗罗、幻想三国均进入“运行中”并约 60 FPS 步进，Canvas
  有真实像素变化；`幻想三国` 在网络槽假装成功后显示“冒泡网游 / 正在连接服务器”，
  `反恐特警2` / `超级魂斗罗` 显示真实启动画面与软键标签。浏览器端尚未验证完整菜单 /
  关卡流程与音频 / 网络交互。

### 追加真实样本：`490111_240x320_sanguo.mrp`（本地 `.tmp/resources_original/`，不提交）

样本来自本地资源目录，用于复现 Web 宿主的 `App.vue` 运行故障：

- 文件：`.tmp/resources_original/490111_240x320_sanguo.mrp`，505240 字节，SHA-256
  `bcbac32ad7567e1112f0c15db6c8aae9752bfe4faf2f2492f5665e7332c51702`；
- 报障现象：`guest-fault / LuaError`，消息为
  `真实 .ext 执行失败：uc_emu_start 失败：UC_ERR_READ_UNMAPPED（code 6）...（PC=0x6ec444）`；
  初始报告的故障对象里 `pc: 0`、寄存器快照全零；
- 根因与修复链（[ADR-0022](./docs/adr/0022-real-ext-platform-memory-and-private-loader.md)）：
  1. `game.ext` 调用 `mr_platEx(1305)` 查询盘符容量；旧实现返回成功但输出为空，
     Guest 空指针解引用产生 `PC=0x6ec444` 故障；
  2. `.ext` 自带 MRC 分配器与宿主 `mr_malloc` 共用同一 guest 堆并互相覆盖块头，导致
     空闲链表扫描死循环并耗尽启动预算；现改为 host arena（6 MiB）与扩展库 arena
     （2 MiB）互不重叠；
  3. 私有加载器只在 `mr_TestCom1(9)`（cacheSync）阶段把最近读到的 `MRPGCMAP` 镜像搬到
     目标记录头之后；补上该装载语义后扩展正文不再从全零内存执行；
  4. 样本在 `0x4000_0000` 起的固定平台内存中存放并执行代码；按参考平台映射 2 MiB
     （每实例独立、零初始化、可执行）；
- 结果：`node scripts/e2e-real.mjs --sample .tmp/resources_original/490111_240x320_sanguo.mrp --frames 3000`
  进入 `running`，3000 帧无故障；加载 `cfunction.ext`、`download.ext`、`game.ext`、
  `graph.ext`、`skyfont.ext`、`verdload.ext` 六个扩展，API 追踪无未知 / 失败调用；
  输出仍有 `Mem-S: WARNING:no memory,need[...]` 等已知警告，画面目前以启动 / 静态帧为主，
  完整菜单、输入与玩法尚未验证；
- 回归：`pnpm test`（327 个测试）与原有 PvZ、反恐特警2、超级魂斗罗、幻想三国样本的
  `e2e:real` 均继续运行。

### Lua / 固件层本地进展（ADR-0012）

- 已实现 `.mr` chunk 解析、Lua 5.0 VM、基础标准库与 Mythroad 固件 API 层
  （`packages/mrp/src/lua/`）：`_com` / `_strCom` / `GetSysInfo` / `_t` / `_gc` /
  `_error` / `Exit`、`TimerStart` / `TimerStop`、`file`、绘制全局与
  `string.subV` / `string.pack` / `string.unpack`；
- 通过可注入的 `extensions` 模拟桥（不执行 ARM），PvZ 专属 `start.mr`（解压 3787 B）
  在本地完整执行 93 条指令且未调用 `Exit`：`_strCom(601, "mrc_loader.ext")` →
  `_strCom(800, ..., 0)` 返回 3 → `_strCom(801, "", 1)` → 解析 cfunction 指针后
  `_strCom(800, {ptr,len}, 0)` 返回 0 → `_strCom(801, {1,vmver}, 6)` →
  `_strCom(801, "", 0)` → `_strCom(801, packed, 1)`；
- 公开样本 `helloworld.mrp` 的通用 `start.mr` 同样在模拟桥下完整执行（70 条指令，
  未调用 `Exit`），说明该路径不局限于 PvZ；
- 复现：`pnpm lua:mrp .tmp/roms/植物大战僵尸.mrp`（模拟 `.ext` 桥，需先 `pnpm build`，
  样本不提交）；真实 ABI 路径使用 `pnpm e2e:real`；
- 真实 `.ext` 150 槽 ABI 运行时已实现（`packages/mrp/src/realExt.ts`），包括
  `_mr_c_internal_table` 数据项、MD5 113–115、`_mr_readFile` 的 `$` ram 文件与同步
  gzip、定时器、基础内存 / 字符串 / 文件槽；`MrpSession` 已接入 Lua 路径
  （`packages/mrp/src/lua/sessionBackend.ts`，ADR-0013）；
- 真实文件槽已按 `mr_platEx(1204)` 的工作目录解析，并通过 `LuaSessionBackend` 的
  共享适配器接入会话 VFS：读优先 VFS、回退包内只读条目，写 / 删除走 VFS 并可经
  `SandboxStorage` 写穿；PvZ 的 300 字节存档可写入并在重建的 VFS 中被读到
  （[ADR-0015](./docs/adr/0015-real-ext-paths-and-vfs-saves.md)）。Web 宿主已注入持久化
  `SandboxStorage` 适配器（内存缓存 + 异步落盘，按包内容哈希隔离命名空间，OPFS → IndexedDB → 内存），
  刷新页面后存档可保留（[ADR-0025](./docs/adr/0025-web-host-sandbox-storage-persistence.md)）；
- 真实音频 / 震动槽 55–58 已接通（ADR-0026）：`RealExtRuntime` 新增同步
  `RealExtAudioPort`，槽处理器转发参数、读 Guest 内存，端口抛错 / 读失败返回 `-1` 不中断
  Guest，未注入端口时仍假装成功；`WebAudioSink` 以独立 `AudioBufferSourceNode` 通道播放
  PCM/WAV/MP3，AMR/未知类型**同步返回 `-1`**（不假装播放），震动经
  `navigator.vibrate`；Worker 路径经 `ext-sound` / `ext-shake` transfer 消息回主线程，端口按
  类型同步拒绝 AMR，Local 路径同线程把宿主返回值原样透传，宿主音频关闭时播放 / 震动
  返回 `-1` 并停声停震。ARM 回归与宿主 Fake 测试覆盖转发、循环、停声、解码失败与无端口兼容；
  `dataLen` 上限为 `maxInputBytes`（默认 256 KiB，8 kHz PCM 约 16 秒）；
- 真实样本的音乐实测全部是 MIDI（`type=0`，载荷以 `MThd` 开头），因此宿主自带
  SMF 解析与离线合成（ADR-0027）：`apps/web/src/midi/smf.ts` 有界解析（轨道 / 事件 /
  时长上限、VLQ ≤ 4 字节、chunk 长度先校验），`synth.ts` 以确定性波表加法合成渲染成
  两条 Float32 声道（GM 16 个音色族 → 8 组谐波、固定 ADSR、等功率声像、复音上限 32、
  默认最长 60 秒），再由 `WebAudioSink` 当普通整段缓冲经 `AudioBufferSourceNode` 播放，
  `loop` 照常透传。MIDI 因此从「同步 `-1`」改为「解析 / 渲染成功返回 0、失败返回 `-1`」，
  `isExtSoundPlayable` 纳入 MIDI；AMR(3) 与未知类型仍明确失败。实测渲染成本：545 B /
  61 音符 / 7.3 秒曲目 36 ms，10873 B / 1319 音符 / 41.3 秒曲目 205 ms（44.1 kHz）；
  `App.vue` 的 `onExtSound` / `onExtShake` 现在把端口返回值原样回传，MIDI 失败可同步到 Guest；
- 仍缺：真实网络能力（81–90 目前为离线假成功占位，见 ADR-0020）、宿主菜单 / 对话框 /
  编辑框 UI（69–77 为占位）、槽 147 / 148（`mr_transbitmapDraw` / `mr_drawRegion`）、
  内部表 Lua C API 函数项、真实证书校验与 `mr_plat(1106)` 语义；`_strCom(500–502)`
  等扩展 API 也仍未补齐。`pnpm e2e:real` 现已能验证四个样本的启动、真实画面、软键输入
  与脏帧，但真实浏览器内整段声音的主观试听与完整读档 / 玩法流程仍待手工验证。
- 浏览器音频验收已做（非人工听感）：无头 Chrome 不加 `--mute-audio` 加载 `apps/web/dist`、
  经 CDP 导入真实样本并走功能机软键启动，同时用 `parec` 录 PulseAudio 系统输出做机器判定。
  5 个样本里 4 个会调 `mr_playSound`，**全部录到音乐**，页面内 `AudioBufferSourceNode`
  探针的时长（7.304 / 41.290 / 20.576 / 32.653 / 60.000 s）与 Node 侧合成器渲染结果逐项
  吻合且 `loop=true`；幻想三国本来就不调 `mr_playSound`。该验收依赖本地 Chrome /
  PulseAudio 与 `.tmp/` 真实样本，**未进 CI**；主观音色 / 音量平衡与震动尚未人工确认。

> 真实 MRP 现已越过 `UNSUPPORTED_START_MR`，并能启动、显示真实主菜单、响应软键 /
> 指针输入；阶段 8 的最低“真实样本进入可交互画面”验收已出现可复现证据。整段音频与震动
> 已接通（ADR-0026），真实样本的 MIDI 已在浏览器内录制系统输出做机器验收（ADR-0027，
> 主观音色与震动仍未人工确认），网络、存档的完整读档和完整玩法仍待验证，
> 阶段 8 保持部分完成，详见 [ROADMAP.md](./ROADMAP.md)、
> [ADR-0013](./docs/adr/0013-real-ext-abi-runtime.md)、
> [ADR-0014](./docs/adr/0014-real-ext-graphics-input-bridge.md) 与
> [ADR-0012](./docs/adr/0012-mythroad-lua50-runtime.md)。

### 本地复现命令

```bash
mkdir -p .tmp/samples
curl -L -o .tmp/samples/helloworld.mrp \
  https://raw.githubusercontent.com/jsz0402-hash/mrptool/main/samples/helloworld.mrp
pnpm inspect:mrp .tmp/samples/helloworld.mrp
pnpm build
pnpm lua:mrp .tmp/roms/植物大战僵尸.mrp                  # Lua / 固件层（模拟 .ext 桥）
pnpm trace:mrp .tmp/samples/helloworld.mrp --frames 5      # 合成 ARM / API 追踪路径
pnpm e2e:real                                             # Lua + 真实 .ext ABI；PvZ 启动并步进 120 帧，exit 0
pnpm e2e:real --frames 120 --press 112 --post-frames 360  # 追加软键输入；主菜单 / 真实脏帧检查
```

## 3. 黑盒 API 追踪器

- `ApiTracer`（`packages/mrp/src/apiTracer.ts`）常驻挂在 `AbiBridge.onApiCall` 上，
  对每条 `ApiCallRecord` 做有界聚合：
  - **缺失 / 未实现 API**：`name === null` 的记录按 `(index, address)` 聚合调用次数、
    首次 / 最近序号（真实 MRP 调用未注册跳板槽位时产生）；
  - **失败调用**：已知 API 的参数 / 返回地址 / 执行异常按 `(name, error)` 聚合；
  - **使用统计**：每个 API 的调用次数、失败次数、最近返回值 / 错误、最近序号；
  - 聚合表上限：未知 API 256 条、失败类别 64 条，溢出计入 `droppedRecords`；
- 会话接口：`session.tracer`、`session.tracer.format()`、`diagnostics().apiTrace`；
  诊断报告与 CLI 可直接输出可读中文报告；
- CLI：`pnpm trace:mrp <file.mrp> [--frames N] [--budget N] [--json]`；
- 合成测试：`packages/mrp/test/apiTracer.test.ts`、`packages/mrp/test/session.test.ts`
  （调用未注册跳板 33 自动记录 `trampoline[33]` 并触发 `UNKNOWN_API`）。

## 4. 性能基线

### 4.1 测量方法

- 工具：`pnpm profile:mrp <file.mrp> [--frames N] [--budget N] [--json]`
  （`scripts/profile-mrp.mjs`，需先 `pnpm build`）；
- 假时钟固定帧间隔 16.67ms，逐帧 `session.step()`，用 `performance.now()` 测量：
  - `perFrame.stepMs`：每帧 `step` 墙钟耗时（含定时器、绘制 API、显存提交、音频刷新）；
  - `perFrame.framebufferFlushMs`：包装 `session.framebuffer.flush` 统计的显存回写耗时；
  - `memory`：`process.memoryUsage()`（heapUsed / rss / external）；
  - `diagnostics.trace`：API 黑盒追踪汇总；
- 基准样本：`tests/fixtures/bench.mrp`（`pnpm bench:mrp` 生成）——主程序注册 16ms 周期
  定时器，每帧回调执行 12 次 `mr_fillRect(0, y, 240, 2, color)`（200 帧 = 2400 次绘制
  API + 2400 次 flush + 1 次 `mr_timerAdd` = 2401 次 API 调用）。

环境：Linux 6.8.0-149-generic x86_64；Node v24.24.0；pnpm 10.34.3；
Google Chrome 149.0.7827.53（headless）；每次运行 200 帧、重复 3 次取均值。

### 4.2 结果（帧模拟与显存提交）

| 指标 | 优化前（3 次均值） | 优化后（3 次均值） | 变化 |
|---|---:|---:|---:|
| 每帧 `step` 均值 | 0.3534 ms | 0.3344 ms | −5.4% |
| 每帧 `step` p50 | 0.2490 ms | 0.2433 ms | −2.3% |
| 每帧 `step` p95 | 0.6927 ms | 0.6753 ms | −2.5% |
| 每帧 flush 均值（2400 次/200 帧） | 0.0714 ms | 0.0415 ms | **−41.9%** |
| 每帧 flush p95 | 0.1306 ms | 0.0651 ms | **−50.2%** |
| 进程 RSS（示例运行） | ≈170.6 MB | ≈168.1 MB | ≈持平 |
| `heapUsed`（加载后 / 200 帧后） | ≈12.98 / 13.94 MB | ≈12.99 / 13.77 MB | ≈持平 |

优化内容（P2 热点）：`VgaFrameBuffer.flush()` 改为复用预分配的整屏回写缓冲
（小端平台使用 `Uint16Array` 批量复制，非小端回退 `DataView`），消除每次 flush 的
临时 `Uint8Array` / `DataView` 分配；小区域按行写入复用缓冲的切片。该改动被
`packages/runtime/test/framebuffer.test.ts` 的像素 / 脏区 golden 测试覆盖。

### 4.3 浏览器帧率基线

- 页面：测试样本 `hello.mrp` 手动加载运行；Canvas 240×320 缩放上屏；无头 Chrome
  （`--headless=new --disable-gpu --window-size=1280,900`）通过 CDP 读取顶栏
  `data-testid="fps"`；
- 结果：约 3 秒内稳定 **60 FPS**（rAF + Worker tick + 像素转移，演示样本空闲帧无绘制提交），
  页面无异常；`data-testid="fps"` 每秒更新一次（500ms 窗口平滑）。
- 说明：无头环境的 FPS 依赖机器负载；该数值用于确认主循环未阻塞，而非精确 benchmark。

### 4.4 复现

```bash
pnpm bench:mrp
pnpm build
for i in 1 2 3; do
  pnpm profile:mrp tests/fixtures/bench.mrp --frames 200 --json
done
```

## 5. 已知限制与后续方向

1. **真实 MRP 启动与画面**：Mythroad Lua 5.0 VM / 固件 API 与真实 `.ext` 150 槽 ABI
   已接入 `MrpSession`（ADR-0012 / ADR-0013），真实图形 / 输入槽与 Web 显存 / 输入桥接
   也已接入（ADR-0014）；PvZ 可显示主菜单并响应软键 / 指针输入，反恐特警2 / 超级
   魂斗罗 / 幻想三国在提高启动 / 帧预算并补槽表后也可加载并运行（ADR-0016）。真实
   整段音频 / 震动槽 55–58 已接通 Web 播放与震动端口（ADR-0026），真实样本下发的
   MIDI 由宿主侧 SMF 合成器渲染后播出（ADR-0027），仅 AMR 明确失败，
   真实网络能力、宿主 UI 槽、槽 147 / 148、内部表 Lua C API 函数项与证书校验仍未实现；
   存档读写与完整玩法未验证。
   文件槽路径与存档写入已接入会话 VFS（ADR-0015），PvZ 存档可跨同一份 VFS 读取，
   Web 宿主刷新持久化已由 ADR-0025 适配器覆盖，但完整读档进入关卡仍未验证。
2. **真实 `.ext` 重定位与上下文**：真实 150 槽 ABI 已按 `MRPGCMAP` + 入口 `+8` 执行
   并可由 host → guest 调用；但 ELF 头部 / 符号重定位、`cfunction.ext` 的证书校验
   与实际固件字段仍需按真实样本继续核对，合成 v1 `.ext` 约定保持不变。
3. **真实 HLE API 清单**：当前同时存在 33 个合成 HLE API 与真实 150 槽 ABI 的基础槽
   子集（内存 / 字符串 / 文件 / 定时器 / MD5、图形 / 输入、震动 / 整段声音 55–58 等）；
   菜单 / 对话框 / 编辑框与网络 81–90 为离线假成功占位，真实网络 / Lua C API 槽尚未补齐，
   追踪器已能按真实槽号记录并映射已登记名称。
4. **资源解码与输入键码**：BMP / MID 等资源仍以原始字节存放在 VFS；合成路径继续使用
   `MRP_INPUT_EVENT` / `MRP_NETWORK_EVENT`，真实 ABI 路径把输入映射为 Mythroad
   `mr_c_event_st`（软键 / 方向 / OK / 指针）。Web 端的文字依赖
   `OffscreenCanvas` 字形提供者或包内 `system/gb16.uc2`，Node 无提供者且无字库时文字为空。
5. **网络**：浏览器不能开原始 TCP，合成 Socket 由 WebSocket 承载（ADR-0008）。

## 6. 阶段 8 验收状态

- ✅ P0 黑盒追踪器：已实现、常驻会话、CLI + 诊断集成、合成测试；
- ⚠️ P1 典型样本验证：合成样本启动 / 渲染 / 输入 / 异常退出已覆盖；真实 PvZ 样本
  已经由 Lua + 真实 `.ext` ABI 启动、显示启动图 / 主菜单并响应软键 / 指针输入
  （`e2e:real --press 112 --post-frames 360` 有真实脏帧与扩展调用增长）；反恐特警2 /
  超级魂斗罗 / 幻想三国在修正启动预算与槽表后可加载并运行 120 帧，Web 无头验收可
  运行到约 60 FPS（ADR-0016）；真实文件槽按工作目录解析并接入会话 VFS，PvZ 存档
  写入与跨 VFS 读取已有小范围验证（ADR-0015）；整段音频 / 震动已接通（ADR-0026），真实
  样本的 MIDI 已在浏览器内用无头 Chrome + PulseAudio 录制系统输出做机器验收（4 个样本
  均录到音乐，探针时长与 Node 侧渲染吻合，脚本未进 CI），但主观音色与震动尚未人工确认；
  网络真实能力、宿主 UI、完整读档与完整玩法尚未验证，因此该项保持进行中；
- ✅ P1 `COMPATIBILITY.md`：本文件；
- ✅ P1 性能基线：`scripts/profile-mrp.mjs` + 上述可复现数据 + 浏览器 FPS；
- ✅ P2 热点优化：显存回写复用缓冲（flush 均值降低约 42%）。

**结论**：阶段 8 的最低“真实样本进入可交互画面”验收已有可复现证据（PvZ 可显示真实
主菜单并响应输入），真实 `.ext` ABI、Lua 路径会话接入、真实图形 / 输入槽与 Web 显存 /
输入桥接、文件槽路径语义与会话 VFS 存档写入、启动预算与真实槽表补齐均已落地
（ADR-0015 / ADR-0016），四个本地真实样本可加载并运行；整段音频 / 震动已接通到 Web 层
（ADR-0026），网络真实能力、宿主 UI、完整读档流程、内部表 Lua C API、证书校验与完整玩法
仍需继续，因此阶段 8 整体保持部分完成，
未将路线图阶段 8 标记为完成。
