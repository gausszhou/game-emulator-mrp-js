/**
 * MRP 模拟器 —— 字节环形缓冲（音频 / 网络共用的有界 FIFO）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

export class ByteRingBuffer {
  readonly capacity: number;

  readonly #storage: Uint8Array;
  #head = 0;
  #tail = 0;
  #length = 0;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`环形缓冲容量必须是正整数：${String(capacity)}`);
    }
    this.capacity = capacity;
    this.#storage = new Uint8Array(capacity);
  }

  /** 当前可读字节数。 */
  get available(): number {
    return this.#length;
  }

  /** 当前剩余可写字节数。 */
  get free(): number {
    return this.capacity - this.#length;
  }

  /** 写入数据（超过剩余容量时截断），返回实际写入字节数。 */
  write(data: Uint8Array): number {
    if (!(data instanceof Uint8Array)) {
      throw new TypeError("ByteRingBuffer.write 需要 Uint8Array");
    }
    const count = Math.min(data.length, this.free);
    if (count === 0) return 0;
    const firstPart = Math.min(count, this.capacity - this.#tail);
    this.#storage.set(data.subarray(0, firstPart), this.#tail);
    const secondPart = count - firstPart;
    if (secondPart > 0) {
      this.#storage.set(data.subarray(firstPart, count), 0);
    }
    this.#tail = (this.#tail + count) % this.capacity;
    this.#length += count;
    return count;
  }

  /** 读取至多 `maxLength` 字节；没有数据时返回空数组。 */
  read(maxLength: number): Uint8Array {
    if (!Number.isInteger(maxLength) || maxLength < 0) {
      throw new RangeError(`read 长度必须是非负整数：${String(maxLength)}`);
    }
    const count = Math.min(maxLength, this.#length);
    const result = new Uint8Array(count);
    if (count === 0) return result;
    const firstPart = Math.min(count, this.capacity - this.#head);
    result.set(this.#storage.subarray(this.#head, this.#head + firstPart), 0);
    const secondPart = count - firstPart;
    if (secondPart > 0) {
      result.set(this.#storage.subarray(0, secondPart), firstPart);
    }
    this.#head = (this.#head + count) % this.capacity;
    this.#length -= count;
    return result;
  }

  /** 清空缓冲区（不改变容量）。 */
  clear(): void {
    this.#head = 0;
    this.#tail = 0;
    this.#length = 0;
  }
}
