/**
 * MRP 模拟器 —— 发布配置、CI / Pages 工作流与许可文档守卫测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

describe("CI / Pages 发布配置", () => {
  it("CI 包含 install / vendor 校验 / typecheck / test / build / build:pages", () => {
    const ci = read(".github/workflows/ci.yml");
    for (const command of [
      "pnpm install --frozen-lockfile",
      "pnpm vendor:check",
      "pnpm typecheck",
      "pnpm test",
      "pnpm build",
      "pnpm build:pages",
    ]) {
      expect(ci).toContain(command);
    }
  });

  it("deploy 工作流具备 Pages 权限、并发控制、构建校验与部署步骤", () => {
    const deploy = read(".github/workflows/deploy.yml");
    for (const token of [
      "contents: read",
      "pages: write",
      "id-token: write",
      "group: pages",
      "pnpm install --frozen-lockfile",
      "pnpm vendor:check",
      "pnpm typecheck",
      "pnpm test",
      "pnpm build:pages",
      "actions/configure-pages@v5",
      "enablement: true",
      "actions/upload-pages-artifact@v3",
      "actions/deploy-pages@v4",
      "path: apps/web/dist",
    ]) {
      expect(deploy).toContain(token);
    }
  });
});

describe("许可与文档完备性", () => {
  it("NOTICE 覆盖 Unicorn、Vue MIT 与 GPLv2 声明规范", () => {
    const notice = read("NOTICE");
    expect(notice).toContain("Unicorn Engine 2.1.4");
    expect(notice).toContain("Vue 3");
    expect(notice).toContain("MIT");
    expect(notice).toContain("GPLv2 源文件声明规范");
    expect(notice).toContain("tests/licenseHeaders.test.ts");
    expect(read("LICENSE")).toContain("GNU GENERAL PUBLIC LICENSE");
  });

  it("六个包与 Web 宿主均有 README 与 API 示例，发布文档存在", () => {
    for (const path of [
      "README.md",
      "DESIGN_ARCH.md",
      "COMPATIBILITY.md",
      "ROADMAP.md",
      "docs/EXTENSIONS.md",
      "packages/pal/README.md",
      "packages/unicorn/README.md",
      "packages/core/README.md",
      "packages/runtime/README.md",
      "packages/mrp/README.md",
      "apps/web/README.md",
    ]) {
      expect(existsSync(join(root, path)), path).toBe(true);
    }
    for (const path of [
      "packages/pal/README.md",
      "packages/unicorn/README.md",
      "packages/core/README.md",
      "packages/runtime/README.md",
      "packages/mrp/README.md",
      "apps/web/README.md",
    ]) {
      expect(read(path)).toContain("```");
    }
  });
});
