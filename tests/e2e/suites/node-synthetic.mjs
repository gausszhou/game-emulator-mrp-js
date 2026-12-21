/**
 * MRP 模拟器 —— Node 侧端到端套件：合成包解析与会话生命周期。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "../lib/util.mjs";

async function importBuilt(relativePath) {
  return import(pathToFileURL(join(ROOT, relativePath)).href);
}

export default {
  id: "node-synthetic",
  group: "node",
  title: "合成 MRP 解析与会话全流程（启动 / 输入 / 退出）",
  requires: { build: true },
  timeoutMs: 60_000,
  async run(ctx) {
    const fixture = join(ROOT, "tests", "fixtures", "synthetic.mrp");
    const hello = join(ROOT, "apps", "web", "public", "samples", "hello.mrp");
    ctx.check("测试夹具存在", existsSync(fixture) && existsSync(hello));

    const { inspectMrp, parseMrp } = await importBuilt("packages/core/dist/index.js");
    const { MrpSession } = await importBuilt("packages/mrp/dist/index.js");

    const fixtureBytes = new Uint8Array(readFileSync(fixture));
    const pkg = parseMrp(fixtureBytes);
    ctx.check("合成包解析成功且 CRC 有效", pkg.header.crc32Valid === true, {
      entries: pkg.entries.length,
      blocks: pkg.blocks.length,
    });
    ctx.check(
      "合成包条目符合约定",
      pkg.entries.map((entry) => entry.name).join(",") === "main.bin,mod.ext,readme.txt",
    );
    const inspection = inspectMrp(fixtureBytes);
    ctx.check(
      "包结构诊断文本包含主程序条目",
      inspection.text.includes("名称=main.bin"),
    );

    const helloBytes = new Uint8Array(readFileSync(hello));
    const session = await MrpSession.create({
      packageBytes: helloBytes,
      clock: { now: () => 0 },
      frameInstructionBudget: 200_000,
    });
    try {
      ctx.check("会话主程序为 main.bin", session.loader.main?.name === "main.bin");
      session.start();
      ctx.check("启动后进入 running", session.state === "running");
      const fb = session.runtime.framebuffer;
      ctx.check("初始背景为蓝色", fb.getPixel(0, 0) === 0x001f);
      ctx.check("初始红色块已绘制", fb.getPixel(25, 25) === 0xf800);

      session.enqueueInput({ kind: "keydown", code: 13 });
      const keyFrame = session.step(10);
      ctx.check(
        "Enter 事件触发绘制脏区",
        JSON.stringify(keyFrame.dirtyRegion) ===
          JSON.stringify({ x: 20, y: 140, width: 80, height: 20 }),
        keyFrame.dirtyRegion,
      );
      ctx.check("黄色高亮块已绘制", fb.getPixel(25, 145) === 0xffe0);

      session.enqueueInput({ kind: "keydown", code: 27 });
      const exitFrame = session.step(20);
      ctx.check("Escape 事件无故障", exitFrame.fault === undefined);
      ctx.check(
        "Escape 后会话停止且退出码为 0",
        session.state === "stopped" && session.exitCode === 0,
        { state: session.state, exitCode: session.exitCode },
      );
      const trace = session.diagnostics().apiTrace;
      ctx.check(
        "API 追踪没有未知或失败调用",
        trace.unknownCalls === 0 && trace.failedCalls === 0,
        { unknownCalls: trace.unknownCalls, failedCalls: trace.failedCalls },
      );
    } finally {
      session.dispose();
    }
  },
};
