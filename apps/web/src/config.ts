/**
 * MRP 模拟器 —— Web 宿主固定配置。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

/** 开发 / 预览服务器端口：按用户要求固定为 7859（并避开 j2me 使用的 1648）。 */
export const DEV_PORT = 7859;

/** GitHub Pages 站点路径前缀（仓库名）。 */
export const PAGES_BASE = "/game-emulator-mrp-js/";

/** 应用显示名与副标题。 */
export const APP_TITLE = "MRP Emulator";
export const APP_SUBTITLE = "Web 宿主";

/**
 * 是否在顶部工具栏显示启动 / 暂停 / 继续 / 停止 / 重置等运行控制按钮。
 * 当前工具栏按钮过多，先隐藏；Ctrl/Meta+Enter、Ctrl+Backspace 等宿主快捷键仍可用。
 */
export const SHOW_RUN_CONTROLS = false;
