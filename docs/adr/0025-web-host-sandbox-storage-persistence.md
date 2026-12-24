# ADR-0025：Web 宿主 SandboxStorage 持久化适配器（内存缓存 + 异步落盘）

- 状态：接受
- 日期：2026-12-24
- 关联：落实 [ADR-0015](./0015-real-ext-paths-and-vfs-saves.md) 的后续项（“后续把沙盒存储接到 Worker 会话”）；不修改 ADR-0002 的分包与依赖方向

## 背景

ADR-0015 已经在核心会话层接通了路径语义与会话 VFS：`MrpSession.create` 接受可选的 `vfs`，`VirtualFileSystem({ storage })` 在配置了 `SandboxStorage` 时写穿，真实文件槽与 Lua 文件库共用同一适配器，因此存档可跨会话保留。但 `apps/web` 两条宿主路径（`LocalEmulatorClient` 与 Worker 内的 `SessionWorkerHost`）在此之前都未传 `vfs`，每次加载都创建仅本次会话有效的内存 VFS，刷新页面即丢档。ADR-0015 明确把结论收敛为待办：“Web 端的存档刷新页面后仍会丢失，需后续把沙盒存储接到 Worker 会话（或主线程预加载后传入）”。

难点在于接口形状不一致：`SandboxStorage` 是同步接口（`packages/pal/src/storage.ts`），而浏览器持久化存储 OPFS / IndexedDB 都是异步的；同时会话可能运行在 Web Worker 中，无法与主线程共享内存对象。因此需要一个转换层，而不是把浏览器 API 渗进核心包。

## 决策

### 1. 在 `apps/web` 内新增适配器，不新增 workspace 包

- 新增 `apps/web/src/sandboxStorage.ts`（浏览器宿主专属模块，核心包继续 DOM-free）；依赖 `VirtualFileSystem` / `SandboxStorage` 的方向为 `apps/web → @gausszhou/mrp`，与既有方向一致，不修改 ADR-0002 的六包划分。
- `apps/web/test/sandboxStorage.test.ts` 用 Vitest 在 Node 中覆盖适配器、Local 路径与 Worker 路径三层回归；真实浏览器端 OPFS / IndexedDB 的最终往返由 `web-shell` / `web-store` e2e 间接覆盖。

### 2. 同步接口、异步落盘：内存缓存预加载 + 整快照合并写盘

- `CachedSandboxStorage` 是同步 `SandboxStorage` 实现：打开时从后端预加载某命名空间的全部文件到内存缓存；`write` / `remove` 只改缓存并标记脏路径（按路径递增版本号）；`read` / `list` 命中缓存并返回副本，防止调用方修改内部字节。
- 脏标记经微任务合并调度后异步把整份命名空间快照写回后端（`flush` 串行化在 `Promise` 链上）。落盘成功时只清除“快照版本仍等于当前版本”的脏路径，落盘进行中新写入的路径保留脏标记并继续递归落盘；落盘失败时拒绝并保留全部脏标记，供下一次 `flush` 重试，并通过 `onError` 通知宿主。并发自动调度与显式 `flush` 共用同一条串行链，不会重复写同一快照。
- Guest 经会话 VFS 的每次小分片 `mr_write` 因此只触发缓存更新与一次合并落盘，不放大 IO。

### 3. 按包内容隔离命名空间，探测顺序 OPFS → IndexedDB → 内存

- 命名空间由 `packageNamespace(packageBytes)` 给出：默认 SHA-256 十六进制前缀 `pkg-<hex>`（`crypto.subtle.digest`），无 `subtle`（非安全上下文）时回退到 FNV-1a 双指纹 `pkg-fnv-…`。不同 `.mrp` 的同名文件互不串档，同一包在任何会话重开都能恢复存档。`subtle` 不可用时抛错回退的全量指纹命名空间与 SHA-256 命名空间互不兼容——切换回安全上下文后旧存档不可见，该降级只发生在无持久化后端的环境里，内存后端同样会丢失，因此不视为回归。
- 后端探测（`openSandboxStorage`）：默认依次尝试 OPFS（`navigator.storage.getDirectory()`，命名空间目录下单文件 `vfs.json`，路径→base64）、IndexedDB（`mrp-emulator-vfs` 库、每命名空间一条记录、原始字节无 base64 膨胀）、内存；任一失败自动降级，最终退到内存。`CachedSandboxStorage.backend` 暴露实际后端供诊断。
- `openSandboxStorage` 可经 `prefer` / `memoryOnly` / 注入 `opfsStorage` / `indexedDbFactory` / `onError` 配置；Node 测试里默认顺序在无 OPFS 句柄时降级内存。

