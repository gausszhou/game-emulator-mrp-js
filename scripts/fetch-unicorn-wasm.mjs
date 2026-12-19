#!/usr/bin/env node
/**
 * MRP 模拟器 —— 获取 / 校验固定版本的 Unicorn Wasm 构建产物。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 用法：
 *   node scripts/fetch-unicorn-wasm.mjs --check   # 仅校验仓库内产物（不联网）
 *   node scripts/fetch-unicorn-wasm.mjs           # 下载固定 tarball 并写入 vendor
 *
 * 选型与许可证说明见 docs/adr/0003-vendored-unicorn-wasm.md 与 NOTICE。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const PACKAGE_NAME = "@alexaltea/unicorn-js";
const PACKAGE_VERSION = "2.1.4";
const TARBALL_URL =
  "https://registry.npmjs.org/@alexaltea/unicorn-js/-/unicorn-js-2.1.4.tgz";
const TARBALL_SHA256 =
  "f071d202289df08859bbfa0abe4cfebc7de44bd92988ab747c55a937cdfa2c9b";
const ARTIFACT_SHA256 =
  "13b0852dc0d9bdac7f25728913d57a496feee29b607388ac47d7e3344dec8422";
const ARTIFACT_TAR_PATH = "package/dist/unicorn_arm.js";
const DESTINATION = join(
  repoRoot,
  "packages",
  "unicorn",
  "vendor",
  "unicorn_arm.cjs",
);

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** 从 gzip 解压后的 tar 字节中取出指定路径的普通文件内容。 */
function extractTarEntry(tar, entryPath) {
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    // 两个全零块标志归档结束
    if (header.every((byte) => byte === 0)) break;

    const nameEnd = header.indexOf(0);
    const name = header
      .subarray(0, nameEnd === -1 ? 100 : nameEnd)
      .toString("utf8");
    const sizeText = header
      .subarray(124, 136)
      .toString("ascii")
      .replace(/\0.*$/, "")
      .trim();
    const size = Number.parseInt(sizeText || "0", 8);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`tar 条目大小无法解析：${name}（"${sizeText}"）`);
    }

    const dataStart = offset + 512;
    if (name === entryPath) {
      return tar.subarray(dataStart, dataStart + size);
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  throw new Error(`tarball 中找不到 ${entryPath}`);
}

function check() {
  if (!existsSync(DESTINATION)) {
    throw new Error(`缺少 vendored 产物：${DESTINATION}`);
  }
  const actual = sha256(readFileSync(DESTINATION));
  if (actual !== ARTIFACT_SHA256) {
    throw new Error(
      `Unicorn Wasm 产物校验失败：期望 ${ARTIFACT_SHA256}，实际 ${actual}`,
    );
  }
  console.log(
    `Unicorn Wasm 产物校验通过（${PACKAGE_NAME}@${PACKAGE_VERSION}，sha256 ${actual}）`,
  );
}

async function fetchArtifact() {
  const response = await fetch(TARBALL_URL);
  if (!response.ok) {
    throw new Error(
      `下载 ${TARBALL_URL} 失败：HTTP ${response.status} ${response.statusText}`,
    );
  }
  const tarball = Buffer.from(await response.arrayBuffer());
  const tarballDigest = sha256(tarball);
  if (tarballDigest !== TARBALL_SHA256) {
    throw new Error(
      `tarball 校验失败：期望 ${TARBALL_SHA256}，实际 ${tarballDigest}`,
    );
  }

  const tar = gunzipSync(tarball);
  const artifact = Buffer.from(extractTarEntry(tar, ARTIFACT_TAR_PATH));
  const artifactDigest = sha256(artifact);
  if (artifactDigest !== ARTIFACT_SHA256) {
    throw new Error(
      `产物校验失败：期望 ${ARTIFACT_SHA256}，实际 ${artifactDigest}`,
    );
  }

  mkdirSync(dirname(DESTINATION), { recursive: true });
  writeFileSync(DESTINATION, artifact);
  console.log(
    `已写入 ${DESTINATION.slice(repoRoot.length + 1)}（${PACKAGE_NAME}@${PACKAGE_VERSION}，sha256 ${artifactDigest}）`,
  );
}

const checkOnly = process.argv.includes("--check");
try {
  if (checkOnly) {
    check();
  } else {
    await fetchArtifact();
  }
} catch (error) {
  console.error(
    `Unicorn Wasm 处理失败：${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
