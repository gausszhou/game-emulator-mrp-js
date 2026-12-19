/**
 * MRP 模拟器 —— `.mrp` 包解析、资源读取与结构诊断测试（阶段 3）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 全部使用合成包（不依赖商业 MRP 文件）。
 */

import { describe, expect, it } from "vitest";
import {
  collectChunks,
  decodeGbkText,
  extractMrpToVfs,
  inspectMrp,
  MrpFormatError,
  MRP_EXT_HEADER_SIZE,
  MRP_EXT_MAGIC,
  MRP_HEADER_SIZE,
  MRP_MAGIC,
  parseMrp,
  VirtualFileSystem,
} from "../src/index.ts";
import { buildExtBytes, buildMrp } from "./mrpBuilder.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function samplePackage() {
  const code = new Uint8Array([0x37, 0x20, 0x70, 0x47]);
  return buildMrp({
    fileName: "sample.mrp",
    displayName: "Synthetic",
    authCode: "AUTHCODE",
    appId: 0x1234_5678,
    appVersion: 9,
    flags: 0b1001,
    formatVersion: 10002,
    vendor: "TestVendor",
    description: "Unit test package",
    screenWidth: 240,
    screenHeight: 320,
    platform: 2,
    entries: [
      { name: "main.bin", data: buildExtBytes(code) },
      { name: "readme.txt", data: bytes("hello synthetic mrp") },
      { name: "raw.dat", data: bytes("plain payload"), compress: false, flags: 7 },
      { name: "big.bin", data: new Uint8Array(30_000).fill(0x5a) },
    ],
  });
}

describe("MRP 包解析", () => {
  it("解析 240 字节头部元数据与 CRC32", () => {
    const { bytes: raw } = samplePackage();
    const pkg = parseMrp(raw);
    expect(pkg.header).toMatchObject({
      version: 287,
      declaredFileSize: raw.length,
      entryTableOffset: MRP_HEADER_SIZE,
      fileName: "sample.mrp",
      displayName: "Synthetic",
      authCode: "AUTHCODE",
      appId: 0x1234_5678,
      appVersion: 9,
      flags: 0b1001,
      formatVersion: 10002,
      vendor: "TestVendor",
      description: "Unit test package",
      screenWidth: 240,
      screenHeight: 320,
      platform: 2,
      extraHeaderSize: 0,
      crc32Valid: true,
      actualFileSize: raw.length,
    });
    expect(pkg.fileSize).toBe(raw.length);
    expect(pkg.diagnostics.warnings).toEqual([]);
    expect(pkg.diagnostics.entriesMatchBlocks).toBe(true);
    expect(pkg.entries.map((entry) => entry.name)).toEqual([
      "main.bin",
      "readme.txt",
      "raw.dat",
      "big.bin",
    ]);
    expect(pkg.entries[2]).toMatchObject({
      name: "raw.dat",
      compressed: false,
      flags: 7,
      dataSize: 13,
    });
    expect(pkg.blocks.map((block) => block.name)).toEqual(
      pkg.entries.map((entry) => entry.name),
    );
    expect(pkg.blocks.map((block) => block.compressed)).toEqual([true, true, false, true]);
  });

  it("rawBytes 返回与输入等价的原始包副本", () => {
    const { bytes: raw } = samplePackage();
    const pkg = parseMrp(raw);
    const copy = pkg.rawBytes();
    expect(Array.from(copy)).toEqual(Array.from(raw));
    copy[0] = 0;
    expect(pkg.rawBytes()[0]).toBe(raw[0]);
  });

  it("读取内部资源并自动解压 gzip，支持原始字节与流式读取", async () => {
    const { bytes: raw, entryOffsets } = samplePackage();
    const pkg = parseMrp(raw);
    expect(pkg.getEntry("main.bin")?.dataOffset).toBe(entryOffsets["main.bin"]);
    expect(pkg.getEntry("missing")).toBeUndefined();

    const main = await pkg.readEntry("main.bin");
    expect(Array.from(main)).toEqual(Array.from(buildExtBytes(new Uint8Array([0x37, 0x20, 0x70, 0x47]))));
    expect(new TextDecoder().decode(await pkg.readEntry("readme.txt"))).toBe(
      "hello synthetic mrp",
    );

    // 未压缩条目原样返回
    expect(new TextDecoder().decode(await pkg.readEntry("raw.dat"))).toBe("plain payload");

    // 原始字节仍是 gzip 流
    const rawMain = pkg.readEntryRaw("main.bin");
    expect(rawMain[0]).toBe(0x1f);
    expect(rawMain[1]).toBe(0x8b);
    expect(rawMain.length).toBe(pkg.getEntry("main.bin")!.dataSize);

    // 流式读取按小块解压，拼接结果一致
    const streamed = await collectChunks(pkg.streamEntry("big.bin", { chunkSize: 777 }));
    expect(streamed.length).toBe(30_000);
    expect(streamed.every((byte) => byte === 0x5a)).toBe(true);
    const chunks: number[] = [];
    for await (const chunk of pkg.streamEntry("big.bin", { chunkSize: 1024 })) {
      chunks.push(chunk.length);
    }
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.reduce((sum, size) => sum + size, 0)).toBe(30_000);

    await expect(pkg.readEntry("missing")).rejects.toThrow(
      expect.objectContaining({ code: "ENTRY_NOT_FOUND" }),
    );
    await expect(pkg.readEntry("missing")).rejects.toBeInstanceOf(MrpFormatError);
    expect(() => pkg.streamEntry("big.bin", { chunkSize: 0 })).toThrow(RangeError);
  });

  it("支持额外头部数据（条目表偏移后移）", () => {
    const extraHeader = new Uint8Array(16).fill(0xab);
    const { bytes: raw } = buildMrp({
      extraHeader,
      entries: [{ name: "a.bin", data: bytes("A"), compress: false }],
    });
    const pkg = parseMrp(raw);
    expect(pkg.diagnostics.header.entryTableOffset).toBe(0xf0 + 16);
    expect(pkg.diagnostics.header.extraHeaderSize).toBe(16);
    expect(pkg.diagnostics.entriesMatchBlocks).toBe(true);
    expect(Array.from(pkg.readEntryRaw("a.bin"))).toEqual([65]);
  });

  it("GBK 字符串解码（显示名 / 厂商 / 描述）", () => {
    expect(decodeGbkText(new Uint8Array([0xb2, 0xe2, 0xca, 0xd4]))).toBe("测试");
    expect(decodeGbkText(bytes("plain"))).toBe("plain");
  });
});

