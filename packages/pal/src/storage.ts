/**
 * MRP 模拟器 —— 平台端口：宿主沙盒存储适配器。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 核心包通过本接口把 VFS 文件持久化到宿主沙盒（浏览器中由 `apps/web` 用
 * OPFS / IndexedDB / 内存字典实现；测试中使用内存实现）。
 * 接口保持同步：核心的 VFS 操作同步执行；异步宿主能力（如 IndexedDB）应在
 * 宿主适配器内部预加载 / 写后批量落盘，或使用 Worker 中的同步文件句柄。
 */

export interface SandboxStorage {
  /** 列出沙盒中所有已持久化文件的 VFS 路径（以 `/` 开头）。 */
  list(): readonly string[];
  /** 读取路径内容；不存在时返回 `undefined`。 */
  read(path: string): Uint8Array | undefined;
  /** 写入（覆盖）路径内容。 */
  write(path: string, data: Uint8Array): void;
  /** 删除路径；路径不存在时不应抛错。 */
  remove(path: string): void;
}
