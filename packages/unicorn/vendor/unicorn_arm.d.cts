/**
 * Unicorn.js ARM 单一架构 Emscripten 产物的最小类型声明。
 *
 * 该文件由 `vendor/unicorn_arm.cjs` 的 CommonJS 导出形态提供；
 * 产物自带类型不在上游包中，故在 vendored 目录内补充。
 */

declare function MUnicorn(
  moduleArg?: Record<string, unknown>,
): Promise<unknown>;

export = MUnicorn;
