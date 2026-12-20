/**
 * MRP 模拟器 —— 功能机系统模式的应用商店预置目录与安装状态纯逻辑。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 *
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 预置应用只保存在线地址与安装文件名；真正下载、写入样本库由宿主完成，
 * 本模块保持无 DOM，便于测试安装状态与目录内容。
 */

import type { SampleSummary } from "../storage.ts";

export interface StoreAppEntry {
  /** 稳定标识，同时作为安装状态映射的键。 */
  readonly id: string;
  /** 桌面 / 商店显示名。 */
  readonly name: string;
  /** 安装到样本库时使用的文件名。 */
  readonly fileName: string;
  /** 在线 `.mrp` 地址。 */
  readonly url: string;
}

const STORE_BASE = "https://www.gausszhou.top/static/data/roms/mrp";

function storeEntry(name: string): StoreAppEntry {
  return {
    id: name,
    name,
    fileName: `${name}.mrp`,
    url: `${STORE_BASE}/${name}.mrp`,
  };
}

/** 预置应用商店目录（顺序固定）。 */
export const OS_STORE_APPS: readonly StoreAppEntry[] = [
  storeEntry("反恐特警2"),
  storeEntry("植物大战僵尸"),
  storeEntry("幻想三国"),
  storeEntry("生化之战"),
  storeEntry("超级魂斗罗"),
];

export type StoreInstallPhase = "idle" | "installing" | "installed" | "error";

/** 判断某个预置应用是否已按文件名安装在样本库中（忽略大小写）。 */
export function isStoreAppInstalled(
  entry: StoreAppEntry,
  samples: readonly SampleSummary[],
): boolean {
  const target = entry.fileName.toLowerCase();
  return samples.some((sample) => sample.name.toLowerCase() === target);
}

/** 合并“已安装 / 安装中 / 上次失败 / 未安装”得到当前阶段。 */
export function storeInstallPhase(
  entry: StoreAppEntry,
  samples: readonly SampleSummary[],
  installing: ReadonlySet<string>,
  errors: Readonly<Record<string, string>>,
): StoreInstallPhase {
  if (isStoreAppInstalled(entry, samples)) return "installed";
  if (installing.has(entry.id)) return "installing";
  if (errors[entry.id] !== undefined) return "error";
  return "idle";
}

export function storeStatusText(phase: StoreInstallPhase, error?: string): string {
  switch (phase) {
    case "installed":
      return "已安装";
    case "installing":
      return "安装中…";
    case "error":
      return `安装失败：${error ?? "未知错误"}`;
    case "idle":
      return "在线安装";
  }
}

export function storeActionText(phase: StoreInstallPhase): string {
  switch (phase) {
    case "installed":
      return "打开";
    case "installing":
      return "安装中";
    case "error":
      return "重试";
    case "idle":
      return "安装";
  }
}
