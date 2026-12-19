/**
 * MRP 模拟器 —— 源码 GPLv2 声明头检查（防止新增文件遗漏许可证声明）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "..");
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  ".tmp",
  "vendor",
  "coverage",
]);
const SOURCE_EXTENSIONS = new Set([".ts", ".js", ".mjs", ".cjs", ".vue", ".css"]);

function collectSources(directory: string, results: string[]): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      collectSources(join(directory, entry.name), results);
    } else if (entry.isFile()) {
      const extension = entry.name.slice(entry.name.lastIndexOf("."));
      if (SOURCE_EXTENSIONS.has(extension)) results.push(join(directory, entry.name));
    }
  }
}

describe("GPLv2 源文件声明规范", () => {
  it("全部自有源码 / 脚本 / 样式文件包含 GPLv2 自由软件声明（第三方 vendor 与构建产物除外）", () => {
    const files: string[] = [];
    collectSources(repoRoot, files);
    const missing = files
      .filter((file) => {
        const head = readFileSync(file, "utf8").slice(0, 4000);
        return (
          !head.includes("自由软件") ||
          !head.includes("GNU 通用公共许可证")
        );
      })
      .map((file) => relative(repoRoot, file))
      .sort();
    expect(missing).toEqual([]);
    expect(files.length).toBeGreaterThan(80);
  });
});
