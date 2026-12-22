/**
 * MRP 模拟器 —— Mythroad Lua 5.0 虚拟机（35 条指令、闭包 / 表 / 元方法 / 原生函数）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 语义参照 Lua 5.0.2 官方实现（MIT，见 NOTICE）并适配 Mythroad 差异：
 *   - 签名字节码由 `chunk.ts` 解析；RK 编码使用 `MAXSTACK = 250` 分界
 *     （操作数 >= 250 表示常量 K(操作数-250)，而不是简单的 bit8 标志）；
 *   - `lua_Number` 按 32 位有符号整数运算（加 / 减 / 乘 / 除法截断均取 int32）；
 *   - `OP_CLOSURE` 后跟随 `nups` 条伪指令（`MOVE` 捕获栈寄存器 / `GETUPVAL`
 *     共享父 upvalue），由解释器消费；
 *   - 每条指令计数受 `instructionBudget` 限制（默认 5,000,000），耗尽抛出
 *     `LuaBudgetError`，且不可被 Lua `pcall` 吞掉，防止恶意死循环卡住宿主。
 */

import {
  LuaBudgetError,
  LuaClosure,
  LuaError,
  LuaNativeFunction,
  LuaTable,
  LuaUpvalue,
  isLuaFunction,
  luaNumber,
  luaRawTostring,
  luaTruthy,
  luaTypeName,
  type LuaFunction,
  type LuaValue,
} from "./value.ts";
import {
  LUA50_MAXSTACK,
  LUA50_NUM_OPCODES,
  parseLuaChunk,
  type LuaConstant,
  type LuaProto,
} from "./chunk.ts";

const OP_MOVE = 0;
const OP_LOADK = 1;
const OP_LOADBOOL = 2;
const OP_LOADNIL = 3;
const OP_GETUPVAL = 4;
const OP_GETGLOBAL = 5;
const OP_GETTABLE = 6;
const OP_SETGLOBAL = 7;
const OP_SETUPVAL = 8;
const OP_SETTABLE = 9;
const OP_NEWTABLE = 10;
const OP_SELF = 11;
const OP_ADD = 12;
const OP_SUB = 13;
const OP_MUL = 14;
const OP_DIV = 15;
const OP_POW = 16;
const OP_UNM = 17;
const OP_NOT = 18;
const OP_CONCAT = 19;
const OP_JMP = 20;
const OP_EQ = 21;
const OP_LT = 22;
const OP_LE = 23;
const OP_TEST = 24;
const OP_CALL = 25;
const OP_TAILCALL = 26;
const OP_RETURN = 27;
const OP_FORLOOP = 28;
const OP_TFORLOOP = 29;
const OP_TFORPREP = 30;
const OP_SETLIST = 31;
const OP_SETLISTO = 32;
const OP_CLOSE = 33;
const OP_CLOSURE = 34;

const LFIELDS_PER_FLUSH = 32;
const DEFAULT_MAX_CALL_DEPTH = 200;
const DEFAULT_INSTRUCTION_BUDGET = 5_000_000;

export interface LuaVmOptions {
  readonly globals?: LuaTable;
  /** 最大嵌套 Lua 调用深度（防原生栈溢出），默认 200。 */
  readonly maxCallDepth?: number;
  /** 初始指令预算（每次 `run`/`execute` 前重置）；默认 5,000,000。 */
  readonly instructionBudget?: number;
  /** 是否启用 debug 帧记录（异常时提供调用栈），默认 true。 */
  readonly debugTrace?: boolean;
}

interface LuaFrame {
  readonly closure: LuaClosure;
  readonly regs: LuaValue[];
  pc: number;
  top: number;
  readonly openUpvalues: Map<number, LuaUpvalue>;
  closed: boolean;
}

export interface LuaCallSite {
  readonly source: string | null;
  readonly lineDefined: number;
  readonly pc: number;
}

