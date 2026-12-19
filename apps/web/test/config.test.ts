/**
 * MRP 模拟器 —— Web 宿主固定配置测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_TITLE, DEV_PORT, PAGES_BASE } from "../src/config.ts";

const webRoot = join(import.meta.dirname, "..");

describe("Web 宿主配置", () => {
  it("开发端口避开 game-emulator-j2me-js 的 1648", () => {
    expect(DEV_PORT).toBeTypeOf("number");
    expect(DEV_PORT).toBeGreaterThan(1024);
    expect(DEV_PORT).not.toBe(1648);
    expect(DEV_PORT).toBe(7859);
  });

  it("Pages 前缀与仓库名一致", () => {
    expect(PAGES_BASE).toBe("/game-emulator-mrp-js/");
  });

  it("index.html 挂载点与标题齐全", () => {
    const html = readFileSync(join(webRoot, "index.html"), "utf8");
    expect(html).toContain('id="app"');
    expect(html).toContain("/src/main.ts");
    expect(html).toContain(`<title>${APP_TITLE}</title>`);
  });
});
