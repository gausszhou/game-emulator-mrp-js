/**
 * MRP 模拟器 —— Web Worker 入口（在独立线程中承载 `MrpSession`）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 仅在浏览器 Worker 中运行：把 Worker 的 `postMessage` 接到 `SessionWorkerHost`，
 * 并把 `onmessage` 收到的命令交给它处理。协议见 `protocol.ts`。
 */

import type { EmulatorCommand } from "./protocol.ts";
import { SessionWorkerHost } from "./sessionHost.ts";
import { createCanvasGlyphProvider } from "./glyphProvider.ts";

interface WorkerScopeLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

const scope = globalThis as unknown as WorkerScopeLike;
const host = new SessionWorkerHost({
  post: (message, transfer) => {
    scope.postMessage(
      message,
      transfer !== undefined && transfer.length > 0
        ? ([...transfer] as Transferable[])
        : undefined,
    );
  },
  glyphProvider: createCanvasGlyphProvider(),
});
scope.onmessage = (event) => {
  void host.handleMessage(event.data as EmulatorCommand);
};
