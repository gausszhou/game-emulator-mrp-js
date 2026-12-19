/**
 * MRP 模拟器 —— 测试用真实 `.ext`：文件槽 / 路径槽的最小 ARM 镜像。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 这些镜像只用于测试 `RealExtRuntime` 与 Lua 会话的 VFS 接线，不依赖商业样本：
 *   - 写文件 helper 先 `mr_platEx(1204, "C:/saves")`，再打开 `slot1.dat`
 *     （mode = RDWR | CREATE）写入固定数据 `hello` 并关闭；
 *   - 查询路径 helper 把 `mr_platEx(1204, input)` 的输出指针 / 长度写回
 *     `callExtension` 的输出槽，因而可直接用返回的 `output` 检查当前路径；
 *   - 文件信息 helper 返回 `mr_fileInfo(input)` 的结果。
 */

const IMAGE_SIZE = 0x140;
const HELPER_OFFSET = 0x40;
const PATH_OFFSET = 0xe0;
const DATA_OFFSET = 0xf0;

/** 镜像 +8 的加载入口：调用 table[25] `_mr_c_function_new(helper, 20)`。 */
const LOAD_ENTRY_WORDS = [
  0xe92d_4010, // push {r4, lr}
  0xe28f_002c, // add r0, pc, #0x2c -> image+0x40（helper）
  0xe24f_1018, // sub r1, pc, #0x18 -> image+0
  0xe591_1000, // ldr r1, [r1]       ; table
  0xe591_2064, // ldr r2, [r1, #100] ; table[25]
  0xe3a0_1014, // mov r1, #20
  0xe12f_ff32, // blx r2
  0xe8bd_8010, // pop {r4, pc}
];

/**
 * helper：R1 为 `mr_platEx` code（测试传 1204），R2 为文件名。
 * 依次调用槽 38 / 40 / 43 / 41，返回 `mr_write` 的结果。
 */
export const FILE_WRITE_HELPER_WORDS = [
  0xe92d_4070, // push {r4, r5, r6, lr}
  0xe1a0_5002, // mov r5, r2          ; 文件名
  0xe1a0_6001, // mov r6, r1          ; platEx code
  0xe1a0_0006, // mov r0, r6
  0xe28f_1088, // add r1, pc, #0x88   ; image+0xe0 "C:/saves"
  0xe3a0_2008, // mov r2, #8
  0xe3a0_3000, // mov r3, #0
  0xe24d_d008, // sub sp, sp, #8
  0xe3a0_c000, // mov r12, #0
  0xe58d_c000, // str r12, [sp]
  0xe58d_c004, // str r12, [sp, #4]
  0xe24f_4074, // sub r4, pc, #0x74  ; image+0
  0xe594_4000, // ldr r4, [r4]       ; table
  0xe594_c098, // ldr r12, [r4, #152] ; table[38] mr_platEx
  0xe12f_ff3c, // blx r12
  0xe28d_d008, // add sp, sp, #8
  0xe1a0_0005, // mov r0, r5
  0xe3a0_100c, // mov r1, #12         ; RDWR | CREATE
  0xe24f_4090, // sub r4, pc, #0x90
  0xe594_4000, // ldr r4, [r4]
  0xe594_c0a0, // ldr r12, [r4, #160] ; table[40] mr_open
  0xe12f_ff3c, // blx r12
  0xe1a0_6000, // mov r6, r0          ; handle
  0xe1a0_0006, // mov r0, r6
  0xe28f_1048, // add r1, pc, #0x48   ; image+0xf0 "hello"
  0xe3a0_2005, // mov r2, #5
  0xe24f_40b0, // sub r4, pc, #0xb0
  0xe594_4000, // ldr r4, [r4]
  0xe594_c0ac, // ldr r12, [r4, #172] ; table[43] mr_write
  0xe12f_ff3c, // blx r12
  0xe1a0_5000, // mov r5, r0          ; 写结果
  0xe1a0_0006, // mov r0, r6
  0xe24f_40c8, // sub r4, pc, #0xc8
  0xe594_4000, // ldr r4, [r4]
  0xe594_c0a4, // ldr r12, [r4, #164] ; table[41] mr_close
  0xe12f_ff3c, // blx r12
  0xe1a0_0005, // mov r0, r5
  0xe8bd_8070, // pop {r4, r5, r6, pc}
];

/**
 * helper：调用 `mr_platEx(R1, R2, R3, output, output_len, 0)`，其中
 * output / output_len 使用 `callExtension` 传入的输出槽。
 */
export const PATH_QUERY_HELPER_WORDS = [
  0xe92d_4070, // push {r4, r5, r6, lr}
  0xe1a0_5001, // mov r5, r1          ; code
  0xe1a0_6002, // mov r6, r2          ; input
  0xe1a0_4003, // mov r4, r3          ; input_len
  0xe59d_c014, // ldr r12, [sp, #20]  ; callExtension 的 output_len 槽
  0xe59d_3010, // ldr r3, [sp, #16]   ; callExtension 的 output 槽
  0xe24d_d008, // sub sp, sp, #8
  0xe58d_c000, // str r12, [sp]       ; arg4 output_len
  0xe3a0_c000, // mov r12, #0
  0xe58d_c004, // str r12, [sp, #4]   ; arg5 cb
  0xe1a0_0005, // mov r0, r5
  0xe1a0_1006, // mov r1, r6
  0xe1a0_2004, // mov r2, r4
  0xe24f_c07c, // sub r12, pc, #0x7c  ; image+0
  0xe59c_c000, // ldr r12, [r12]
  0xe59c_c098, // ldr r12, [r12, #152] ; table[38]
  0xe12f_ff3c, // blx r12
  0xe28d_d008, // add sp, sp, #8
  0xe8bd_8070, // pop {r4, r5, r6, pc}
];

/** helper：返回 `mr_fileInfo(R2)`（槽 42）。 */
export const FILE_INFO_HELPER_WORDS = [
  0xe92d_4010, // push {r4, lr}
  0xe1a0_0002, // mov r0, r2
  0xe24f_4050, // sub r4, pc, #0x50 -> image+0
  0xe594_4000, // ldr r4, [r4]       ; table
  0xe594_40a8, // ldr r4, [r4, #168] ; table[42] mr_fileInfo
  0xe12f_ff34, // blx r4
  0xe8bd_8010, // pop {r4, pc}
];

/** 构建带指定 helper、`"C:/saves"` 与 `"hello"` 字面量的可加载镜像。 */
export function buildFileAccessExtension(helperWords: readonly number[]): Uint8Array {
  const image = new Uint8Array(IMAGE_SIZE);
  const view = new DataView(image.buffer);
  image.set(new TextEncoder().encode("MRPGCMAP"), 0);
  LOAD_ENTRY_WORDS.forEach((word, index) => {
    view.setUint32(8 + index * 4, word, true);
  });
  helperWords.forEach((word, index) => {
    view.setUint32(HELPER_OFFSET + index * 4, word, true);
  });
  image.set(new TextEncoder().encode("C:/saves\0"), PATH_OFFSET);
  image.set(new TextEncoder().encode("hello"), DATA_OFFSET);
  return image;
}
