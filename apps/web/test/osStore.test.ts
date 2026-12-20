/**
 * MRP 模拟器 —— 功能机系统模式应用商店目录与安装状态测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  isStoreAppInstalled,
  OS_STORE_APPS,
  storeActionText,
  storeInstallPhase,
  storeStatusText,
} from "../src/os/store.ts";
import type { SampleSummary } from "../src/storage.ts";

const samples: SampleSummary[] = [
  { id: "s-a", name: "反恐特警2.mrp", size: 308596, addedAt: 1 },
  { id: "s-b", name: "我的文件.MRP", size: 10, addedAt: 2 },
];

describe("预置应用商店目录", () => {
  it("包含五个预置在线地址且顺序固定", () => {
    expect(OS_STORE_APPS.map((entry) => entry.name)).toEqual([
      "反恐特警2",
      "植物大战僵尸",
      "幻想三国",
      "生化之战",
      "超级魂斗罗",
    ]);
    expect(OS_STORE_APPS.map((entry) => entry.url)).toEqual([
      "https://www.gausszhou.top/static/data/roms/mrp/反恐特警2.mrp",
      "https://www.gausszhou.top/static/data/roms/mrp/植物大战僵尸.mrp",
      "https://www.gausszhou.top/static/data/roms/mrp/幻想三国.mrp",
      "https://www.gausszhou.top/static/data/roms/mrp/生化之战.mrp",
      "https://www.gausszhou.top/static/data/roms/mrp/超级魂斗罗.mrp",
    ]);
    expect(OS_STORE_APPS.map((entry) => entry.fileName)).toEqual([
      "反恐特警2.mrp",
      "植物大战僵尸.mrp",
      "幻想三国.mrp",
      "生化之战.mrp",
      "超级魂斗罗.mrp",
    ]);
  });

  it("安装检测按文件名忽略大小写", () => {
    const installed = OS_STORE_APPS[0]!;
    const missing = OS_STORE_APPS[2]!;
    expect(isStoreAppInstalled(installed, samples)).toBe(true);
    expect(isStoreAppInstalled(missing, samples)).toBe(false);
    expect(
      isStoreAppInstalled(
        { ...missing, fileName: "我的文件.mrp" },
        samples,
      ),
    ).toBe(true);
  });

  it("安装阶段优先显示已安装，其次安装中与错误", () => {
    const target = OS_STORE_APPS[2]!;
    const installing = new Set([target.id]);
    const errors = { [target.id]: "网络错误" };
    expect(storeInstallPhase(target, samples, installing, errors)).toBe(
      "installing",
    );
    expect(storeInstallPhase(target, samples, new Set(), errors)).toBe("error");
    expect(storeInstallPhase(target, samples, new Set(), {})).toBe("idle");
    expect(
      storeInstallPhase(OS_STORE_APPS[0]!, samples, installing, errors),
    ).toBe("installed");
  });

  it("状态与动作文案", () => {
    expect(storeStatusText("idle")).toBe("在线安装");
    expect(storeStatusText("installing")).toBe("安装中…");
    expect(storeStatusText("installed")).toBe("已安装");
    expect(storeStatusText("error", "超时")).toBe("安装失败：超时");
    expect(storeActionText("idle")).toBe("安装");
    expect(storeActionText("installing")).toBe("安装中");
    expect(storeActionText("installed")).toBe("打开");
    expect(storeActionText("error")).toBe("重试");
  });
});
