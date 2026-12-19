/**
 * MRP 模拟器 —— 主程序 / `.ext` 模块加载与跨模块调用测试（阶段 3）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  AbiBridge,
  CODE_START,
  EXTENSION_DIRECTORY_CAPACITY,
  EXTENSION_DIRECTORY_ENTRY_SIZE,
  MEMORY_PERMISSION,
  MrpLoadError,
  MrpModuleLoader,
  PAGE_SIZE,
  parseMrp,
  readUint32,
  SENTINEL_ADDRESS,
  SENTINEL_STOP_ADDRESS,
  STACK_TOP,
} from "../src/index.ts";
import { armBytes } from "./helpers.ts";
import { buildExtBytes, buildMrp } from "./mrpBuilder.ts";

// ------------------------------ 合成 ARM 代码 ------------------------------

// 主程序（ARM，R0 = 扩展目录地址，LR = 哨兵）
const MAIN_ARM = armBytes([
  0xe590_4000, // ldr r4, [r0]           ; 槽位 0 的模块入口
  0xe590_0004, // ldr r0, [r0, #4]       ; 槽位 0 的导出表地址
  0xe1a0_500e, // mov r5, lr             ; 保存返回哨兵
  0xe12f_ff34, // blx r4                 ; 调用扩展模块
  0xe12f_ff15, // bx r5                  ; 返回哨兵
]);

// 扩展模块（ARM，R0 = 导出表地址）
// mov r4,lr; ldr r1,[r0]; mov r0,#21; blx r1; bx r4
const EXT_ARM = armBytes([
  0xe1a0_400e, // mov r4, lr             ; 保存返回哨兵（blx 会覆盖 LR）
  0xe590_1000, // ldr r1, [r0]           ; 导出表[0] = 宿主 API 桩
  0xe3a0_0015, // mov r0, #21
  0xe12f_ff31, // blx r1
  0xe12f_ff14, // bx r4
]);

// 扩展模块（ARM）：使用 R1 作为输入参数，调用导出表[0] 后再 +1
// mov r4,lr; ldr r2,[r0]; mov r0,r1; blx r2; add r0,r0,#1; bx r4
const EXT_ARG_ARM = armBytes([
  0xe1a0_400e, // mov r4, lr
  0xe590_2000, // ldr r2, [r0]
  0xe1a0_0001, // mov r0, r1
  0xe12f_ff32, // blx r2
  0xe280_0001, // add r0, r0, #1
  0xe12f_ff14, // bx r4
]);

interface TestContext {
  readonly bridge: AbiBridge;
  readonly loader: MrpModuleLoader;
}

async function setup(
  entries: Parameters<typeof buildMrp>[0]["entries"],
): Promise<TestContext> {
  const bridge = await AbiBridge.create();
  try {
    const pkg = parseMrp(buildMrp({ entries }).bytes);
    const loader = new MrpModuleLoader(bridge, pkg);
    return { bridge, loader };
  } catch (error) {
    bridge.close();
    throw error;
  }
}

async function withSetup<T>(
  entries: Parameters<typeof buildMrp>[0]["entries"],
  fn: (context: TestContext) => Promise<T> | T,
): Promise<T> {
  const context = await setup(entries);
  try {
    return await fn(context);
  } finally {
    context.bridge.close();
  }
}

describe("主程序加载与启动", () => {
  it("分配独立页、设置入口 PC / SP / LR / R0 并刷新翻译缓存", async () => {
    await withSetup([{ name: "main.bin", data: MAIN_ARM }], async ({ bridge, loader }) => {
      expect(loader.directoryAddress).toBe(CODE_START);
      expect(loader.main).toBeUndefined();
      expect(loader.extensions).toEqual([]);

      const main = await loader.loadMain();
      expect(main).toMatchObject({
        name: "main.bin",
        baseAddress: CODE_START + PAGE_SIZE,
        allocatedSize: PAGE_SIZE,
        codeSize: MAIN_ARM.length,
        entryAddress: CODE_START + PAGE_SIZE,
        hasExtMagic: false,
      });
      expect(Array.from(bridge.cpu.readMemory(main.baseAddress, MAIN_ARM.length))).toEqual(
        Array.from(MAIN_ARM),
      );
      // 页尾部零填充
      expect(Array.from(bridge.cpu.readMemory(main.baseAddress + MAIN_ARM.length, 4))).toEqual([
        0, 0, 0, 0,
      ]);
      expect(bridge.cpu.readRegister("sp")).toBe(STACK_TOP);
      expect(bridge.cpu.readRegister("lr")).toBe(SENTINEL_ADDRESS);
      expect(bridge.cpu.readRegister("r0")).toBe(loader.directoryAddress);
      expect(bridge.cpu.pc).toBe(main.entryAddress);
      expect(bridge.cpu.mode).toBe("arm");
      expect(loader.codeAllocator.usedBytes).toBe(2 * PAGE_SIZE);
      await expect(loader.loadMain()).rejects.toMatchObject({
        code: "MAIN_ALREADY_LOADED",
      });
    });
  });

  it("带 MRPGCMAP 魔数的主程序跳过 8 字节头，可覆盖入口偏移", async () => {
    await withSetup(
      [{ name: "main.ext", data: buildExtBytes(MAIN_ARM) }],
      async ({ loader }) => {
        const automatic = await loader.loadMain();
        expect(automatic.hasExtMagic).toBe(true);
        expect(automatic.entryAddress).toBe(automatic.baseAddress + 8);
        expect(loader.unloadMain()).toBe(true);

        const explicit = await loader.loadMain("main.ext", { entryOffset: 4 });
        expect(explicit.entryAddress).toBe(explicit.baseAddress + 4);
        expect(loader.unloadMain()).toBe(true);
        await expect(
          loader.loadMain("main.ext", { entryOffset: 9999 }),
        ).rejects.toMatchObject({ code: "BAD_OFFSET" });
        await expect(
          loader.loadMain("main.ext", { entryOffset: -1 }),
        ).rejects.toMatchObject({ code: "BAD_OFFSET" });
      },
    );
  });

  it("默认主程序选择 main.bin / main.ext，缺少时报错", async () => {
    await withSetup(
      [
        { name: "readme.txt", data: new TextEncoder().encode("x"), compress: false },
        { name: "game.bin", data: MAIN_ARM },
      ],
      async ({ loader }) => {
        const main = await loader.loadMain();
        expect(main.name).toBe("game.bin");
      },
    );
    await withSetup(
      [{ name: "readme.txt", data: new TextEncoder().encode("x"), compress: false }],
      async ({ loader }) => {
        await expect(loader.loadMain()).rejects.toMatchObject({ code: "NO_MAIN_ENTRY" });
        await expect(loader.loadMain("missing.bin")).rejects.toMatchObject({
          code: "ENTRY_NOT_FOUND",
        });
      },
    );
    await withSetup(
      [{ name: "main.bin", data: new Uint8Array(0) }],
      async ({ loader }) => {
        await expect(loader.loadMain()).rejects.toMatchObject({ code: "EMPTY_MODULE" });
      },
    );
  });

  it("检测到真实 MRP 的 start.mr（Lua 字节码）结构时明确拒绝，不误把 cfunction.ext 当主程序", async () => {
    await withSetup(
      [
        {
          name: "start.mr",
          data: new Uint8Array([0x1b, 0x4d, 0x52, 0x50, 0x80, 0x01]),
          compress: false,
        },
        { name: "cfunction.ext", data: buildExtBytes(MAIN_ARM) },
      ],
      async ({ loader }) => {
        await expect(loader.loadMain()).rejects.toMatchObject({
          code: "UNSUPPORTED_START_MR",
          message: expect.stringContaining("start.mr"),
        });
        expect(loader.main).toBeUndefined();
      },
    );
  });

  it("startMain 未加载主程序时报错，加载后运行到哨兵停止并可重新开始", async () => {
    await withSetup(
      [
        { name: "main.bin", data: MAIN_ARM },
        { name: "mod.bin", data: buildExtBytes(EXT_ARM) },
      ],
      async ({ bridge, loader }) => {
        expect(() => loader.startMain()).toThrow(
          expect.objectContaining({ code: "NO_MAIN" }),
        );
        const double = bridge.registerApi(
          { name: "double", args: ["u32"], returns: "u32" },
          (_ctx, value) => (value * 2) >>> 0,
        );
        await loader.loadMain();
        const mod = await loader.loadExtension("mod.bin");
        expect(mod.exportCount).toBe(1);
        expect(mod.exportTableAddress).not.toBe(0);
        expect(readUint32(bridge.cpu, mod.exportTableAddress)).toBe(double.address);

        const run = loader.startMain();
        expect(run).toEqual({
          reason: "until",
          pc: SENTINEL_STOP_ADDRESS,
          mode: "thumb",
          thumb: true,
        });
        expect(bridge.cpu.readRegister("r0")).toBe(42);
        expect(bridge.recentCalls.at(-1)).toMatchObject({
          name: "double",
          address: double.address,
          args: [21],
          result: 42,
        });

        // 再次启动：startMain 自动恢复 R0 / SP / LR 入口现场，程序可重复执行
        const again = loader.startMain();
        expect(again.reason).toBe("until");
        expect(bridge.cpu.readRegister("r0")).toBe(42);
        expect(bridge.recentCalls.filter((call) => call.name === "double")).toHaveLength(2);
      },
    );
  });
});

describe("扩展模块加载、跨模块调用与生命周期", () => {
  it("加载 .ext 到独立页、写入导出表指针并登记到扩展目录", async () => {
    await withSetup(
      [
        { name: "main.bin", data: MAIN_ARM },
        { name: "mod.bin", data: buildExtBytes(EXT_ARM) },
      ],
      async ({ bridge, loader }) => {
        const double = bridge.registerApi(
          { name: "double", args: ["u32"], returns: "u32" },
          (_ctx, value) => (value * 2) >>> 0,
        );
        await loader.loadMain();
        const mod = await loader.loadExtension("mod.bin");
        expect(mod).toMatchObject({
          name: "mod.bin",
          index: 0,
          baseAddress: CODE_START + 2 * PAGE_SIZE,
          allocatedSize: PAGE_SIZE,
          codeSize: 8 + EXT_ARM.length,
          entryAddress: CODE_START + 2 * PAGE_SIZE + 8,
          exportCount: 1,
        });
        expect(mod.exportTableAddress).toBe(CODE_START + 3 * PAGE_SIZE);
        // 目录槽位：[entryAddress, exportTableAddress]
        const slot = loader.directoryAddress;
        expect(readUint32(bridge.cpu, slot)).toBe(mod.entryAddress);
        expect(readUint32(bridge.cpu, slot + 4)).toBe(mod.exportTableAddress);
        // 导出表内容为宿主 API 桩地址
        expect(readUint32(bridge.cpu, mod.exportTableAddress)).toBe(double.address);
        // 代码页写入的是 MRPGCMAP + 代码
        const stored = bridge.cpu.readMemory(mod.baseAddress, mod.codeSize);
        expect(new TextDecoder().decode(stored.subarray(0, 8))).toBe("MRPGCMAP");
        expect(Array.from(stored.subarray(8))).toEqual(Array.from(EXT_ARM));
        expect(Array.from(bridge.cpu.readMemory(mod.baseAddress + mod.codeSize, 4))).toEqual([
          0, 0, 0, 0,
        ]);
        expect(loader.extensions).toEqual([mod]);
        expect(EXTENSION_DIRECTORY_CAPACITY).toBe(
          PAGE_SIZE / EXTENSION_DIRECTORY_ENTRY_SIZE,
        );
      },
    );
  });

  it("invokeExtension 以 R0=导出表地址调用模块，并按重入规则返回结果", async () => {
    await withSetup(
      [{ name: "mod.bin", data: buildExtBytes(EXT_ARG_ARM) }],
      async ({ bridge, loader }) => {
        // 未注册 API 时导出表为空（零填充），模块无法调用宿主 API
        const probe = bridge.registerApi(
          { name: "double", args: ["u32"], returns: "u32" },
          (_ctx, value) => (value * 2) >>> 0,
        );
        const mod = await loader.loadExtension("mod.bin");
        expect(mod.exportCount).toBe(1);

        const outcome = loader.invokeExtension("mod.bin", [20]);
        expect(outcome).toEqual({ status: "completed", result: 41 });
        expect(bridge.recentCalls.at(-1)).toMatchObject({
          name: "double",
          args: [20],
          result: 40,
        });
        expect(probe.address).toBe(0x0001_0000);

        // 可覆盖导出表（例如替换为指定宿主函数）
        loader.unloadExtension("mod.bin");
        const custom = await loader.loadExtension("mod.bin", {
          exports: [probe.address],
        });
        expect(custom.exportCount).toBe(1);
        expect(loader.invokeExtension("mod.bin", [5])).toEqual({
          status: "completed",
          result: 11,
        });
      },
    );
  });

  it("扩展模块错误输入被拒绝（魔数 / 重复 / 缺失 / 导出地址）", async () => {
    await withSetup(
      [
        { name: "plain.bin", data: EXT_ARM },
        { name: "empty.ext", data: new Uint8Array([0x4d, 0x52, 0x50, 0x47, 0x43, 0x4d, 0x41, 0x50]) },
        { name: "mod.bin", data: buildExtBytes(EXT_ARM) },
      ],
      async ({ bridge, loader }) => {
        await expect(loader.loadExtension("missing.bin")).rejects.toMatchObject({
          code: "ENTRY_NOT_FOUND",
        });
        await expect(loader.loadExtension("plain.bin")).rejects.toMatchObject({
          code: "BAD_EXT_MAGIC",
        });
        await expect(loader.loadExtension("empty.ext")).rejects.toMatchObject({
          code: "EMPTY_MODULE",
        });
        await expect(
          loader.loadExtension("mod.bin", { exports: [-1] }),
        ).rejects.toMatchObject({ code: "BAD_EXPORT" });

        await loader.loadExtension("mod.bin");
        await expect(loader.loadExtension("mod.bin")).rejects.toMatchObject({
          code: "DUPLICATE_EXTENSION",
        });
        expect(() => loader.invokeExtension("nope.bin")).toThrow(
          expect.objectContaining({ code: "EXTENSION_NOT_FOUND" }),
        );

        // 失败的加载不应泄漏目录槽位或分配页
        expect(loader.codeAllocator.allocations.filter((a) => a.label.startsWith("ext:")))
          .toHaveLength(1);
        expect(bridge.recentCalls).toHaveLength(0);
      },
    );
  });

  it("unloadExtension 清理目录槽位、零填充代码页并回收空间", async () => {
    await withSetup(
      [
        { name: "mod.bin", data: buildExtBytes(EXT_ARM) },
        { name: "mod2.bin", data: buildExtBytes(EXT_ARM) },
      ],
      async ({ bridge, loader }) => {
        bridge.registerApi(
          { name: "double", args: ["u32"], returns: "u32" },
          (_ctx, value) => (value * 2) >>> 0,
        );
        const first = await loader.loadExtension("mod.bin");
        const second = await loader.loadExtension("mod2.bin");
        expect(second.index).toBe(1);
        expect(second.baseAddress).toBeGreaterThan(first.baseAddress);
        const usedBefore = loader.codeAllocator.usedBytes;
        const slot = loader.directoryAddress + EXTENSION_DIRECTORY_ENTRY_SIZE;

        expect(loader.unloadExtension("mod.bin")).toBe(true);
        expect(loader.unloadExtension("mod.bin")).toBe(false);
        expect(readUint32(bridge.cpu, loader.directoryAddress)).toBe(0);
        expect(readUint32(bridge.cpu, loader.directoryAddress + 4)).toBe(0);
        // 目录槽位 1 不受影响
        expect(readUint32(bridge.cpu, slot)).toBe(second.entryAddress);
        // 代码页已清零
        expect(
          Array.from(bridge.cpu.readMemory(first.baseAddress, first.codeSize)).every(
            (byte) => byte === 0,
          ),
        ).toBe(true);
        expect(loader.codeAllocator.usedBytes).toBe(usedBefore - first.allocatedSize - first.exportTableSize);
        expect(loader.extensions.map((ext) => ext.name)).toEqual(["mod2.bin"]);

        // 重新加载优先复用空出的槽位 0 与空出的页
        const reloaded = await loader.loadExtension("mod.bin");
        expect(reloaded.index).toBe(0);
        expect(reloaded.baseAddress).toBe(first.baseAddress);
        expect(loader.extensions.map((ext) => ext.name)).toEqual(["mod.bin", "mod2.bin"]);
      },
    );
  });

  it("unloadMain 清零代码页并允许重新加载，空间恢复", async () => {
    await withSetup(
      [{ name: "main.bin", data: MAIN_ARM }],
      async ({ bridge, loader }) => {
        const main = await loader.loadMain();
        expect(loader.unloadMain()).toBe(true);
        expect(loader.unloadMain()).toBe(false);
        expect(loader.main).toBeUndefined();
        expect(loader.codeAllocator.usedBytes).toBe(PAGE_SIZE);
        expect(
          Array.from(bridge.cpu.readMemory(main.baseAddress, main.allocatedSize)).every(
            (byte) => byte === 0,
          ),
        ).toBe(true);
        const again = await loader.loadMain();
        expect(again.baseAddress).toBe(main.baseAddress);
        expect(loader.main?.entryAddress).toBe(again.entryAddress);
      },
    );
  });
});

describe("加载期间的安全边界", () => {
  it("Guest 执行 / 重入期间拒绝修改模块内存", async () => {
    await withSetup(
      [
        { name: "main.bin", data: MAIN_ARM },
        { name: "mod.bin", data: buildExtBytes(EXT_ARM) },
        { name: "extra.bin", data: buildExtBytes(EXT_ARM) },
      ],
      async ({ bridge, loader }) => {
        const errors: string[] = [];
        let pending: Promise<unknown> | undefined;
        bridge.registerApi(
          { name: "double", args: ["u32"], returns: "u32" },
          (_ctx, value) => {
            pending = loader.loadExtension("extra.bin").catch((error) => {
              errors.push((error as MrpLoadError).code);
            });
            try {
              loader.unloadExtension("mod.bin");
            } catch (error) {
              errors.push((error as MrpLoadError).code);
            }
            try {
              loader.unloadMain();
            } catch (error) {
              errors.push((error as MrpLoadError).code);
            }
            return (value * 2) >>> 0;
          },
        );
        await loader.loadMain();
        await loader.loadExtension("mod.bin");
        const result = loader.startMain();
        expect(result.reason).toBe("until");
        await pending;
        expect(errors).toEqual(["BRIDGE_BUSY", "BRIDGE_BUSY", "BRIDGE_BUSY"]);
        expect(loader.extensions.map((ext) => ext.name)).toEqual(["mod.bin"]);
        expect(loader.main).toBeDefined();
      },
    );
  });

  it("桥接器关闭后拒绝加载/卸载并保留已加载状态", async () => {
    await withSetup(
      [
        { name: "main.bin", data: MAIN_ARM },
        { name: "mod.bin", data: buildExtBytes(EXT_ARM) },
      ],
      async ({ bridge, loader }) => {
        await loader.loadMain();
        await loader.loadExtension("mod.bin");
        bridge.close();
        await expect(loader.loadMain()).rejects.toMatchObject({
          code: "BRIDGE_CLOSED",
        });
        await expect(loader.loadExtension("mod.bin")).rejects.toMatchObject({
          code: "BRIDGE_CLOSED",
        });
        expect(() => loader.unloadMain()).toThrow(
          expect.objectContaining({ code: "BRIDGE_CLOSED" }),
        );
        expect(() => loader.unloadExtension("mod.bin")).toThrow(
          expect.objectContaining({ code: "BRIDGE_CLOSED" }),
        );
        expect(loader.unloadExtension("missing.bin")).toBe(false);
      },
    );
  });

  it("自定义导出列表按给定顺序写入导出表", async () => {
    await withSetup(
      [{ name: "mod.bin", data: buildExtBytes(EXT_ARM) }],
      async ({ bridge, loader }) => {
        const a = bridge.registerApi({ name: "a", returns: "void" }, () => undefined);
        const b = bridge.registerApi({ name: "b", returns: "void" }, () => undefined);
        const mod = await loader.loadExtension("mod.bin", { exports: [b.address, a.address] });
        expect(readUint32(bridge.cpu, mod.exportTableAddress)).toBe(b.address);
        expect(readUint32(bridge.cpu, mod.exportTableAddress + 4)).toBe(a.address);
        expect(readUint32(bridge.cpu, mod.exportTableAddress + 8)).toBe(0);
        expect(mod.exportCount).toBe(2);
      },
    );
  });
});

// 显式引用内存权限常量以确认代码区为 RWX（模块写入 / 自修改依赖写权限）
describe("代码区权限", () => {
  it("主程序与扩展页位于 RWX 代码区", async () => {
    await withSetup(
      [{ name: "main.bin", data: MAIN_ARM }],
      async ({ bridge, loader }) => {
        const main = await loader.loadMain();
        const codeRegion = bridge.cpu
          .memoryRegions()
          .find((region) => main.baseAddress >= region.begin && main.baseAddress <= region.end);
        expect(codeRegion?.perms).toBe(MEMORY_PERMISSION.ALL);
      },
    );
  });
});
