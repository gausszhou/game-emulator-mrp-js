#!/usr/bin/env node
/**
 * MRP 模拟器 —— 性能基线 CLI（每帧模拟耗时 / 显存提交耗时 / 内存 / API 统计）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 用法：
 *   pnpm profile:mrp <file.mrp> [--frames N] [--budget N] [--json]
 *
 * 说明：
 *   - 用固定步长 16.67ms 的假时钟逐帧 `step()`，测量每帧 `step` 墙钟耗时；
 *   - 包装 `runtime.framebuffer.flush` 统计显存回写耗时（每次 flush 的累计）；
 *   - 记录 Node `process.memoryUsage()` 与追踪器 / 诊断计数；
 *   - 需要先 `pnpm build` 生成 packages/mrp/dist。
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
  console.error("用法：pnpm profile:mrp <file.mrp> [--frames N] [--budget N] [--json]");
  process.exitCode = 2;
} else if (!existsSync(mrpEntry)) {
  console.error(
    "缺少 packages/mrp/dist：请先执行 `pnpm build` 或 `pnpm --filter @gausszhou/mrp... build`",
  );
  process.exitCode = 2;
} else {
  try {
    const maxFrames = optionNumber("--frames", 120);
    const budget = optionNumber("--budget", 1_000_000);
    const { MrpSession, summarizeTimings } = await import(mrpEntry);
    const bytes = new Uint8Array(await readFile(resolve(process.cwd(), file)));
    let now = 0;
    const clock = { now: () => now };
    const memoryBefore = process.memoryUsage();
    const loadStartedAt = performance.now();
    const session = await MrpSession.create({
      packageBytes: bytes,
      clock,
      frameInstructionBudget: budget,
    });
    const loadMs = performance.now() - loadStartedAt;
    const memoryAfterLoad = process.memoryUsage();

    let flushMs = 0;
    let flushCalls = 0;
    const framebuffer = session.runtime.framebuffer;
    const originalFlush = framebuffer.flush.bind(framebuffer);
    framebuffer.flush = (...flushArgs) => {
      const startedAt = performance.now();
      const result = originalFlush(...flushArgs);
      if (result !== undefined) {
        flushMs += performance.now() - startedAt;
        flushCalls += 1;
      }
      return result;
    };

    const startStartedAt = performance.now();
    session.start();
    const startMs = performance.now() - startStartedAt;

    const frameTotals = [];
    const frameFlushes = [];
    const frameIntervals = [];
    while (session.state === "running" && frameTotals.length < maxFrames) {
      now += 16.67;
      const flushBefore = flushMs;
      const startedAt = performance.now();
      session.step(now);
      const totalMs = performance.now() - startedAt;
      frameTotals.push(totalMs);
      frameIntervals.push(16.67);
      frameFlushes.push(flushMs - flushBefore);
    }
    const memoryAfterFrames = process.memoryUsage();
    const diagnostics = session.diagnostics();
    const trace = diagnostics.apiTrace;
    const result = {
      file,
      bytes: bytes.length,
      main: session.loader.main?.name ?? null,
      extensions: session.loader.extensions.map((extension) => extension.name),
      state: session.state,
      frames: session.frameCount,
      requestedFrames: maxFrames,
      fixedFrameIntervalMs: 16.67,
      loadMs,
      startMs,
      perFrame: {
        stepMs: summarizeTimings(frameTotals),
        framebufferFlushMs: summarizeTimings(frameFlushes),
        flushCalls,
      },
      memory: {
        heapUsedBeforeBytes: memoryBefore.heapUsed,
        heapUsedAfterLoadBytes: memoryAfterLoad.heapUsed,
        heapUsedAfterFramesBytes: memoryAfterFrames.heapUsed,
        heapDeltaBytes: memoryAfterFrames.heapUsed - memoryBefore.heapUsed,
        rssBytes: memoryAfterFrames.rss,
        externalBytes: memoryAfterFrames.external,
      },
      diagnostics: {
        frameCount: diagnostics.frameCount,
        heapLeaks: diagnostics.heapLeaks.length,
        timersPending: diagnostics.timersPending,
        sockets: diagnostics.sockets.length,
        trace: {
          totalCalls: trace.totalCalls,
          knownCalls: trace.knownCalls,
          unknownCalls: trace.unknownCalls,
          failedCalls: trace.failedCalls,
        },
      },
      fault:
        session.fault === undefined
          ? undefined
          : {
              kind: session.fault.kind,
              codeName: session.fault.codeName,
              pc: session.fault.pc,
              message: session.fault.message.split("\n")[0],
            },
    };
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const fmt = (value) => `${value.toFixed(4)}ms`;
      console.log(`样本: ${file}（${bytes.length} 字节），主程序: ${result.main ?? "(无)"}`);
      console.log(`状态: ${result.state}，执行帧数: ${result.frames}/${maxFrames}（固定步长 16.67ms 假时钟）`);
      console.log(`加载: ${loadMs.toFixed(2)}ms，启动: ${startMs.toFixed(2)}ms`);
      const step = result.perFrame.stepMs;
      console.log(`每帧 step: mean=${fmt(step.meanMs)} p50=${fmt(step.p50Ms)} p95=${fmt(step.p95Ms)} p99=${fmt(step.p99Ms)} max=${fmt(step.maxMs)}（${step.count} 帧）`);
      const flush = result.perFrame.framebufferFlushMs;
      console.log(`显存 flush: mean=${fmt(flush.meanMs)} p95=${fmt(flush.p95Ms)} max=${fmt(flush.maxMs)}（${flushCalls} 次 flush）`);
      console.log(`内存: heapUsed=${(result.memory.heapUsedAfterFramesBytes / 1048576).toFixed(2)}MB（Δ ${(result.memory.heapDeltaBytes / 1048576).toFixed(2)}MB），rss=${(result.memory.rssBytes / 1048576).toFixed(2)}MB`);
      console.log(`API: 总 ${trace.totalCalls} / 已知 ${trace.knownCalls} / 缺失 ${trace.unknownCalls} / 失败 ${trace.failedCalls}；堆泄漏 ${diagnostics.heapLeaks.length}；定时器 ${diagnostics.timersPending}`);
      if (session.fault !== undefined) {
        console.log(`故障: ${session.fault.kind}/${session.fault.codeName} pc=0x${session.fault.pc.toString(16)}`);
      }
      console.log("JSON:");
      console.log(JSON.stringify(result, null, 2));
    }
    session.dispose();
  } catch (error) {
    console.error(
      `MRP 性能基线失败：${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
