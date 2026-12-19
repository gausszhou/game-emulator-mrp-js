#!/usr/bin/env node
/**
 * MRP 模拟器 —— MRP 包结构诊断 CLI（只解析，不执行任何内容）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 用法：
 *   pnpm inspect:mrp <file.mrp> [--json]
 *   node scripts/inspect-mrp.mjs <file.mrp> [--json]
 *
 * 需要先构建核心包（`pnpm build` 或 `pnpm --filter @gausszhou/mrp-core... build`）。
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const coreEntry = resolve(repoRoot, "packages", "core", "dist", "index.js");

const args = process.argv.slice(2);
const json = args.includes("--json");
const file = args.find((arg) => !arg.startsWith("--"));

if (file === undefined) {
  console.error("用法：pnpm inspect:mrp <file.mrp> [--json]");
  process.exitCode = 2;
} else if (!existsSync(coreEntry)) {
  console.error(
    "缺少 packages/core/dist：请先执行 `pnpm --filter @gausszhou/mrp-core... build` 或 `pnpm build`",
  );
  process.exitCode = 2;
} else {
  try {
    const { inspectMrp } = await import(coreEntry);
    const bytes = new Uint8Array(await readFile(resolve(process.cwd(), file)));
    const result = inspectMrp(bytes);
    if (json) {
      console.log(
        JSON.stringify(
          {
            header: result.diagnostics.header,
            entries: result.diagnostics.entries,
            blocks: result.diagnostics.blocks,
            entriesMatchBlocks: result.diagnostics.entriesMatchBlocks,
            warnings: result.diagnostics.warnings,
          },
          (_key, value) =>
            typeof value === "bigint" ? value.toString() : value,
          2,
        ),
      );
    } else {
      console.log(result.text);
    }
  } catch (error) {
    console.error(
      `MRP 诊断失败：${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
