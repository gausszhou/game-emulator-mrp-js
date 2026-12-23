/**
 * MRP 模拟器 —— 平台装配与对外门面。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 本包负责装配 runtime / core / pal 并向下逐级再导出所需类型，
 * 对外提供 `MrpSession` 会话门面（主循环、帧步进、输入、暂停恢复与诊断）。
 */

export * from "@gausszhou/mrp-core";
export * from "@gausszhou/mrp-runtime";
export * from "@gausszhou/mrp-pal";
export * from "./session.ts";
export * from "./armSessionBackend.ts";
export { LuaSessionBackend, type LuaSessionBackendOptions } from "./lua/sessionBackend.ts";
export * from "./apiTracer.ts";
export * from "./performance.ts";
export * from "./lua/chunk.ts";
export * from "./lua/value.ts";
export * from "./lua/vm.ts";
export * from "./lua/stdlib.ts";
export * from "./lua/firmware.ts";
export * from "./realExt.ts";
