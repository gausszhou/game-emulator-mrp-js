/**
 * MRP 模拟器 —— ARM 寄存器名到 Unicorn 常量名的映射。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

/** 对外暴露的 ARM 寄存器名（PC 为偶数指令地址，模式由 CPSR.T 表示）。 */
export const ARM_REGISTERS = {
  r0: "ARM_REG_R0",
  r1: "ARM_REG_R1",
  r2: "ARM_REG_R2",
  r3: "ARM_REG_R3",
  r4: "ARM_REG_R4",
  r5: "ARM_REG_R5",
  r6: "ARM_REG_R6",
  r7: "ARM_REG_R7",
  r8: "ARM_REG_R8",
  r9: "ARM_REG_R9",
  r10: "ARM_REG_R10",
  r11: "ARM_REG_R11",
  r12: "ARM_REG_R12",
  sp: "ARM_REG_SP",
  lr: "ARM_REG_LR",
  pc: "ARM_REG_PC",
  cpsr: "ARM_REG_CPSR",
} as const;

export type ArmRegister = keyof typeof ARM_REGISTERS;

export const ARM_REGISTER_NAMES = Object.keys(ARM_REGISTERS) as ArmRegister[];
