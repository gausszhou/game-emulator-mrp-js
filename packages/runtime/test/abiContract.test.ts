/**
 * MRP 模拟器 —— HLE API 契约测试（名称 / 顺序 / 地址 / 参数与返回类型快照）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 该表是 Guest 可见函数指针表（`0x0001_0000 + index * 4`）的契约：
 * 修改 / 删除 / 插入已注册 API 会改变跳板地址，必须同步更新此契约与相关文档、
 * 合成样本生成脚本；新 API 只能追加在表尾以保持既有地址稳定。
 */

import { describe, expect, it } from "vitest";
import { AbiBridge } from "@gausszhou/mrp-core";
import { MrpRuntime } from "../src/index.ts";

type ContractEntry = readonly [
  name: string,
  args: readonly ("u32" | "i32" | "pointer")[],
  returns: "void" | "u32" | "i32" | "pointer",
];

const ABI_CONTRACT: readonly ContractEntry[] = [
  ["mrc_malloc", ["u32"], "pointer"],
  ["mrc_free", ["pointer"], "i32"],
  ["mr_clearScreen", ["u32"], "i32"],
  ["mr_setPixel", ["i32", "i32", "u32"], "i32"],
  ["mr_drawLine", ["i32", "i32", "i32", "i32", "u32"], "i32"],
  ["mr_drawRect", ["i32", "i32", "i32", "i32", "u32"], "i32"],
  ["mr_fillRect", ["i32", "i32", "i32", "i32", "u32"], "i32"],
  ["mr_drawBitmap", ["i32", "i32", "i32", "i32", "pointer"], "i32"],
  ["mr_drawText", ["i32", "i32", "pointer", "u32"], "i32"],
  ["mr_timerAdd", ["u32", "u32", "pointer"], "i32"],
  ["mr_timerCancel", ["u32"], "i32"],
  ["mr_strlen", ["pointer"], "i32"],
  ["mr_strcmp", ["pointer", "pointer"], "i32"],
  ["mr_strcpy", ["pointer", "pointer"], "i32"],
  ["mrc_memcpy", ["pointer", "pointer", "u32"], "pointer"],
  ["mrc_memset", ["pointer", "u32", "u32"], "pointer"],
  ["mrc_memmove", ["pointer", "pointer", "u32"], "pointer"],
  ["mrc_memcmp", ["pointer", "pointer", "u32"], "i32"],
  ["mr_exit", ["i32"], "i32"],
  ["mr_eventRegister", ["pointer"], "i32"],
  ["mr_resourceSize", ["pointer"], "i32"],
  ["mr_resourceRead", ["pointer", "pointer", "u32"], "i32"],
  ["mr_audioStart", ["u32", "u32"], "i32"],
  ["mr_audioWrite", ["pointer", "u32"], "i32"],
  ["mr_audioStop", [], "i32"],
  ["mr_audioSetVolume", ["u32"], "i32"],
  ["mr_socket", ["i32", "i32"], "i32"],
  ["mr_connect", ["i32", "u32", "i32", "i32"], "i32"],
  ["mr_getSocketState", ["i32"], "i32"],
  ["mr_send", ["i32", "pointer", "u32"], "i32"],
  ["mr_recv", ["i32", "pointer", "u32"], "i32"],
  ["mr_closeSocket", ["i32"], "i32"],
  ["mr_getSocketError", ["i32"], "i32"],
];

describe("HLE API 契约", () => {
  it("注册顺序 / 名称 / 跳板地址 / 参数类型 / 返回类型与契约表一致", async () => {
    const bridge = await AbiBridge.create();
    let runtime: MrpRuntime | undefined;
    try {
      runtime = new MrpRuntime({ bridge });
      expect(runtime.apiNames()).toEqual(ABI_CONTRACT.map(([name]) => name));
      expect(bridge.apiCount).toBe(ABI_CONTRACT.length);
      const listed = bridge.listApis();
      expect(listed).toHaveLength(ABI_CONTRACT.length);
      ABI_CONTRACT.forEach(([name, args, returns], index) => {
        const address = 0x0001_0000 + index * 4;
        expect(runtime!.apiAddress(name)).toBe(address);
        const api = listed[index]!;
        expect(api).toMatchObject({
          index,
          address,
          name,
          descriptor: { args: [...args], returns },
        });
        // 每个 API 只有唯一名称和地址
        expect(bridge.apiAddress(name)).toBe(address);
      });
      // 未注册 API 名查询为空（缺失 API 由追踪器按未注册跳板记录）
      expect(bridge.apiAddress("mr_not_implemented")).toBeUndefined();
    } finally {
      runtime?.dispose();
      bridge.close();
    }
  });
});
