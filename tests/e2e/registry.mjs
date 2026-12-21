/**
 * MRP 模拟器 —— 端到端测试套件注册表。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import nodeSynthetic from "./suites/node-synthetic.mjs";
import realPvz from "./suites/real-pvz.mjs";
import webShell from "./suites/web-shell.mjs";
import webStore from "./suites/web-store.mjs";

export const suites = [nodeSynthetic, webShell, webStore, realPvz];
