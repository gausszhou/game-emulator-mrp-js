#!/usr/bin/env node
/**
 * MRP 模拟器 —— Mythroad Lua 5.0 启动脚本运行器（真实样本仅用于本地研究，不提交）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 用法：
 *   pnpm lua:mrp <file.mrp> [--budget N]
 *
 * 流程：解析 `.mrp` 并预解压全部条目 → 取最后一个 `start.mr`（重复条目按后项
 * 覆盖）→ 创建 Lua 5.0 VM + Mythroad 固件层 → 执行 start.mr。扩展加载/调用
 * 使用**模拟桥**（不执行 ARM）：首次 `_strCom(800)` 返回 3，随后返回 0；
 * `_strCom(801)` code 1 返回 `cfunction.ext` 的模拟指针/长度，其余 code 返回空。
 * 因此本工具只验证 Lua / 固件 API 层；真实 `.ext` ABI 与 `MrpSession` Lua 路径验证
 * 请使用 `pnpm e2e:real`。
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mrpEntry = resolve(repoRoot, "packages", "mrp", "dist", "index.js");
const args = process.argv.slice(2);
const file = args.find((arg) => !arg.startsWith("--"));

function optionValue(name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new RangeError(`${name} 缺少数值`);
  }
  return value;
}

let budget;
try {
  budget = Number(optionValue("--budget", "5000000"));
  if (!Number.isFinite(budget) || budget <= 0) {
    throw new RangeError("--budget 需要正数");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

if (file === undefined) {
  console.error("用法：pnpm lua:mrp <file.mrp> [--budget N]");
  process.exit(2);
}
if (!existsSync(mrpEntry)) {
  console.error("缺少 packages/mrp/dist：请先执行 `pnpm build`");
  process.exit(2);
}
const samplePath = resolve(process.cwd(), file);
if (!existsSync(samplePath)) {
  console.error(`找不到样本：${samplePath}`);
  process.exit(2);
}

const { MrpPackage, MythroadFirmware, createLuaVm } = await import(mrpEntry);
const bytes = new Uint8Array(await readFile(samplePath));
const pkg = MrpPackage.parse(bytes);
const files = new Map();
for (const name of new Set(pkg.entries.map((entry) => entry.name))) {
  try {
    files.set(name, await pkg.readEntry(name));
  } catch (error) {
    console.warn(`跳过无法解压的条目 ${name}：${error instanceof Error ? error.message : String(error)}`);
  }
}
const startMr = files.get("start.mr");
if (startMr === undefined) {
  console.error("包中没有 start.mr 条目");
  process.exit(1);
}
const cfunction = files.get("cfunction.ext");
console.log(`start.mr: ${startMr.length} 字节；cfunction.ext: ${cfunction?.length ?? 0} 字节`);

const loaded = [];
const calls = [];
const mrcLoader = files.get("mrc_loader.ext");
let firmware;
function sameBytes(left, right) {
  if (right === undefined || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}
const extensions = {
  loadExtension(input, code) {
    const image = input.bytes;
    if (image === undefined) {
      throw new Error(`模拟桥无法解析扩展镜像（pointer=${input.pointer ?? "-"} length=${input.length}）`);
    }
    loaded.push({ length: image.length, code });
    console.log(`[mock] loadExtension len=${image.length} code=${code}`);
    // PvZ 等应用的两段加载：mrc_loader.ext 期望返回 3，其余扩展返回 0。
    return sameBytes(image, mrcLoader) ? 3 : 0;
  },
  callExtension(input, code) {
    calls.push({ code, length: input.length, pointer: input.pointer });
    console.log(
      `[mock] callExtension code=${code} len=${input.length} ptr=${input.pointer ?? "-"}`,
    );
    if (code === 1 && cfunction !== undefined) {
      const pointer = firmware.registerBytes(cfunction);
      const output = new Uint8Array(8);
      const view = new DataView(output.buffer);
      view.setUint32(0, pointer, true);
      view.setUint32(4, cfunction.length, true);
      return { output, returnValue: 0 };
    }
    return { output: new Uint8Array(0), returnValue: 0 };
  },
};
const vm = createLuaVm({ instructionBudget: budget });
firmware = new MythroadFirmware(vm, {
  sysinfo: {
    hsman: "sdk",
    vmver: 1968,
    packname: pkg.header.displayName || pkg.header.fileName || file,
  },
  filesystem: { read: (name) => files.get(name) },
  extensions,
}).install();
try {
  const results = vm.execute(startMr, [], budget);
  console.log(`执行完成：${vm.instructionsExecuted} 条指令；退出=${firmware.exited}`);
  console.log(`返回 ${results.length} 个值；扩展加载 ${loaded.length} 次、调用 ${calls.length} 次`);
  if (firmware.exited) {
    console.error("start.mr 调用了 Exit（模拟桥下未走成功分支）");
    process.exitCode = 1;
  }
} catch (error) {
  console.error("start.mr 执行失败：", error instanceof Error ? error.message : String(error));
  const stack = vm.callStack();
  if (stack.length > 0) {
    console.error(
      `调用栈：${stack
        .map((site) => `${site.source ?? "?"}:${site.lineDefined}@${site.pc}`)
        .join(" <- ")}`,
    );
  }
  process.exitCode = 1;
}
