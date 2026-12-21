/**
 * MRP 模拟器 —— 端到端测试公共工具（路径、端口、子进程与延时）。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

/** 仓库根目录（本文件位于 tests/e2e/lib/）。 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export { delay };

/** 让系统分配一个本地空闲端口。 */
export function freePort(host = "127.0.0.1") {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function commandName(command) {
  if (process.platform === "win32" && command === "pnpm") return "pnpm.cmd";
  return command;
}

/** 运行子进程并透传输出；非零退出码时抛出错误。 */
export function runCommand(command, args, { cwd = ROOT, env = process.env } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(commandName(command), args, {
      cwd,
      env,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else {
        reject(
          new Error(
            `${command} ${args.join(" ")} 失败（${signal ? `signal=${signal}` : `code=${code}`}）`,
          ),
        );
      }
    });
  });
}

/** 运行子进程并收集输出，返回退出码与标准输出 / 错误。 */
export function runCommandCapture(
  command,
  args,
  { cwd = ROOT, env = process.env } = {},
) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(commandName(command), args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      resolveRun({ code: code ?? 1, signal, stdout, stderr });
    });
  });
}