### 4. 注入点：两条宿主路径在 load 时预加载，dispose / 切样本前落盘

- 工厂入口 `createPersistentSessionVfs(packageBytes, options?)` 返回 `{ storage, vfs, flush }` 句柄，`vfs` 直接作为 `MrpSessionOptions.vfs` 传入。
- `LocalEmulatorClient` 与 `SessionWorkerHost` 都新增可选的 `createSessionVfs` / `sandboxStorage` 选项注入测试或宿主定制；生产代码使用默认的 `createPersistentSessionVfs`。
- `load` 流程：先 `await` 释放当前会话（含落盘），再按新包新建句柄并注入；包字节拷贝一份传入，避免调用方复用同一 `Uint8Array` 缓冲区在计算命名空间期间被改写。
- 会话创建失败时短暂句柄先 `flush()`（吞错）再抛原错，避免把落盘错误掩盖建会话错误。
- `LocalEmulatorClient.dispose()` 触发异步落盘并把失败经 `onError` 上报“存档落盘失败”；Worker 路径的 `dispose` 命令则 `await` 落盘，队列内路径才保证回合之间不丢档；`SessionWorkerHost.dispose()` 为不可等待的卸载场景，同样异步落盘并经错误协议上报。`localClient` 暴露 `sessionVfs` getter 便于诊断与测试。
- 适配器本身不知道 Guest 会话；所有“何时落盘”的决策在宿主客户端层统一。

## 后果

正面：

- Web 端存档跨刷新保留：同一 `.mrp` 重新打开时预加载恢复，PvZ 的 300 字节存档写入后跨会话可读（ADR-0015 的本地手工验证已覆盖 VFS 层，Web 端刷新往返由本 ADR 的回归测试覆盖适配器 / 客户端两层）。
- 同步 Guest 接口不变，核心包仍 DOM-free、Node 可测；适配器内部的异步只发生在宿主侧落盘与 `flush` 等待点。
- Guest 写入被合并为整快照落盘，调用频率与落盘频率解耦；落盘失败可见（`onError` / 错误协议），不静默假装已保存。

负面／代价：

- 整快照读写对大存档有线性成本：命名空间越大，单次落盘与预加载越重。当前小存档（数百字节）无影响；大文件分片写入的场景仍按 ADR-0015 所述“必要时改为关闭 / 刷写时批量持久化”再优化。
- 无可用持久化后端（隐私模式 / 非安全上下文 / `memoryOnly`）时静默退回内存语义，刷新仍丢档，只能通过 `backend` 字段与诊断发现；SHA-256 不可用时的 FNV 回退命名空间在切回安全上下文后不可见。
- Worker 路径的 `dispose` 命令改为等待落盘（`await flush`）才回复 `stopped`，切样本 / 停机延迟受单次落盘耗时影响；不可等待的 `dispose()` 卸载路径无法保证页面关闭瞬间在途落盘完成，依赖自动调度先行合并落盘降低概率。
- 进程内若同一包以 Local 与 Worker 两条路径同时打开，两个 `CachedSandboxStorage` 各自持有缓存副本，后写者整快照覆盖先写者——当前单会话宿主不存在该并发，未来多实例需改为共享后端锁。

## 被否决的备选

| 备选 | 否决理由 |
| --- | --- |
| 在 Web 宿主直接使用 `localStorage` 作为 `SandboxStorage` | 同步接口虽匹配，但 Worker 中无法访问 `localStorage`，且绕过既有 OPFS / IndexedDB 策略；ADR-0015 已否决 |
| 把同步接口改为异步并贯穿 `VirtualFileSystem` / 固件层 | 需要重写真实文件槽的同步 ABI 语义（Guest 等待返回值），改动面远超宿主层；缓存适配层已能满足同步契约 |
| 每次写入直接透传后端（逐路径异步写） | OPFS / IndexedDB 都需句柄往返与事务开销，Guest 每 4 字节一次 `mr_write` 会把落盘放大到上万次；整快照合并只需一次 |
| 主线程预加载、序列化后传入 Worker | 存档在会话生命周期内持续变化，Worker 仍需回传整份快照才能落盘；本适配器在 Worker 内直接运行，同一份代码覆盖 Local 与 Worker 两条路径 |
| 以包文件名（而非内容哈希）作命名空间 | 同名不同内容（重打包 / 改版）会串档；包名还需做路径转义。内容哈希天然隔离，代价是同游戏不同版本互不继承存档——与“同一 `.mrp`”的语义一致 |
