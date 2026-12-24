# 后续扩展评估：插件隔离与平台 API 覆盖

本文件对应阶段 9 的「后续扩展评估」条目，记录若未来扩展闭源插件 / 更多平台能力
时的技术边界、许可证风险与建议路线；当前版本不包含任何闭源插件加载机制。

## 1. 闭源插件的隔离边界

### 1.1 许可证层面

- 本项目以 **GPLv2** 发布（见 [LICENSE](../LICENSE)）。动态加载与核心进程同地址
  空间的闭源插件可能被认定为 GPL 意义上的衍生作品；通过独立进程 / Worker /
  网络协议通信的插件是否构成衍生作品在司法上仍有不确定性。
- 因此：
  - 仓库不提供任何闭源插件 ABI 或加载器；
  - 若未来引入插件，建议先取得法律意见，并优先选择「独立进程 / 独立分发 +
    明确通信协议」的隔离形式，而不是 `dlopen` 式同进程调用；
  - 插件接口文档与 API 头文件若以 GPLv2 发布，需明确独立模块的许可证兼容政策
    （例如采用 GPLv2 兼容许可证或独立可执行文件的聚合分发）。

### 1.2 技术隔离（建议方案）

| 边界 | 当前状态 | 建议扩展 |
|---|---|---|
| 不可信 `.mrp` / `.ext` | 已隔离：不 `eval` / `new Function`，Guest 仅在 Unicorn ARM 沙箱内执行；零页不映射；返回地址校验；指令预算；重入队列 | 保持；新增任何 HLE API 都必须走 `AbiBridge` 预算与 `GuestFaultError` 捕获 |
| 模拟器与页面 | 已隔离：`MrpSession` 运行在 Web Worker，仅通过 `protocol.ts` 消息通信；帧像素 `ArrayBuffer` 转移；Worker 不接触 DOM | 插件若要接触宿主能力，只能经主线程显式授予的能力消息，不直接注入 Worker 全局对象 |
| 插件权限 | 无插件机制 | 采用「能力声明 + 消息白名单」：插件只收到主线程转发的最小能力（例如只读 VFS 命名空间、受控网络端口），不得读取页面 DOM / 任意网络 |
| 资源上限 | 已有：指令预算、最大事件数、Socket 数 / 环形缓冲、gzip 输出 64 MiB 上限、样本文件 64 MiB 上限、存储 ID 白名单 | 插件进程额外设置内存 / 消息速率 / 超时上限，并为每个插件独立 Worker 或跨源 iframe，崩溃不影响主会话 |
| 崩溃隔离 | Worker 内 Unicorn 异常转 `SessionFault`；Worker 失败主线程仍有本地回退 | 插件独立 Worker + 心跳超时；损坏插件只导致自身 Worker 重启，不污染会话状态 |

### 1.3 被否决的形态

- 同进程加载任意原生 `.node` / `.dll` / `.wasm`：绕过 GPL 边界与沙箱，无法给出内存
  与权限保证；
- 在页面主线程执行插件代码：阻塞 UI 且可访问 DOM / 存储，破坏当前「只有 `apps/web`
  接触浏览器 API」的边界。

## 2. 更多平台 API 覆盖

### 2.1 当前覆盖（33 个合成 HLE API，契约见
`packages/runtime/test/abiContract.test.ts`）

- 堆 / 内存：`mrc_malloc`、`mrc_free`、`mrc_memcpy`、`mrc_memset`、`mrc_memmove`、
  `mrc_memcmp`；
- 图形：`mr_clearScreen`、`mr_setPixel`、`mr_drawLine`、`mr_drawRect`、
  `mr_fillRect`、`mr_drawBitmap`、`mr_drawText`；
- 定时 / 事件：`mr_timerAdd`、`mr_timerCancel`、`mr_eventRegister`；
- 基础：`mr_exit`、`mr_strlen`、`mr_strcmp`、`mr_strcpy`、`mr_resourceSize`、
  `mr_resourceRead`；
- 音频：`mr_audioStart`、`mr_audioWrite`、`mr_audioStop`、`mr_audioSetVolume`；
- 网络：`mr_socket`、`mr_connect`、`mr_getSocketState`、`mr_send`、`mr_recv`、
  `mr_closeSocket`、`mr_getSocketError`。

### 2.2 覆盖优先级建议

1. **真实 MRP 主程序运行层的剩余缺口（最高优先）**：真实商业样本的 `start.mr` 是
   Mythroad Lua 字节码、`cfunction.ext` 是 `MRPGCMAP` + ARM 扩展（见
   [COMPATIBILITY.md](../COMPATIBILITY.md) 与 ADR-0009）。Lua VM / 固件层、真实
   150 槽 ABI、图形 / 输入槽与 Web 显存 / 输入桥接已经接入（ADR-0012 / 0013 /
   0014）；下一步应补齐：
   - 真实网络槽与真实资源（BMP / MID 等）的语义对齐（真实音频 / 震动槽 55–58 已由
     [ADR-0026](./adr/0026-real-ext-audio-shake-port.md) 接通，MIDI 由宿主侧 SMF 合成器
     渲染（[ADR-0027](./adr/0027-host-side-smf-midi-synthesis.md)），AMR 仍缺浏览器解码器）；
   - `_mr_c_internal_table` 的 Lua C API 函数项、证书校验与完整存档读写；
   - 继续利用 `ApiTracer` 的未注册跳板记录与 `recentCalls` 补齐真实固件函数指针表；
2. **真实资源解码**：`bmp` / `bmp256` / `mid` 等资源目前按原始字节存入 VFS；需要
   宿主或 HLE 层解码与字体 / 音频语义对齐；
3. **文件系统与持久化**：VFS 已有内存 / `SandboxStorage` 端口；可把 OPFS /
   IndexedDB 后端接入 VFS 持久化（当前样本库已有 OPFS / IndexedDB）；
4. **更多设备能力**：振动、传感器、SIM / 系统信息等通常属于真机固件 API，需
   先有真实样本追踪依据再定义合成 HLE，避免无依据扩张契约；
5. **网络协议**：浏览器只能通过 WebSocket / `fetch` 通信，真实 TCP / UDP 类应用
   需要代理协议转换层；在 ADR-0008 的限制下评估。

### 2.3 API 扩展纪律

- 新 HLE API **只能追加**在注册表末尾（`0x0001_0000 + index * 4`），以保持既有
  跳板地址与已提交合成样本兼容；
- 同步更新 `packages/runtime/test/abiContract.test.ts`、`packages/runtime/README.md`、
  合成样本生成脚本（若引用新地址）与 `NOTICE`（若引入第三方代码）；
- 每个新 API 必须有契约测试、错误码 / 参数校验与至少一个合成样本端到端测试；
  未实现 API 由 `ApiTracer` 统计为缺失跳板调用，作为优先级依据。

## 3. 结论

- 当前版本在 GPLv2 与 Web-only 约束下，将插件与不可信输入隔离在「ARM Guest 沙箱
  + Worker 消息协议」内，不提供闭源同进程插件入口；
- 平台 API 覆盖的真实瓶颈是阶段 8 记录的 Lua 字节码 / 固件运行层缺失，而不是
  合成 HLE 数量；后续扩展应先解决该运行层与真实格式，再按追踪数据补齐 API。