describe("MRP 结构诊断", () => {
  it("inspectMrp 只解析不执行并输出可读报告", () => {
    const { bytes: raw } = samplePackage();
    const { diagnostics, text } = inspectMrp(raw);
    expect(diagnostics.entries).toHaveLength(4);
    expect(text).toContain("MRP 包结构诊断");
    expect(text).toContain(`魔数: ${MRP_MAGIC}`);
    expect(text).toContain("格式版本: 287");
    expect(text).toContain("显示名: Synthetic");
    expect(text).toContain("应用 ID: 0x12345678");
    expect(text).toContain("屏幕: 240x320");
    expect(text).toContain("CRC32:");
    expect(text).toContain("有效");
    expect(text).toContain("名称=main.bin");
    expect(text).toContain("gzip=是");
    expect(text).toContain("类型=.bin");
    expect(text).toContain("gzip=否");
    expect(text).toContain("警告: 无");
  });

  it("CRC 错误、尾部多余字节与条目/区块不一致会给出警告", () => {
    const { bytes: raw } = buildMrp({
      corruptCrc: true,
      entries: [{ name: "a.bin", data: bytes("A"), compress: false }],
    });
    const pkg = parseMrp(raw);
    expect(pkg.header.crc32Valid).toBe(false);
    expect(pkg.diagnostics.warnings.some((line) => line.includes("CRC32 校验失败"))).toBe(
      true,
    );
    expect(inspectMrp(raw).text).toContain("无效");

    const trailing = new Uint8Array(raw.length + 10);
    trailing.set(raw);
    const withTrailing = parseMrp(trailing);
    expect(withTrailing.header.declaredFileSize).toBe(raw.length);
    expect(withTrailing.header.actualFileSize).toBe(raw.length + 10);
    expect(
      withTrailing.diagnostics.warnings.some((line) => line.includes("不一致")),
    ).toBe(true);

    // 只破坏数据区块名的首字节，条目表仍完整：解析成功并告警不一致
    const brokenBlocks = new Uint8Array(raw);
    const blockNameStart = pkg.diagnostics.tableEndOffset + 4;
    brokenBlocks[blockNameStart] = 0x58; // 'X' 替换首字符
    const mismatch = parseMrp(brokenBlocks);
    expect(mismatch.diagnostics.entriesMatchBlocks).toBe(false);
    expect(
      mismatch.diagnostics.warnings.some((line) => line.includes("不一致")),
    ).toBe(true);
    expect(mismatch.entries).toHaveLength(1);
  });
});

