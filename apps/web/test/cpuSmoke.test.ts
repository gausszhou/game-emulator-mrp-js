/**
 * MRP 模拟器 —— 浏览器宿主 CPU 自检代码的 Node 侧验证。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import { runCpuSmoke } from "../src/cpuSmoke.ts";

describe("CPU 自检（与浏览器共用同一份代码）", () => {
  it("ARM、Thumb 与预算恢复用例全部通过", async () => {
    const report = await runCpuSmoke();
    expect(report.version).toBe("2.1.4");
    expect(report.pass).toBe(true);
    expect(report.cases.map((item) => item.name)).toEqual([
      "ARM：执行到 until",
      "Thumb：执行到 until",
      "ARM：指令预算中断并恢复",
    ]);
    for (const item of report.cases) {
      expect(item.pass, item.name).toBe(true);
      expect(item.actual).toBe(item.expected);
      expect(item.stopReason).toBe("until");
    }
  });
});
