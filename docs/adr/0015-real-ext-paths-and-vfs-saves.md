# 真实 `.ext` 路径语义、会话 VFS 与存档持久化

## Status

accepted（扩展 [ADR-0013](./0013-real-ext-abi-runtime.md) 与
[ADR-0014](./0014-real-ext-graphics-input-bridge.md)；真实文件槽的路径解析与
会话 VFS 写穿已接入，`mr_plat(1106)` 的语义仍按已知限制保留）

## 背景

ADR-0014 之后，PvZ 已经能显示真实主菜单并响应输入，但存档路径仍不完整：

- PvZ 在启动和打开存档界面时反复调用 `mr_platEx(1204, "Y")` 查询当前路径、
  以空串回到根目录，再用相对路径打开 `gzwdzjs.mrp` 与
  `gzwdzjs\植物大战僵尸.sav`；当时的实现把 1204 当作无副作用调用。
- `LuaSessionBackend` 只把 `.mrp` 包内条目放在只读的 `Map` 里，`RealExtRuntime`
  的文件写入只更新自己的缓存，未写入 `MrpSession` 的 VFS，也没有接
  `SandboxStorage` 写穿；新会话看不到旧会话的存档。
- 本地 PvZ 验证中，新存档的 `mr_fileInfo("gzwdzjs\植物大战僵尸.sav")` 从 8
  变成 1，按 F1 保存会把 300 字节写入该文件；旧实现只在当前运行时缓存里成功，
  无法复现“退出后重新进入会话还能读档”。同一路径下
  `mr_plat(1106)` 只调用一次，`cfunction.ext` 的反汇编显示其返回值未被使用，
  属于短信中心能力探测，不阻塞存档。

## 决策

1. **真实文件槽的工作目录解析放在 `RealExtRuntime` 内**：
   - 默认工作目录为 `c:/`；相对文件名先与当前目录拼接，统一 `\` → `/`，
     折叠空段 / `.` / `..`；`..` 不得逃出当前盘根目录，解析失败时文件槽返回
     失败而不是把路径交给宿主；
   - `C:/` 映射到 VFS 根，`A:/`、`B:/`、`X:/` 分别映射到 `a/`、`b/`、`x/`
     前缀；传给 `RealExtFileSystem` 的路径是解析后的相对路径（不带前导 `/`）；
   - `RealExtFileSystem` 增加可选的 `remove`，使 `mr_remove` / `mr_rename`
     能同步到 VFS；`mr_open` 的截断 / 创建路径通过现有缓存与文件系统语义
     保持一致。
2. **`mr_platEx(1204)` 实现参考固件的路径切换语义**：
   - `Y` / `y`：把当前路径（如 `c:/saves/`）写入宿主持有的 guest 缓冲区，
     回填 `output` 指针与 `output_len`；
   - `Z` / `z` 与空串：回到初始的 C 盘根目录；`X` / `x`：隐藏盘；
     `A:/`、`B:/`、`C:/`：切换盘符与目录；未知输入返回忽略；
   - 其余 `mr_platEx` code 暂保持原有行为；`mr_plat(1106)` 继续按无副作用返回，
     并记录为已知限制（PvZ 当前不依赖其返回值）。
3. **会话 VFS 成为 Lua / 真实 ABI 路径的唯一文件存储入口**：
   - `MrpSession.create` 把已有的 `runtime.vfs` 传给 `LuaSessionBackend`；
   - `LuaSessionBackend` 构造共享的 `RealExtFileSystem` 适配器：读优先 VFS，
     找不到时回退到只读的包内条目；写 / 删除走 VFS，VFS 配置了
     `SandboxStorage` 时自然写穿持久化；
   - 未传 `vfs` 直接创建 `LuaSessionBackend` 时使用仅本次会话有效的内部 VFS，
     保持独立使用与测试的简单性；
   - `MythroadFirmware` 与 `RealExtRuntime` 共用同一适配器，因此 Lua 文件库和
     真实扩展文件槽看到同一组文件。
4. **以自造扩展和会话测试锁定行为**：
   - `packages/mrp/test/fileExt.ts` 提供只依赖 150 槽 ABI 的最小写文件 / 查询
     路径 / 查询文件信息 ARM helper；
   - `realExt.test.ts` 覆盖路径切换、`Y` 查询、空串复位、A 盘前缀、越界 `..`
     拒绝与 `mr_fileInfo`；
   - `sessionLua.test.ts` 用 `start.mr` → `_strCom(800/801)` 触发真实文件写入，
     验证写入会话 VFS 并落入 `SandboxStorage`，重建 VFS 后仍可读取。

## 后果

- 宿主向 `MrpSession` 提供带 `SandboxStorage` 的 `VirtualFileSystem` 时，真实
  `.ext` 的存档可跨会话保留；PvZ 的存档界面能在新会话中通过 `mr_fileInfo`
  看到已有存档并读取其槽位元数据。未提供存储时，存档仅在当前会话内有效。
- 路径解析在进入文件系统前完成，不可信 `.ext` 无法用 `..` 逃出 VFS 根；
  非法路径按不存在 / 失败返回，不会把宿主路径暴露给 guest。
- 本次只在核心会话层接通 VFS；`apps/web` 目前尚未注入持久化的
  `SandboxStorage` 适配器，Web 端的存档刷新页面后仍会丢失，需后续把沙盒存储
  接到 Worker 会话（或主线程预加载后传入）。
- PvZ 的 `Mem-S: WARNING:no memory,need[...]`（cfunction 内部约 600 KiB 池）
  在保存 / 读取存档时仍会出现；本地验证显示它没有阻止 300 字节存档写入和
  后续会话的 `mr_fileInfo` / 读取，因此不阻塞“存档小范围验证”，但完整玩法与
  设备日志对照仍需继续。
- `mr_plat(1106)` 仍未按参考实现返回等待 / 忽略状态；目前只确认 PvZ 的使用
  路径不依赖它，其他真实样本若依赖该返回值需要再补。
- 真实文件槽仍采用每次 `mr_write` 都写穿 VFS 的方式；小存档（数百字节）没有
  问题，大文件以极小分片写入时会有复制开销，必要时可改为关闭 / 刷写时批量持久化。

## 被否决的备选方案

- **只修改 `RealExtRuntime` 内部缓存，不接会话 VFS**：当前会话内看似能“保存”，
  但新会话不可读，无法满足存档语义；
- **把真实文件槽直接映射到宿主文件或让适配器解析工作目录**：会让 `mr_platEx`
  的状态分散在宿主适配器外，且自定义 `RealExtFileSystem` 无法统一获得路径
  安全保证；
- **让 `mr_platEx(1204)` 只返回固定的 `c:/`**：PvZ 的存档与包文件都在根目录时
  尚可工作，但一旦扩展到子目录或 A/B 盘就会与参考固件语义偏离；
- **在 Web 宿主直接使用 `localStorage` 作为 `SandboxStorage`**：同步接口虽匹配，
  但会话在 Worker 中运行、无法访问 `localStorage`，且会绕过现有 OPFS /
  IndexedDB 存储策略；留待专门的宿主存储适配器设计。
