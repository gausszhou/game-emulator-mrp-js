#!/usr/bin/env node
/**
 * MRP 模拟器 —— 黑盒 API 追踪 CLI（本地样本，不上传任何内容）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 用法：
 *   pnpm trace:mrp <file.mrp> [--frames N] [--budget N] [--json]
 *
 * 需要先构建（`pnpm build`）：脚本加载 packages/mrp/dist。
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mrpEntry = resolve(repoRoot, "packages", "mrp", "dist", "index.js");

const args = process.argv.slice(2);
const json = args.includes("--json");
function optionNumber(name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = Number(args[index + 1]);
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} 需要非负数字`);
  }
  return value;
}

const file = args.find((arg, index) => {
  if (arg.startsWith("--")) return false;
  const previous = args[index - 1];
  return previous !== "--frames" && previous !== "--budget";
});

if (file === undefined) {
  console.error("用法：pnpm trace:mrp <file.mrp> [--frames N] [--budget N] [--json]");
  process.exitCode = 2;
} else if (!existsSync(mrpEntry)) {
  console.error(
    "缺少 packages/mrp/dist：请先执行 `pnpm build` 或 `pnpm --filter @gausszhou/mrp... build`",
  );
  process.exitCode = 2;
} else {
  try {
    const maxFrames = optionNumber("--frames", 60);
    const budget = optionNumber("--budget", 1_000_000);
    const { MrpSession } = await import(mrpEntry);
    const bytes = new Uint8Array(await readFile(resolve(process.cwd(), file)));
    let now = 0;
    const clock = { now: () => now };
    const loadStartedAt = performance.now();
    const session = await MrpSession.create({
      packageBytes: bytes,
      clock,
      frameInstructionBudget: budget,
    });
    const loadMs = performance.now() - loadStartedAt;
    const startStartedAt = performance.now();
    session.start();
    const startMs = performance.now() - startStartedAt;
    let frames = 0;
    while (session.state === "running" && frames < maxFrames) {
      frames += 1;
      now += 16.67;
      session.step(now);
    }
    const diagnostics = session.diagnostics();
    const fault = session.fault;
    const result = {
      file,
      bytes: bytes.length,
      main: session.loader.main?.name ?? null,
      extensions: session.loader.extensions.map((extension) => extension.name),
      state: session.state,
      loadMs,
      startMs,
      frames: session.frameCount,
      fault:
        fault === undefined
          ? undefined
          : {
              kind: fault.kind,
              codeName: fault.codeName,
              pc: fault.pc,
              mode: fault.mode,
              message: fault.message,
            },
      trace: diagnostics.apiTrace,
      text: json ? undefined : session.tracer.format(),
    };
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`样本: ${file}（${bytes.length} 字节），主程序: ${result.main ?? "(无)"}`);
      console.log(`状态: ${result.state}，帧数: ${result.frames}，加载 ${loadMs.toFixed(2)}ms，启动 ${startMs.toFixed(2)}ms`);
      if (fault !== undefined) {
        console.log(`故障: ${fault.kind}/${fault.codeName} pc=0x${fault.pc.toString(16)} ${fault.message.split("\n")[0]}`);
      }
      console.log("");
      console.log(session.tracer.format());
    }
    session.dispose();
  } catch (error) {
    console.error(
      `MRP 追踪失败：${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
