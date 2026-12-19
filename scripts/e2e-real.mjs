#!/usr/bin/env node
/**
 * MRP 模拟器 —— 真实样本端到端检查 CLI（本地 `.tmp/roms/`，样本不提交）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 用法：
 *   pnpm e2e:real [--sample <file.mrp>] [--frames N] [--budget N] [--json]
 *   pnpm e2e:real --press 112 --post-frames 360
 *
 * 默认样本：`.tmp/roms/植物大战僵尸.mrp`（gitignore，不提交）。
 * 流程：解析 + 结构诊断 → `MrpSession.create`（按主程序格式选择合成 ARM 或
 * Lua + 真实 `.ext` ABI）→ `start()` → 逐帧 `step()`；
 * 启动/运行成功（进入 running 或正常 stopped）退出 0，仍不支持的格式退出 3 并打印
 * 原因，其他错误退出 1。Lua 路径使用可控时钟推进，以驱动真实扩展的 40ms 定时器。
 * `--press` 会在初始帧循环后注入一次按键按下 / 抬起，并追加 `--post-frames` 帧，
 * 用于验证真实扩展的输入与真实显存桥接。
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const coreEntry = resolve(repoRoot, "packages", "core", "dist", "index.js");
const mrpEntry = resolve(repoRoot, "packages", "mrp", "dist", "index.js");
const args = process.argv.slice(2);
const json = args.includes("--json");

function optionValue(name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new RangeError(`${name} 缺少数值`);
  }
  return value;
}

let samplePath;
let maxFrames;
let budget;
let press;
let postFrames;
try {
  samplePath = resolve(
    process.cwd(),
    optionValue("--sample", ".tmp/roms/植物大战僵尸.mrp"),
  );
  maxFrames = Number(optionValue("--frames", "120"));
  budget = Number(optionValue("--budget", "1000000"));
  press = args.includes("--press")
    ? Number(optionValue("--press", ""))
    : undefined;
  if (!Number.isFinite(maxFrames) || maxFrames < 0) {
    throw new RangeError("--frames 需要非负数字");
  }
  if (!Number.isFinite(budget) || budget <= 0) {
    throw new RangeError("--budget 需要正数");
  }
  if (press !== undefined) {
    if (!Number.isInteger(press) || press < 0 || press > 0xffff_ffff) {
      throw new RangeError("--press 需要 0..4294967295 的整数");
    }
    postFrames = Number(optionValue("--post-frames", "360"));
    if (!Number.isInteger(postFrames) || postFrames < 0) {
      throw new RangeError("--post-frames 需要非负整数");
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

if (!existsSync(coreEntry) || !existsSync(mrpEntry)) {
  console.error("缺少 packages/{core,mrp}/dist：请先执行 `pnpm build`");
  process.exit(2);
}
if (!existsSync(samplePath)) {
  console.error(
    `缺少真实样本：${samplePath}\n仅本地 .tmp/roms/ 存放，不提交；可用 --sample 指定其他路径。`,
  );
  process.exit(2);
}

const bytes = new Uint8Array(await readFile(samplePath));
const sha256 = createHash("sha256").update(bytes).digest("hex");
const { inspectMrp, parseMrp } = await import(coreEntry);
const { MrpSession } = await import(mrpEntry);

let inspection;
let packageInfo;
try {
  inspection = inspectMrp(bytes);
  const parsed = parseMrp(bytes);
  const duplicateNames = parsed.entries
    .map((entry) => entry.name)
    .filter((name, index, all) => all.indexOf(name) !== index);
  packageInfo = {
    entries: parsed.entries.length,
    blocks: parsed.blocks.length,
    entriesMatchBlocks: parsed.diagnostics.entriesMatchBlocks,
    crc32Valid: parsed.header.crc32Valid,
    duplicateNames: [...new Set(duplicateNames)],
    extensions: parsed.entries
      .filter((entry) => /\.ext$/i.test(entry.name))
      .map((entry) => entry.name),
  };
} catch (error) {
  const report = {
    sample: samplePath,
    bytes: bytes.length,
    sha256,
    status: "invalid-package",
    message: error instanceof Error ? error.message : String(error),
  };
  if (json) console.log(JSON.stringify(report, null, 2));
  else console.error(`MRP 包解析失败：${report.message}`);
  process.exit(1);
}

const report = {
  sample: samplePath,
  bytes: bytes.length,
  sha256,
  package: packageInfo,
  warnings: inspection.diagnostics.warnings,
};

const startedAt = performance.now();
let session;
try {
  // 用可控时钟步进，保证真实 ABI 的 40ms 扩展定时器能在 120 帧内触发。
  let clockNow = 0;
  session = await MrpSession.create({
    packageBytes: bytes,
    frameInstructionBudget: budget,
    clock: { now: () => clockNow },
  });
  report.loadMs = performance.now() - startedAt;
  const startAt = performance.now();
  session.start();
  report.startMs = performance.now() - startAt;
  report.main = session.modules.main ?? null;
  report.extensionsLoaded = [...session.modules.extensions];
  const frameTimestamps = [];
  for (let frame = 1; frame <= maxFrames && session.state === "running"; frame += 1) {
    clockNow += 16;
    const frameStartedAt = performance.now();
    session.step(clockNow);
    frameTimestamps.push(performance.now() - frameStartedAt);
  }
  if (press !== undefined) {
    const beforePixels = session.runtime.framebuffer.snapshotBytes();
    const beforeCalls =
      session.diagnostics().lua?.extensionGuestCalls ?? 0;
    const beforeHash = createHash("sha256").update(beforePixels).digest("hex");
    session.enqueueInput(
      { kind: "keydown", code: press },
      { kind: "keyup", code: press },
    );
    let interactionFrames = 0;
    let interactionInputs = 0;
    let dirtyFrames = 0;
    for (
      let index = 0;
      index < (postFrames ?? 0) && session.state === "running";
      index += 1
    ) {
      clockNow += 16;
      const frame = session.step(clockNow);
      interactionFrames += 1;
      interactionInputs += frame.inputs.length;
      if (frame.dirtyRegion !== undefined) dirtyFrames += 1;
    }
    const afterHash = createHash("sha256")
      .update(session.runtime.framebuffer.snapshotBytes())
      .digest("hex");
    report.interaction = {
      press,
      postFrames: postFrames ?? 0,
      frames: interactionFrames,
      inputs: interactionInputs,
      dirtyFrames,
      extensionCallsBefore: beforeCalls,
      extensionCallsAfter:
        session.diagnostics().lua?.extensionGuestCalls ?? beforeCalls,
      framebufferChanged: afterHash !== beforeHash,
    };
  }
  report.state = session.state;
  report.frames = session.frameCount;
  report.exitCode = session.exitCode;
  report.fault =
    session.fault === undefined
      ? undefined
      : {
          kind: session.fault.kind,
          codeName: session.fault.codeName,
          pc: session.fault.pc,
          message: session.fault.message.split("\n")[0],
        };
  const diagnostics = session.diagnostics();
  const trace = diagnostics.apiTrace;
  report.trace = {
    totalCalls: trace.totalCalls,
    knownCalls: trace.knownCalls,
    unknownCalls: trace.unknownCalls,
    failedCalls: trace.failedCalls,
    unknownApis: trace.unknownApis,
  };
  if (diagnostics.lua !== undefined) {
    report.lua = diagnostics.lua;
  }
  report.status =
    session.state === "running" || session.state === "stopped"
      ? "ran"
      : "faulted";
  report.frameStepMs =
    frameTimestamps.length === 0
      ? 0
      : frameTimestamps.reduce((sum, value) => sum + value, 0) /
        frameTimestamps.length;
} catch (error) {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String(error.code)
      : undefined;
  report.status = code === "UNSUPPORTED_START_MR" ? "blocked" : "error";
  report.code = code;
  report.message = error instanceof Error ? error.message : String(error);
} finally {
  session?.dispose();
}

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`真实样本: ${report.sample}`);
  console.log(`大小: ${report.bytes} 字节，SHA-256: ${report.sha256}`);
  console.log(
    `包结构: ${packageInfo.entries} 条目 / ${packageInfo.blocks} 区块，CRC32 有效=${packageInfo.crc32Valid}，条目/区块一致=${packageInfo.entriesMatchBlocks}`,
  );
  if (packageInfo.duplicateNames.length > 0) {
    console.log(`重复条目（后项覆盖前项）: ${packageInfo.duplicateNames.join(", ")}`);
  }
  if (packageInfo.extensions.length > 0) {
    console.log(`扩展条目: ${packageInfo.extensions.join(", ")}`);
  }
  for (const warning of report.warnings) console.log(`警告: ${warning}`);
  if (report.status === "blocked" || report.status === "error") {
    console.log(`启动结果: ${report.status}${report.code ? ` (${report.code})` : ""}`);
    console.log(report.message);
  } else {
    console.log(
      `启动结果: ${report.status}，主程序=${report.main ?? "(无)"}，状态=${report.state}，帧数=${report.frames}，退出码=${report.exitCode ?? "(无)"}`,
    );
    if (report.fault !== undefined) {
      console.log(
        `故障: ${report.fault.kind}/${report.fault.codeName} pc=0x${report.fault.pc.toString(16)} ${report.fault.message}`,
      );
    }
    console.log(
      `API: 总 ${report.trace.totalCalls} / 已知 ${report.trace.knownCalls} / 缺失 ${report.trace.unknownCalls} / 失败 ${report.trace.failedCalls}；每帧 step 均值 ${report.frameStepMs.toFixed(3)}ms`,
    );
    if (report.lua !== undefined) {
      console.log(
        `Lua/真实 ABI: 指令=${report.lua.vmInstructions}，扩展加载=${report.lua.extensionImageLoads}，扩展调用=${report.lua.extensionGuestCalls}，扩展定时器=${report.lua.extensionTimerRunning ? "运行" : "停止"}`,
      );
      for (const line of report.lua.printedOutput.slice(0, 8)) {
        console.log(`扩展输出: ${line}`);
      }
    }
    if (report.interaction !== undefined) {
      const interaction = report.interaction;
      console.log(
        `交互: 按键=${interaction.press}，追加帧=${interaction.frames}，输入事件=${interaction.inputs}，脏帧=${interaction.dirtyFrames}，扩展调用 ${interaction.extensionCallsBefore}→${interaction.extensionCallsAfter}，显存变化=${interaction.framebufferChanged ? "是" : "否"}`,
      );
    }
  }
}

process.exitCode =
  report.status === "ran" ? 0 : report.status === "blocked" ? 3 : 1;
