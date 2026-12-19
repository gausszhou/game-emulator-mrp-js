/**
 * MRP 模拟器 —— 基于 Web Streams 的内存 gzip 流式解压。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 使用 `ReadableStream` + `DecompressionStream("gzip")`，Node 与浏览器
 * 共用同一实现，不依赖 `node:zlib`，也保持 DOM-free。
 */

/** 默认分块大小（字节）。 */
export const DEFAULT_GZIP_CHUNK_SIZE = 16 * 1024;
/** 默认单次流式解压最大输出（64 MiB），防止 gzip 炸弹耗尽内存。 */
export const DEFAULT_GZIP_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** 判断字节数组是否以 gzip 魔数（1F 8B）开头。 */
export function isGzipData(data: Uint8Array): boolean {
  return data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b;
}

export interface GzipStreamOptions {
  /** 输入分块大小（字节），默认 16 KiB。 */
  readonly chunkSize?: number;
  /** 解压输出字节上限，默认 64 MiB；超出时抛出 `RangeError`。 */
  readonly maxOutputBytes?: number;
}

function resolveChunkSize(value: number | undefined): number {
  const chunkSize = value ?? DEFAULT_GZIP_CHUNK_SIZE;
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError(`chunkSize 必须是正整数：${String(value)}`);
  }
  return chunkSize;
}

function resolveMaxOutputBytes(value: number | undefined): number {
  const limit = value ?? DEFAULT_GZIP_MAX_OUTPUT_BYTES;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError(`maxOutputBytes 必须是正整数：${String(value)}`);
  }
  return limit;
}

/**
 * 把内存中的 gzip 字节流分块解压为输出分块。
 *
 * 输入先按 `chunkSize` 切片送入 `ReadableStream`，再经
 * `DecompressionStream("gzip")` 输出；不会一次复制完整的解压结果。
 * 数据不是合法 gzip 流时抛出错误（由调用方决定是否包装）。
 */
export async function* gunzipStream(
  compressed: Uint8Array,
  options: GzipStreamOptions = {},
): AsyncGenerator<Uint8Array, void, void> {
  const chunkSize = resolveChunkSize(options.chunkSize);
  const maxOutputBytes = resolveMaxOutputBytes(options.maxOutputBytes);
  if (typeof DecompressionStream === "undefined") {
    throw new Error("当前运行时缺少 DecompressionStream，无法解压 gzip 资源");
  }
  if (typeof ReadableStream === "undefined") {
    throw new Error("当前运行时缺少 ReadableStream，无法流式解压 gzip 资源");
  }

  // 直接经 WritableStream / ReadableStream 两端喂入分块，避免不同 TS lib
  // 对 DecompressionStream 泛型签名的不一致。
  const decompressor = new DecompressionStream("gzip");
  const writer = decompressor.writable.getWriter();
  const reader = decompressor.readable.getReader();
  const pump = (async () => {
    for (let offset = 0; offset < compressed.length; offset += chunkSize) {
      const end = Math.min(offset + chunkSize, compressed.length);
      // 复制为独立 ArrayBuffer 支撑的 Uint8Array，兼容 DOM lib 的 BufferSource 约束。
      const chunk = new Uint8Array(end - offset);
      chunk.set(compressed.subarray(offset, end));
      await writer.write(chunk);
    }
    await writer.close();
  })();
  // 输入不是合法 gzip 时由 reader.read() 抛出原始错误；泵入侧错误避免未处理拒绝。
  pump.catch(() => undefined);
  try {
    let totalBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined && value.length > 0) {
        totalBytes += value.length;
        if (totalBytes > maxOutputBytes) {
          throw new RangeError(
            `gzip 解压输出超过上限 ${maxOutputBytes} 字节（已输出 ${totalBytes} 字节）`,
          );
        }
        yield new Uint8Array(value);
      }
    }
  } finally {
    // 正常结束或提前终止都取消读端（已结束时为 no-op），避免泵入任务悬挂。
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** 把异步分块流收集为单个字节数组。 */
export async function collectChunks(
  chunks: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of chunks) {
    if (chunk.length === 0) continue;
    parts.push(chunk);
    total += chunk.length;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/** 一次性把内存中的 gzip 数据解压为完整字节数组。 */
export async function gunzipBytes(
  compressed: Uint8Array,
  options: GzipStreamOptions = {},
): Promise<Uint8Array> {
  return collectChunks(gunzipStream(compressed, options));
}