describe("畸形输入防护", () => {
  const expectError = (input: Uint8Array, code: string): void => {
    try {
      parseMrp(input);
      expect.unreachable(`期望抛出 ${code}`);
    } catch (error) {
      expect(error).toBeInstanceOf(MrpFormatError);
      expect((error as MrpFormatError).code).toBe(code);
    }
  };

  it("拒绝过短、坏魔数、声明大小越界与不支持的头格式", () => {
    expect(() => parseMrp("nope" as never)).toThrow(TypeError);
    expectError(new Uint8Array(10), "SHORT_FILE");
    expectError(new Uint8Array(240), "BAD_MAGIC");

    const { bytes: raw } = samplePackage();
    const badMagic = new Uint8Array(raw);
    badMagic[0] = 0x58;
    expectError(badMagic, "BAD_MAGIC");

    const truncated = raw.subarray(0, 300);
    expectError(truncated, "TRUNCATED");

    // 旧格式（条目表偏移 < 0xF0）
    const oldFormat = new Uint8Array(raw);
    new DataView(oldFormat.buffer).setUint32(0x0c, 0xe8, true);
    expectError(oldFormat, "UNSUPPORTED_FORMAT");

    // 声明文件大小小于 240
    const tinyDeclared = new Uint8Array(raw);
    new DataView(tinyDeclared.buffer).setUint32(0x08, 100, true);
    expectError(tinyDeclared, "BAD_HEADER");

    // 条目表偏移超出声明大小
    const badOffset = new Uint8Array(raw);
    new DataView(badOffset.buffer).setUint32(0x0c, raw.length + 4, true);
    expectError(badOffset, "BAD_HEADER");
  });

  it("拒绝没有条目与非法 gzip 数据；允许重复条目名并按后项覆盖、给出警告", async () => {
    expectError(buildMrp({ entries: [] }).bytes, "NO_ENTRIES");
    const duplicate = parseMrp(
      buildMrp({
        entries: [
          { name: "dup.bin", data: bytes("1"), compress: false },
          { name: "dup.bin", data: bytes("2"), compress: false },
        ],
      }).bytes,
    );
    expect(duplicate.entries.map((entry) => entry.name)).toEqual([
      "dup.bin",
      "dup.bin",
    ]);
    expect(duplicate.getEntry("dup.bin")?.dataOffset).toBe(
      duplicate.entries[1]!.dataOffset,
    );
    expect(new TextDecoder().decode(await duplicate.readEntry("dup.bin"))).toBe(
      "2",
    );
    expect(duplicate.diagnostics.warnings).toEqual([
      "存在重复条目名（按后项覆盖前项解析）：dup.bin",
    ]);

    // 不以 gzip 压缩、但内容恰好以 gzip 魔数开头 → 读取时解压失败
    const bogusGzip = buildMrp({
      entries: [
        {
          name: "bad.bin",
          data: new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]),
          compress: false,
        },
      ],
    });
    const pkg = parseMrp(bogusGzip.bytes);
    expect(pkg.entries[0]?.compressed).toBe(true);
    await expect(pkg.readEntry("bad.bin")).rejects.toMatchObject({ code: "BAD_GZIP" });
  });

  it("条目名越出 VFS 根目录时拒绝解包", async () => {
    const { bytes: raw } = buildMrp({
      entries: [{ name: "../escape.bin", data: bytes("x"), compress: false }],
    });
    const pkg = parseMrp(raw);
    const vfs = new VirtualFileSystem();
    await expect(extractMrpToVfs(pkg, vfs)).rejects.toMatchObject({ code: "PATH_ESCAPE" });
    expect(vfs.fileCount).toBe(0);
  });
});

describe("MRP 资源解包到 VFS", () => {
  it("默认解压写入 VFS，可按原样写入", async () => {
    const { bytes: raw } = samplePackage();
    const pkg = parseMrp(raw);
    const vfs = new VirtualFileSystem();
    const paths = await extractMrpToVfs(pkg, vfs);
    expect(paths).toEqual(["/main.bin", "/readme.txt", "/raw.dat", "/big.bin"]);
    expect(vfs.listFiles("/")).toEqual([
      "/big.bin",
      "/main.bin",
      "/raw.dat",
      "/readme.txt",
    ]);
    expect(new TextDecoder().decode(vfs.requireFile("/readme.txt"))).toBe(
      "hello synthetic mrp",
    );
    expect(vfs.requireFile("/big.bin").length).toBe(30_000);
    expect(vfs.requireFile("/main.bin")[0]).toBe("M".charCodeAt(0));
    expect(vfs.requireFile("/main.bin").length).toBeGreaterThan(MRP_EXT_HEADER_SIZE);
    expect(new TextDecoder().decode(vfs.requireFile("/main.bin").subarray(0, 8))).toBe(
      MRP_EXT_MAGIC,
    );

    const rawVfs = new VirtualFileSystem();
    await extractMrpToVfs(pkg, rawVfs, { decompress: false });
    expect(rawVfs.requireFile("/main.bin")[0]).toBe(0x1f);
    expect(rawVfs.requireFile("/main.bin")[1]).toBe(0x8b);
  });
});
