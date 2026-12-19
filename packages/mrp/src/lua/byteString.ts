/**
 * MRP 模拟器 —— Lua 字节串与 Uint8Array 的互转辅助。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * Mythroad 字符串是 0..255 字节串：JS 字符串的每个 charCode 对应一个字节。
 */

/** Lua 字节串 → Uint8Array（高位截断为 8 位，保持与脚本字节串约定一致）。 */
export function luaStringToBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index) & 0xff;
  }
  return bytes;
}

/** Uint8Array → Lua 字节串。 */
export function bytesToLuaString(bytes: Uint8Array): string {
  let result = "";
  const chunkSize = 8192;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    result += String.fromCharCode(...chunk);
  }
  return result;
}
