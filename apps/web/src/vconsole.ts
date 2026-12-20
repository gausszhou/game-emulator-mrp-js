/**
 * MRP 模拟器 —— vConsole 调试面板的按需挂载与隐藏。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 默认不加载 vConsole；设置面板打开开关后才动态 `import("vconsole")`，
 * 避免默认页面下载调试工具。关闭时只隐藏面板与悬浮入口，不销毁实例，
 * 以免 vConsole 内部尚未执行完的日志刷新访问已销毁节点。
 */

import type VConsole from "vconsole";

let desired = false;
let instance: VConsole | null = null;
let loading: Promise<void> | null = null;

/** 按设置开关挂载或隐藏 vConsole；加载期间再次切换不会残留实例。 */
export function syncVConsole(visible: boolean): void {
  desired = visible;
  if (!visible) {
    instance?.hide();
    instance?.hideSwitch();
    return;
  }
  if (instance !== null) {
    instance.showSwitch();
    return;
  }
  if (loading !== null) return;
  loading = import("vconsole")
    .then(({ default: VConsoleCtor }) => {
      if (!desired) return;
      instance = new VConsoleCtor({ theme: "light" });
    })
    .catch((error: unknown) => {
      console.error("加载 vConsole 失败", error);
    })
    .finally(() => {
      loading = null;
    });
}
