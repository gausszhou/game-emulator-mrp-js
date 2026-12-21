/**
 * MRP 模拟器 —— 提交进仓库的合成 `.mrp` 样本冒烟测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 样本由 `scripts/build-synthetic-mrp.mjs` 生成，不含任何商业 MRP 内容。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AbiBridge,
  CODE_START,
  inspectMrp,
  MrpModuleLoader,
  parseMrp,
  SENTINEL_STOP_ADDRESS,
} from "../packages/mrp/src/index.ts";

const fixture = join(import.meta.dirname, "fixtures", "synthetic.mrp");

describe("合成 MRP 夹具（tests/fixtures/synthetic.mrp）", () => {
  it("头部 CRC32、条目列表与诊断文本稳定", () => {
    const bytes = new Uint8Array(readFileSync(fixture));
    expect(bytes.length).toBe(488);
    const pkg = parseMrp(bytes);
    expect(pkg.header.version).toBe(287);
    expect(pkg.header.crc32Valid).toBe(true);
    expect(pkg.header.declaredFileSize).toBe(488);
    expect(pkg.header.displayName).toBe("Synthetic");
    expect(pkg.diagnostics.warnings).toEqual([]);
    expect(pkg.diagnostics.entriesMatchBlocks).toBe(true);
    expect(pkg.entries.map((entry) => entry.name)).toEqual([
      "main.bin",
      "mod.ext",
      "readme.txt",
    ]);
    const { text } = inspectMrp(bytes);
    expect(text).toContain("名称=main.bin");
    expect(text).toContain("条目数: 3；数据区块数: 3（一致）");
  });

  it("解析后可直接启动主程序到入口并返回哨兵，也可加载 .ext 模块", async () => {
    const pkg = parseMrp(new Uint8Array(readFileSync(fixture)));
    expect(new TextDecoder().decode(await pkg.readEntry("readme.txt"))).toBe(
      "Synthetic MRP fixture for tests\n",
    );
    const bridge = await AbiBridge.create();
    try {
      const loader = new MrpModuleLoader(bridge, pkg);
      const main = await loader.loadMain();
      expect(main).toMatchObject({
        name: "main.bin",
        baseAddress: CODE_START + 4096,
        entryAddress: CODE_START + 4096,
        hasExtMagic: false,
      });
      const mod = await loader.loadExtension("mod.ext");
      expect(mod.entryAddress).toBe(mod.baseAddress + 8);
      expect(mod.codeSize).toBe(16);

      const run = loader.startMain();
      expect(run).toEqual({
        reason: "until",
        pc: SENTINEL_STOP_ADDRESS,
        mode: "thumb",
        thumb: true,
      });
      // main.bin: mov r0, #0x37; add r0, r0, #1; bx lr
      expect(bridge.cpu.readRegister("r0")).toBe(0x38);
      expect(loader.unloadExtension("mod.ext")).toBe(true);
      expect(loader.unloadMain()).toBe(true);
    } finally {
      bridge.close();
    }
  });
});
