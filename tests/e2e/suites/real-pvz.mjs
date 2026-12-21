/**
 * MRP 模拟器 —— 本地真实样本端到端套件（PvZ，可选）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 商业样本只放在 .tmp/roms/，不提交；缺少样本时默认跳过，--strict 时失败。
 */

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, runCommandCapture } from "../lib/util.mjs";

export default {
  id: "real-pvz",
  group: "real",
  title: "本地 PvZ 真实样本：启动、软键输入与真实脏帧",
  requires: { build: true },
  timeoutMs: 240_000,
  async run(ctx) {
    const sample = join(ROOT, ".tmp", "roms", "植物大战僵尸.mrp");
    if (!existsSync(sample)) {
      if (ctx.strict) {
        ctx.check("本地 PvZ 样本存在", false, sample);
      }
      ctx.skip("缺少 .tmp/roms/植物大战僵尸.mrp（仅本地，不入库）");
    }

    const run = await runCommandCapture(
      process.execPath,
      [
        "scripts/e2e-real.mjs",
        "--frames",
        "120",
        "--press",
        "112",
        "--post-frames",
        "360",
        "--json",
      ],
      { cwd: ROOT },
    );
    writeFileSync(
      join(ctx.outDir, "e2e-real.json"),
      `${JSON.stringify({ code: run.code, stdout: run.stdout, stderr: run.stderr }, null, 2)}\n`,
    );
    ctx.check("e2e-real 退出码为 0", run.code === 0, {
      code: run.code,
      stderr: run.stderr.slice(0, 500),
    });

    let report;
    try {
      report = JSON.parse(run.stdout);
    } catch (error) {
      ctx.check(
        "e2e-real 输出可解析为 JSON",
        false,
        error instanceof Error ? error.message : String(error),
      );
    }
    ctx.check("PvZ 样本进入 running", report.status === "ran" && report.state === "running", {
      status: report.status,
      state: report.state,
    });
    ctx.check(
      "软键输入已送达 Guest",
      (report.interaction?.inputs ?? 0) > 0,
      report.interaction,
    );
    ctx.check(
      "输入后产生真实脏帧",
      (report.interaction?.dirtyFrames ?? 0) > 0,
      report.interaction,
    );
    ctx.check(
      "真实显存随输入变化",
      report.interaction?.framebufferChanged === true,
      report.interaction,
    );
    ctx.check(
      "真实扩展调用数随交互增长",
      (report.interaction?.extensionCallsAfter ?? 0) >
        (report.interaction?.extensionCallsBefore ?? 0),
      report.interaction,
    );
  },
};
