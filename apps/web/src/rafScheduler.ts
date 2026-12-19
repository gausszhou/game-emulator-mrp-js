/**
 * MRP 模拟器 —— 浏览器宿主 `requestAnimationFrame` 帧调度器。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本文件位于 `apps/web`，是唯一允许接触浏览器 API 的包。核心 `MrpSession`
 * 只依赖 `@gausszhou/mrp-pal` 的 `FrameScheduler` 接口；浏览器宿主用本模块
 * 把 `requestAnimationFrame` / `cancelAnimationFrame` 适配为帧调度端口。
 */

import type { FrameScheduler } from "@gausszhou/mrp";

export interface AnimationFrameHost {
  requestAnimationFrame(callback: (timestamp: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}

/** 把任意符合 `AnimationFrameHost` 的对象适配为 `FrameScheduler`。 */
export function createRafScheduler(host: AnimationFrameHost): FrameScheduler {
  if (
    typeof host !== "object" ||
    host === null ||
    typeof host.requestAnimationFrame !== "function" ||
    typeof host.cancelAnimationFrame !== "function"
  ) {
    throw new TypeError(
      "createRafScheduler 需要提供 requestAnimationFrame / cancelAnimationFrame 的宿主",
    );
  }
  return {
    request(callback) {
      if (typeof callback !== "function") {
        throw new TypeError("FrameScheduler.request 需要回调函数");
      }
      return host.requestAnimationFrame(callback);
    },
    cancel(handle) {
      host.cancelAnimationFrame(handle);
    },
  };
}

/** 使用当前全局 `requestAnimationFrame`（浏览器窗口 / Worker 中的 OffscreenCanvas）。 */
export function createBrowserRafScheduler(): FrameScheduler {
  const scope = globalThis as unknown as Partial<AnimationFrameHost>;
  if (
    typeof scope.requestAnimationFrame !== "function" ||
    typeof scope.cancelAnimationFrame !== "function"
  ) {
    throw new Error(
      "当前环境缺少 requestAnimationFrame / cancelAnimationFrame，请由宿主注入 FrameScheduler",
    );
  }
  return createRafScheduler(scope as AnimationFrameHost);
}
