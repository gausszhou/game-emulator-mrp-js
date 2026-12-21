/**
 * MRP 模拟器 —— 轻量 Chrome DevTools Protocol 客户端。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 只依赖 Node 内置的 fetch / WebSocket，不引入 Playwright 等额外依赖。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** 连接远程调试端口上的第一个页面目标，返回统一的 CDP 客户端。 */
export async function connectCdp(port, { urlIncludes } = {}) {
  if (typeof WebSocket !== "function") {
    throw new Error(
      "当前 Node 没有全局 WebSocket；Web 套件需要 Node 22+（或启用 WebSocket 的构建）",
    );
  }
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page =
    targets.find(
      (target) =>
        target.type === "page" &&
        (!urlIncludes || String(target.url ?? "").includes(urlIncludes)),
    ) ?? targets.find((target) => target.type === "page");
  if (!page) throw new Error(`端口 ${port} 上没有可用的页面目标`);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP WebSocket 连接失败")), {
      once: true,
    });
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  const runtimeErrors = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined) {
      const handler = pending.get(message.id);
      if (handler === undefined) return;
      pending.delete(message.id);
      handler(message);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") {
      const details = message.params.exceptionDetails;
      runtimeErrors.push(details.exception?.description ?? details.text ?? "未知异常");
    } else if (
      message.method === "Runtime.consoleAPICalled" &&
      message.params.type === "error"
    ) {
      runtimeErrors.push(
        message.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" "),
      );
    }
    for (const handler of listeners.get(message.method) ?? []) {
      try {
        handler(message.params);
      } catch (error) {
        runtimeErrors.push(
          `CDP 事件处理失败（${message.method}）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, (message) => {
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const on = (method, handler) => {
    const handlers = listeners.get(method) ?? [];
    handlers.push(handler);
    listeners.set(method, handlers);
    return () => {
      const next = (listeners.get(method) ?? []).filter((item) => item !== handler);
      listeners.set(method, next);
    };
  };

  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          "求值失败",
      );
    }
    return result.result?.value;
  };

  const waitFor = async (
    expression,
    description,
    timeoutMs = 60000,
    intervalMs = 100,
  ) => {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await evaluate(expression);
        if (last) return last;
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
      }
      await delay(intervalMs);
    }
    throw new Error(`等待超时：${description}（最后结果：${JSON.stringify(last)}）`);
  };

  const navigate = async (url) => {
    await send("Page.navigate", { url });
  };

  const setFileInputFiles = async (selector, files) => {
    await send("DOM.enable");
    const document = await send("DOM.getDocument", { depth: -1, pierce: true });
    const { nodeId } = await send("DOM.querySelector", {
      nodeId: document.root.nodeId,
      selector,
    });
    if (nodeId === 0) throw new Error(`找不到文件输入框：${selector}`);
    await send("DOM.setFileInputFiles", { files, nodeId });
  };

  const captureScreenshot = async (filePath) => {
    const shot = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    });
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, Buffer.from(shot.data, "base64"));
    return filePath;
  };

  const close = () => {
    try {
      ws.close();
    } catch {
      /* 已关闭 */
    }
  };

  return {
    ws,
    send,
    on,
    evaluate,
    waitFor,
    navigate,
    setFileInputFiles,
    captureScreenshot,
    runtimeErrors,
    close,
  };
}