function constantToValue(constant: LuaConstant): LuaValue {
  switch (constant.type) {
    case "nil":
      return undefined;
    case "boolean":
      return constant.value;
    case "number":
      return luaNumber(constant.value);
    case "string":
      return constant.value;
  }
}

function i32(value: number): number {
  return luaNumber(value);
}

function asLuaError(error: unknown): LuaError {
  if (error instanceof LuaError || error instanceof LuaBudgetError) {
    return error as LuaError;
  }
  const message = error instanceof Error ? error.message : String(error);
  return new LuaError(message, undefined, error);
}

export class LuaVm {
  readonly globals: LuaTable;
  readonly maxCallDepth: number;
  readonly debugTrace: boolean;
  readonly #typeMetatables = new Map<string, LuaTable>();
  readonly #frames: LuaFrame[] = [];
  #callDepth = 0;
  readonly #defaultInstructionBudget: number;
  #instructionBudget: number;
  #instructionsExecuted = 0;
  /** 原生 `print` 输出（宿主可读取 / 清空）。 */
  readonly output: string[] = [];

  constructor(options: LuaVmOptions = {}) {
    this.globals = options.globals ?? new LuaTable();
    this.maxCallDepth = options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
    this.debugTrace = options.debugTrace ?? true;
    this.#defaultInstructionBudget =
      options.instructionBudget ?? DEFAULT_INSTRUCTION_BUDGET;
    this.#instructionBudget = this.#defaultInstructionBudget;
    if (!Number.isFinite(this.#instructionBudget) || this.#instructionBudget < 0) {
      throw new RangeError(
        `instructionBudget 非法：${String(options.instructionBudget)}`,
      );
    }
  }

  get instructionBudget(): number {
    return this.#instructionBudget;
  }

  set instructionBudget(value: number) {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`instructionBudget 非法：${String(value)}`);
    }
    this.#instructionBudget = value;
  }

  get instructionsExecuted(): number {
    return this.#instructionsExecuted;
  }

  resetBudget(budget: number = DEFAULT_INSTRUCTION_BUDGET): void {
    this.instructionBudget = budget;
  }

  get callDepth(): number {
    return this.#callDepth;
  }

  /** 当前调用栈快照（自底向上；关闭 debugTrace 时为空）。 */
  callStack(): LuaCallSite[] {
    if (!this.debugTrace) return [];
    return this.#frames.map((frame) => ({
      source: frame.closure.proto.source,
      lineDefined: frame.closure.proto.lineDefined,
      pc: frame.pc,
    }));
  }

  setGlobal(name: string, value: LuaValue): void {
    this.globals.rawSet(name, value);
  }

  getGlobal(name: string): LuaValue {
    return this.globals.rawGet(name);
  }

  setTypeMetatable(typeName: string, table: LuaTable | undefined): void {
    if (table === undefined) this.#typeMetatables.delete(typeName);
    else this.#typeMetatables.set(typeName, table);
  }

  getTypeMetatable(typeName: string): LuaTable | undefined {
    return this.#typeMetatables.get(typeName);
  }

  /** 按 Lua 语义比较（数字 / 字符串 / `__lt` 元方法）；供标准库 `table.sort` 使用。 */
  lessThan(left: LuaValue, right: LuaValue): boolean {
    return this.#lessThan(left, right);
  }

  greaterThan(left: LuaValue, right: LuaValue): boolean {
    return this.#lessThan(right, left);
  }

  getMetatable(value: LuaValue): LuaTable | undefined {
    if (value instanceof LuaTable) return value.metatable;
    if (value instanceof LuaClosure || value instanceof LuaNativeFunction) {
      return this.#typeMetatables.get("function");
    }
    return this.#typeMetatables.get(luaTypeName(value));
  }

  getMetafield(value: LuaValue, event: string): LuaValue {
    return this.getMetatable(value)?.rawGet(event);
  }

  /** 解析 `.mr` 字节或已解析原型为可执行闭包（顶层 upvalue 初始为 nil）。 */
  loadChunk(chunk: Uint8Array | LuaProto): LuaClosure {
    const proto = chunk instanceof Uint8Array ? parseLuaChunk(chunk) : chunk;
    const upvalues = Array.from({ length: proto.nups }, () =>
      LuaUpvalue.closed(undefined),
    );
    return new LuaClosure(proto, upvalues);
  }

  /** 执行主 chunk（等价于调用闭包并重置指令预算）。 */
  execute(
    chunk: Uint8Array | LuaProto | LuaClosure,
    args: readonly LuaValue[] = [],
    budget?: number,
  ): LuaValue[] {
    const closure =
      chunk instanceof LuaClosure ? chunk : this.loadChunk(chunk);
    this.resetBudget(budget ?? this.#defaultInstructionBudget);
    return this.call(closure, args);
  }

  /** 调用 Lua 闭包 / 原生函数 / 带 `__call` 元方法的对象，返回结果数组。 */
  call(callee: LuaValue, args: readonly LuaValue[] = []): LuaValue[] {
    const callable = this.#resolveCallable(callee);
    if (this.#callDepth >= this.maxCallDepth) {
      throw new LuaError("stack overflow (Lua call depth exceeded)");
    }
    this.#callDepth += 1;
    try {
      if (callable instanceof LuaClosure) {
        return this.#runLuaClosure(callable, args);
      }
      const raw = callable.implementation(this, args);
      if (raw === undefined) return [];
      if (Array.isArray(raw)) return raw as LuaValue[];
      return [raw as LuaValue];
    } catch (error) {
      throw asLuaError(error);
    } finally {
      this.#callDepth -= 1;
    }
  }

  #resolveCallable(value: LuaValue): LuaFunction {
    if (isLuaFunction(value)) return value;
    const meta = this.getMetafield(value, "__call");
    if (isLuaFunction(meta)) {
      const original = value;
      const wrapped = new LuaNativeFunction("__call", (vm, args) => {
        return vm.call(meta, [original, ...args]);
      });
      return wrapped;
    }
    throw new LuaError(`attempt to call a ${luaTypeName(value)} value`);
  }

  #runLuaClosure(
    closure: LuaClosure,
    args: readonly LuaValue[],
  ): LuaValue[] {
    const proto = closure.proto;
    const registerCount = Math.max(
      proto.maxStackSize,
      proto.numparams + (proto.isVararg !== 0 ? 1 : 0),
      1,
    );
    const regs: LuaValue[] = new Array<LuaValue>(registerCount).fill(undefined);
    for (let index = 0; index < proto.numparams; index += 1) {
      regs[index] = args[index];
    }
    if (proto.isVararg !== 0) {
      const extras = args.slice(proto.numparams);
      const argTable = new LuaTable();
      for (let index = 0; index < extras.length; index += 1) {
        argTable.rawSet(index + 1, extras[index]);
      }
      argTable.rawSet("n", i32(extras.length));
      if (regs.length <= proto.numparams) regs.length = proto.numparams + 1;
      regs[proto.numparams] = argTable;
    }
    const frame: LuaFrame = {
      closure,
      regs,
      pc: 0,
      top: regs.length,
      openUpvalues: new Map(),
      closed: false,
    };
    if (this.#frames.length >= this.maxCallDepth) {
      throw new LuaError("stack overflow (Lua call depth exceeded)");
    }
    this.#frames.push(frame);
    try {
      return this.#executeFrame(frame);
    } catch (error) {
      throw asLuaError(error);
    } finally {
      this.#closeUpvalues(frame, 0);
      this.#frames.pop();
    }
  }

  #executeFrame(frame: LuaFrame): LuaValue[] {
    const proto = frame.closure.proto;
    const code = proto.code;
    const constants = proto.constants;
    const regs = frame.regs;
    const closure = frame.closure;

    const setReg = (index: number, value: LuaValue): void => {
      if (index >= regs.length) {
        regs.length = index + 1;
      }
      regs[index] = value;
    };
    const getReg = (index: number): LuaValue => regs[index];
    const constantAt = (index: number): LuaValue => {
      const constant = constants[index];
      if (constant === undefined) {
        throw new LuaError(`invalid constant index ${index}`);
      }
      return constantToValue(constant);
    };
    const rk = (operand: number): LuaValue => {
      if (operand >= LUA50_MAXSTACK) {
        return constantAt(operand - LUA50_MAXSTACK);
      }
      return getReg(operand);
    };
    const globalName = (bx: number): string => {
      const value = constantAt(bx);
      if (typeof value !== "string") {
        throw new LuaError("GETGLOBAL/SETGLOBAL 常量必须是字符串");
      }
      return value;
    };
    const closeUpvalues = (minimum = 0): void => {
      this.#closeUpvalues(frame, minimum);
    };

    for (;;) {
      if (this.#instructionBudget !== undefined) {
        if (this.#instructionBudget <= 0) {
          throw new LuaBudgetError();
        }
        this.#instructionBudget -= 1;
      }
      this.#instructionsExecuted += 1;
      const instruction = code[frame.pc];
      if (instruction === undefined) {
        throw new LuaError("unexpected end of Lua bytecode");
      }
      frame.pc += 1;
      const op = instruction & 0x3f;
      const A = (instruction >>> 24) & 0xff;
      const B = (instruction >>> 15) & 0x1ff;
      const C = (instruction >>> 6) & 0x1ff;
      const Bx = (instruction >>> 6) & 0x3ffff;
      const sBx = Bx - 131071;

      switch (op) {
        case OP_MOVE:
          setReg(A, getReg(B));
          break;
        case OP_LOADK:
          setReg(A, constantAt(Bx));
          break;
        case OP_LOADBOOL:
          setReg(A, B !== 0);
          if (C !== 0) frame.pc += 1;
          break;
        case OP_LOADNIL:
          if (B >= A) {
            for (let index = A; index <= B; index += 1) setReg(index, undefined);
          } else {
            setReg(A, undefined);
          }
          break;
        case OP_GETUPVAL: {
          const upvalue = closure.upvalues[B];
          if (upvalue === undefined) {
            throw new LuaError(`invalid upvalue index ${B}`);
          }
          setReg(A, upvalue.get());
          break;
        }
        case OP_GETGLOBAL:
          setReg(A, this.getIndex(this.globals, globalName(Bx)));
          break;
        case OP_GETTABLE:
          setReg(A, this.getIndex(getReg(B), rk(C)));
          break;
        case OP_SETGLOBAL:
          this.setIndex(this.globals, globalName(Bx), getReg(A));
          break;
        case OP_SETUPVAL: {
          const upvalue = closure.upvalues[B];
          if (upvalue === undefined) {
            throw new LuaError(`invalid upvalue index ${B}`);
          }
          upvalue.set(getReg(A));
          break;
        }
        case OP_SETTABLE:
          this.setIndex(getReg(A), rk(B), rk(C));
          break;
        case OP_NEWTABLE:
          setReg(A, new LuaTable());
          break;
        case OP_SELF: {
          const receiver = getReg(B);
          setReg(A + 1, receiver);
          setReg(A, this.getIndex(receiver, rk(C)));
          break;
        }
        case OP_ADD:
          setReg(A, this.#arithmetic("__add", rk(B), rk(C), (a, b) => i32(a + b)));
          break;
        case OP_SUB:
          setReg(A, this.#arithmetic("__sub", rk(B), rk(C), (a, b) => i32(a - b)));
          break;
        case OP_MUL:
          setReg(A, this.#arithmetic("__mul", rk(B), rk(C), (a, b) => i32(a * b)));
          break;
        case OP_DIV:
          setReg(
            A,
            this.#arithmetic("__div", rk(B), rk(C), (a, b) => {
              if (b === 0) throw new LuaError("attempt to divide by zero");
              return i32(Math.trunc(a / b));
            }),
          );
          break;
        case OP_POW:
          setReg(
            A,
            this.#arithmetic("__pow", rk(B), rk(C), (a, b) =>
              i32(Math.pow(a, b)),
            ),
          );
          break;
        case OP_UNM: {
          const value = getReg(B);
          const number = this.toNumber(value);
          if (number !== undefined) {
            setReg(A, i32(-number));
          } else {
            const result = this.#callMetamethod(value, "__unm", [value]);
            if (result === undefined) {
              throw new LuaError(
                `attempt to perform arithmetic on a ${luaTypeName(value)} value`,
              );
            }
            setReg(A, result[0]);
          }
          break;
        }
        case OP_NOT:
          setReg(A, !luaTruthy(getReg(B)));
          break;
        case OP_CONCAT: {
          let result = getReg(C);
          for (let index = C - 1; index >= B; index -= 1) {
            result = this.#concatTwo(getReg(index), result);
          }
          setReg(A, result);
          break;
        }
        case OP_JMP:
          frame.pc += sBx;
          break;
        case OP_EQ:
        case OP_LT:
        case OP_LE: {
          const left = rk(B);
          const right = rk(C);
          const truth =
            op === OP_EQ
              ? this.#equals(left, right)
              : op === OP_LT
                ? this.#lessThan(left, right)
                : this.#lessEqual(left, right);
          if (truth !== (A !== 0)) {
            frame.pc += 1;
          } else {
            const jump = code[frame.pc];
            if (jump === undefined) throw new LuaError("expected JMP after compare");
            const jumpSBx = ((jump >>> 6) & 0x3ffff) - 131071;
            frame.pc += jumpSBx + 1;
          }
          break;
        }
        case OP_TEST: {
          const value = getReg(B);
          if (!luaTruthy(value) === (C !== 0)) {
            frame.pc += 1;
          } else {
            setReg(A, value);
            const jump = code[frame.pc];
            if (jump === undefined) throw new LuaError("expected JMP after TEST");
            const jumpSBx = ((jump >>> 6) & 0x3ffff) - 131071;
            frame.pc += jumpSBx + 1;
          }
          break;
        }
        case OP_CALL: {
          const nargs = B !== 0 ? B - 1 : Math.max(0, frame.top - (A + 1));
          if (B !== 0) frame.top = A + B;
          const callee = getReg(A);
          const args: LuaValue[] = [];
          for (let index = 0; index < nargs; index += 1) {
            args.push(getReg(A + 1 + index));
          }
          const results = this.call(callee, args);
          if (C === 0) {
            for (let index = 0; index < results.length; index += 1) {
              setReg(A + index, results[index]);
            }
            frame.top = A + results.length;
          } else {
            const wanted = C - 1;
            for (let index = 0; index < wanted; index += 1) {
              setReg(A + index, results[index]);
            }
            frame.top = proto.maxStackSize;
          }
          break;
        }
        case OP_TAILCALL: {
          const nargs = B !== 0 ? B - 1 : Math.max(0, frame.top - (A + 1));
          if (B !== 0) frame.top = A + B;
          const callee = getReg(A);
          const args: LuaValue[] = [];
          for (let index = 0; index < nargs; index += 1) {
            args.push(getReg(A + 1 + index));
          }
          closeUpvalues(0);
          return this.call(callee, args);
        }
        case OP_RETURN: {
          const count = B !== 0 ? B - 1 : Math.max(0, frame.top - A);
          const results: LuaValue[] = [];
          for (let index = 0; index < count; index += 1) {
            results.push(getReg(A + index));
          }
          closeUpvalues(0);
          return results;
        }
        case OP_FORLOOP: {
          const indexValue = getReg(A);
          if (typeof indexValue !== "number") {
            throw new LuaError("`for' initial value must be a number");
          }
          const limit = this.toNumber(getReg(A + 1));
          if (limit === undefined) {
            throw new LuaError("`for' limit must be a number");
          }
          const step = this.toNumber(getReg(A + 2));
          if (step === undefined) {
            throw new LuaError("`for' step must be a number");
          }
          const next = i32(indexValue + step);
          if (step > 0 ? next <= limit : next >= limit) {
            setReg(A, next);
            frame.pc += sBx;
          }
          break;
        }
        case OP_TFORLOOP: {
          const nvar = C + 1;
          const generator = getReg(A);
          const results = this.call(generator, [getReg(A + 1), getReg(A + 2)]);
          for (let index = 0; index < nvar; index += 1) {
            setReg(A + 2 + index, results[index]);
          }
          if (getReg(A + 2) === undefined) {
            frame.pc += 1;
          } else {
            const jump = code[frame.pc];
            if (jump === undefined) throw new LuaError("expected JMP after TFORLOOP");
            const jumpSBx = ((jump >>> 6) & 0x3ffff) - 131071;
            frame.pc += jumpSBx + 1;
          }
          break;
        }
        case OP_TFORPREP: {
          const iterator = getReg(A);
          if (iterator instanceof LuaTable) {
            setReg(A + 1, iterator);
            setReg(A, this.getIndex(this.globals, "next"));
          }
          frame.pc += sBx;
          break;
        }
        case OP_SETLIST:
        case OP_SETLISTO: {
          const table = getReg(A);
          if (!(table instanceof LuaTable)) {
            throw new LuaError("attempt to index a non-table value");
          }
          let count: number;
          if (op === OP_SETLIST) {
            count = (Bx & (LFIELDS_PER_FLUSH - 1)) + 1;
          } else {
            count = Math.max(0, frame.top - A - 1);
            frame.top = proto.maxStackSize;
          }
          const base = Bx & ~(LFIELDS_PER_FLUSH - 1);
          for (let index = count; index >= 1; index -= 1) {
            table.rawSet(base + index, getReg(A + index));
          }
          break;
        }
        case OP_CLOSE:
          closeUpvalues(A);
          break;
        case OP_CLOSURE: {
          const child = proto.protos[Bx];
          if (child === undefined) {
            throw new LuaError(`invalid child proto index ${Bx}`);
          }
          const upvalues: LuaUpvalue[] = [];
          for (let index = 0; index < child.nups; index += 1) {
            const pseudo = code[frame.pc];
            if (pseudo === undefined) {
              throw new LuaError("unexpected end of CLOSURE upvalue bindings");
            }
            frame.pc += 1;
            const pseudoOp = pseudo & 0x3f;
            const pseudoB = (pseudo >>> 15) & 0x1ff;
            if (pseudoOp === OP_GETUPVAL) {
              const parent = closure.upvalues[pseudoB];
              if (parent === undefined) {
                throw new LuaError(`invalid upvalue index ${pseudoB}`);
              }
              upvalues.push(parent);
            } else if (pseudoOp === OP_MOVE) {
              const existing = frame.openUpvalues.get(pseudoB);
              if (existing !== undefined) {
                upvalues.push(existing);
              } else {
                const upvalue = LuaUpvalue.open(frame, pseudoB);
                frame.openUpvalues.set(pseudoB, upvalue);
                upvalues.push(upvalue);
              }
            } else {
              throw new LuaError(
                `invalid CLOSURE upvalue binding opcode ${pseudoOp}`,
              );
            }
          }
          setReg(A, new LuaClosure(child, upvalues));
          break;
        }
        default:
          throw new LuaError(`unsupported Lua opcode ${op}`);
      }
    }
  }

  #closeUpvalues(frame: LuaFrame, minimum: number): void {
    if (frame.closed) return;
    for (const [index, upvalue] of frame.openUpvalues) {
      if (index >= minimum) {
        upvalue.close();
        frame.openUpvalues.delete(index);
      }
    }
    if (minimum <= 0) frame.closed = true;
  }

  #arithmetic(
    event: string,
    left: LuaValue,
    right: LuaValue,
    operation: (a: number, b: number) => number,
  ): LuaValue {
    const a = this.toNumber(left);
    const b = this.toNumber(right);
    if (a !== undefined && b !== undefined) return operation(a, b);
    const result = this.#callMetamethod(left, event, [left, right]);
    if (result !== undefined) return result[0];
    throw new LuaError(
      `attempt to perform arithmetic on a ${luaTypeName(
        a === undefined ? left : right,
      )} value`,
    );
  }

  #callMetamethod(
    value: LuaValue,
    event: string,
    args: readonly LuaValue[],
  ): LuaValue[] | undefined {
    const metamethod = this.getMetafield(value, event);
    if (metamethod === undefined) return undefined;
    if (!isLuaFunction(metamethod)) {
      throw new LuaError(`attempt to call a ${luaTypeName(metamethod)} value`);
    }
    return this.call(metamethod, args);
  }

  #concatTwo(left: LuaValue, right: LuaValue): LuaValue {
    const canLeft = typeof left === "string" || typeof left === "number";
    const canRight = typeof right === "string" || typeof right === "number";
    if (canLeft && canRight) {
      return `${luaRawTostring(left)}${luaRawTostring(right)}`;
    }
    const leftMeta = this.getMetafield(left, "__concat");
    if (leftMeta !== undefined) {
      return this.call(leftMeta, [left, right])[0];
    }
    const rightMeta = this.getMetafield(right, "__concat");
    if (rightMeta !== undefined) {
      return this.call(rightMeta, [left, right])[0];
    }
    throw new LuaError(
      `attempt to concatenate a ${luaTypeName(
        canLeft ? right : left,
      )} value`,
    );
  }

  #equals(left: LuaValue, right: LuaValue): boolean {
    if (left === right) return true;
    if (typeof left !== typeof right) return false;
    if (left === undefined || right === undefined) return true;
    if (
      typeof left === "number" ||
      typeof right === "number" ||
      typeof left === "boolean" ||
      typeof right === "boolean" ||
      typeof left === "string" ||
      typeof right === "string"
    ) {
      return left === right;
    }
    if (left instanceof LuaTable && right instanceof LuaTable) {
      const leftMeta = left.metatable?.rawGet("__eq");
      const rightMeta = right.metatable?.rawGet("__eq");
      if (
        leftMeta !== undefined &&
        rightMeta !== undefined &&
        leftMeta === rightMeta &&
        isLuaFunction(leftMeta)
      ) {
        return luaTruthy(this.call(leftMeta, [left, right])[0]);
      }
    }
    return false;
  }

  #lessThan(left: LuaValue, right: LuaValue): boolean {
    if (typeof left !== typeof right) {
      throw new LuaError(
        `attempt to compare ${luaTypeName(left)} with ${luaTypeName(right)}`,
      );
    }
    if (typeof left === "number" && typeof right === "number") {
      return left < right;
    }
    if (typeof left === "string" && typeof right === "string") {
      return left < right;
    }
    const leftMeta = this.getMetafield(left, "__lt");
    const rightMeta = this.getMetafield(right, "__lt");
    if (
      leftMeta !== undefined &&
      rightMeta !== undefined &&
      leftMeta === rightMeta &&
      isLuaFunction(leftMeta)
    ) {
      return luaTruthy(this.call(leftMeta, [left, right])[0]);
    }
    throw new LuaError(
      `attempt to compare ${luaTypeName(left)} with ${luaTypeName(right)}`,
    );
  }

  #lessEqual(left: LuaValue, right: LuaValue): boolean {
    if (typeof left !== typeof right) {
      throw new LuaError(
        `attempt to compare ${luaTypeName(left)} with ${luaTypeName(right)}`,
      );
    }
    if (typeof left === "number" && typeof right === "number") {
      return left <= right;
    }
    if (typeof left === "string" && typeof right === "string") {
      return left <= right;
    }
    const leftMeta = this.getMetafield(left, "__le");
    const rightMeta = this.getMetafield(right, "__le");
    if (
      leftMeta !== undefined &&
      rightMeta !== undefined &&
      leftMeta === rightMeta &&
      isLuaFunction(leftMeta)
    ) {
      return luaTruthy(this.call(leftMeta, [left, right])[0]);
    }
    const leftLt = this.getMetafield(left, "__lt");
    const rightLt = this.getMetafield(right, "__lt");
    if (
      leftLt !== undefined &&
      rightLt !== undefined &&
      leftLt === rightLt &&
      isLuaFunction(leftLt)
    ) {
      return !luaTruthy(this.call(leftLt, [right, left])[0]);
    }
    throw new LuaError(
      `attempt to compare ${luaTypeName(left)} with ${luaTypeName(right)}`,
    );
  }

  /** 原始 / 元方法感知的表索引读取。 */
  getIndex(target: LuaValue, key: LuaValue): LuaValue {
    let current = target;
    for (let loop = 0; loop < 100; loop += 1) {
      if (current instanceof LuaTable) {
        const raw = current.rawGet(key);
        if (raw !== undefined) return raw;
        const metamethod = current.metatable?.rawGet("__index");
        if (metamethod === undefined) return undefined;
        if (isLuaFunction(metamethod)) {
          return this.call(metamethod, [current, key])[0];
        }
        current = metamethod;
        continue;
      }
      const metamethod = this.getMetafield(current, "__index");
      if (metamethod === undefined) {
        throw new LuaError(
          `attempt to index a ${luaTypeName(current)} value`,
        );
      }
      if (isLuaFunction(metamethod)) {
        return this.call(metamethod, [current, key])[0];
      }
      current = metamethod;
    }
    throw new LuaError("`__index' chain too long; possible loop");
  }

  /** 原始 / 元方法感知的表索引写入（`__newindex`）。 */
  setIndex(target: LuaValue, key: LuaValue, value: LuaValue): void {
    let current = target;
    for (let loop = 0; loop < 100; loop += 1) {
      if (current instanceof LuaTable) {
        if (current.rawHas(key)) {
          current.rawSet(key, value);
          return;
        }
        const metamethod = current.metatable?.rawGet("__newindex");
        if (metamethod === undefined) {
          current.rawSet(key, value);
          return;
        }
        if (isLuaFunction(metamethod)) {
          this.call(metamethod, [current, key, value]);
          return;
        }
        current = metamethod;
        continue;
      }
      const metamethod = this.getMetafield(current, "__newindex");
      if (metamethod === undefined) {
        throw new LuaError(
          `attempt to index a ${luaTypeName(current)} value`,
        );
      }
      if (isLuaFunction(metamethod)) {
        this.call(metamethod, [current, key, value]);
        return;
      }
      current = metamethod;
    }
    throw new LuaError("`__newindex' chain too long; possible loop");
  }

  /** 数字 / 可转数字字符串 → 32 位整数；不可转返回 undefined。 */
  toNumber(value: LuaValue): number | undefined {
    if (typeof value === "number") return luaNumber(value);
    if (typeof value !== "string") return undefined;
    const text = value.trim();
    if (text === "") return undefined;
    if (/^[+-]?\d+$/.test(text)) return luaNumber(Number.parseInt(text, 10));
    if (/^[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
      const parsed = Number(text);
      if (Number.isFinite(parsed)) return luaNumber(Math.trunc(parsed));
    }
    return undefined;
  }

  /** 30 位伪随机辅助（不用于安全，仅兼容 `math.random` 的基础实现）。 */
  #randomState = 0x1234_5678;

  nextRandom(): number {
    this.#randomState =
      (Math.imul(this.#randomState, 1103515245) + 12345) & 0x7fff_ffff;
    return this.#randomState;
  }
}

export { LUA50_NUM_OPCODES };
