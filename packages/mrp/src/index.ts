/**
 * MRP 模拟器 —— 平台装配与对外门面。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本包负责装配 runtime / core / pal 并向下逐级再导出所需类型，
 * 对外提供 MrpSession 等稳定入口。阶段 1 先再导出 core 暴露的 CPU 基元。
 */

export * from "@gausszhou/mrp-core";
