/**
 * MRP 模拟器 —— 功能机系统模式 / 直接模式偏好测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { describe, expect, it } from "vitest";
import {
  readUiMode,
  uiModeLabel,
  UI_MODE_STORAGE_KEY,
  writeUiMode,
  type UiModeStorage,
} from "../src/os/mode.ts";

class MemoryStorage implements UiModeStorage {
  readonly #values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.#values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.#values.set(key, value);
  }
}

describe("功能机系统模式偏好", () => {
  it("没有保存值、读取失败或存储不可用时默认进入功能机系统模式", () => {
    expect(readUiMode(new MemoryStorage())).toBe("os");
    expect(readUiMode(undefined)).toBe("os");
    const broken: UiModeStorage = {
      getItem: () => {
        throw new Error("storage disabled");
      },
      setItem: () => {
        throw new Error("storage disabled");
      },
    };
    expect(readUiMode(broken)).toBe("os");
    expect(() => writeUiMode(broken, "direct")).not.toThrow();
  });

  it("只有显式保存 direct 才进入直接模式，并忽略旧版 mrp:os-mode 键", () => {
    const storage = new MemoryStorage();
    storage.setItem("mrp:os-mode", "0");
    expect(readUiMode(storage)).toBe("os");

    writeUiMode(storage, "direct");
    expect(storage.getItem(UI_MODE_STORAGE_KEY)).toBe("direct");
    expect(readUiMode(storage)).toBe("direct");

    writeUiMode(storage, "os");
    expect(storage.getItem(UI_MODE_STORAGE_KEY)).toBe("os");
    expect(readUiMode(storage)).toBe("os");
  });

  it("模式显示名与产品文案一致", () => {
    expect(uiModeLabel("os")).toBe("功能机系统模式");
    expect(uiModeLabel("direct")).toBe("直接模式");
  });
});
