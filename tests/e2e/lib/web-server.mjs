/**
 * MRP 模拟器 —— 端到端测试用的最小静态 Web 服务器。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
};

/** 在 root 目录上启动本地静态服务器；找不到的无扩展名路径回退到 index.html。 */
export function startWebServer({ root, host = "127.0.0.1", port = 0 }) {
  const rootDir = resolve(root);
  return new Promise((resolveServer, reject) => {
    const server = createServer((request, response) => {
      try {
        const pathname = decodeURIComponent(
          new URL(request.url ?? "/", "http://localhost").pathname,
        );
        const relativePath = normalize(pathname).replace(/^([/\\])+/, "");
        let filePath = resolve(rootDir, relativePath);
        if (filePath !== rootDir && !filePath.startsWith(rootDir + sep)) {
          response.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
          response.end("Forbidden");
          return;
        }
        if (existsSync(filePath) && statSync(filePath).isDirectory()) {
          filePath = join(filePath, "index.html");
        }
        if (!existsSync(filePath)) {
          if (extname(relativePath) === "") {
            filePath = join(rootDir, "index.html");
          } else {
            response.writeHead(404, {
              "content-type": "text/plain; charset=utf-8",
            });
            response.end("Not Found");
            return;
          }
        }
        response.writeHead(200, {
          "content-type":
            MIME_TYPES[extname(filePath).toLowerCase()] ??
            "application/octet-stream",
          "cache-control": "no-store",
        });
        createReadStream(filePath).pipe(response);
      } catch (error) {
        response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        response.end(error instanceof Error ? error.message : String(error));
      }
    });
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort =
        typeof address === "object" && address !== null ? address.port : port;
      resolveServer({
        url: `http://${host}:${actualPort}/`,
        port: actualPort,
        close: () =>
          new Promise((resolveClose) => {
            server.closeAllConnections?.();
            server.close(() => resolveClose());
          }),
      });
    });
  });
}
