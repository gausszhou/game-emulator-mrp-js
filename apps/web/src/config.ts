/**
 * MRP 模拟器 —— Web 宿主固定配置。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

/** 开发 / 预览服务器端口：避开 game-emulator-j2me-js 使用的 1648。 */
export const DEV_PORT = 1650;

/** GitHub Pages 站点路径前缀（仓库名）。 */
export const PAGES_BASE = "/game-emulator-mrp-js/";

/** 应用显示名与当前阶段提示。 */
export const APP_TITLE = "MRP 模拟器";
export const APP_STAGE_LABEL = "阶段 3 · 包加载与 VFS";
