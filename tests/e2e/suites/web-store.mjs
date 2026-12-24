/**
 * MRP 模拟器 —— Web 宿主端到端套件：应用商店在线安装与启动。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 为了不依赖外网，套件用 CDP Fetch 拦截商店固定域名
 * `www.gausszhou.top` 的 `.mrp` 下载并返回仓库内的 `hello.mrp`，
 * 其余 UI、样本库保存、安装状态与启动流程都走真实浏览器代码路径。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, delay } from "../lib/util.mjs";

const SAMPLE_PATH = join(ROOT, "apps", "web", "public", "samples", "hello.mrp");
const STORE_URL_PATTERN = "https://www.gausszhou.top/static/data/roms/mrp/*";

async function click(client, selector) {
  const clicked = await client.evaluate(
    `(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (element === null) return false;
      element.click();
      return true;
    })()`,
  );
  if (!clicked) throw new Error(`找不到可点击元素：${selector}`);
}

async function pressKey(client, code) {
  await client.evaluate(
    `(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: ${JSON.stringify(code)}, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { code: ${JSON.stringify(code)}, bubbles: true }));
    })()`,
  );
  await delay(120);
}

async function textOf(client, selector) {
  return client.evaluate(
    `document.querySelector(${JSON.stringify(selector)})?.textContent?.trim() ?? ""`,
  );
}

export default {
  id: "web-store",
  group: "web",
  title: "Web 宿主：应用商店在线安装与启动（本地拦截下载）",
  requires: { build: true, web: true, chrome: true },
  timeoutMs: 180_000,
  async run(ctx) {
    const web = await ctx.ensureWeb();
    const { client } = await ctx.openBrowser({ windowSize: "1280,1000" });
    const sampleBase64 = readFileSync(SAMPLE_PATH).toString("base64");
    let fulfilled = 0;
    const interceptErrors = [];

    const stopIntercept = client.on("Fetch.requestPaused", ({ requestId, request }) => {
      const respond = async () => {
        try {
          if (request.method === "OPTIONS") {
            await client.send("Fetch.fulfillRequest", {
              requestId,
              responseCode: 204,
              responseHeaders: [
                { name: "access-control-allow-origin", value: "*" },
                { name: "access-control-allow-methods", value: "GET, OPTIONS" },
                { name: "access-control-allow-headers", value: "*" },
              ],
            });
            return;
          }
          fulfilled += 1;
          await client.send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 200,
            responsePhrase: "OK",
            responseHeaders: [
              { name: "content-type", value: "application/octet-stream" },
              { name: "access-control-allow-origin", value: "*" },
            ],
            body: sampleBase64,
          });
        } catch (error) {
          interceptErrors.push(
            error instanceof Error ? error.message : String(error),
          );
        }
      };
      void respond();
    });
    ctx.onCleanup(stopIntercept);

    await client.send("Runtime.enable");
    await client.send("Page.enable");
    await client.send("Fetch.enable", {
      patterns: [{ urlPattern: STORE_URL_PATTERN, requestStage: "Request" }],
    });
    await client.navigate(web.url);
    await client.waitFor(
      `document.readyState === "complete" && document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "home"`,
      "默认进入功能机主页",
    );

    await pressKey(client, "F1");
    await client.waitFor(`document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "apps"`, "进入应用列表");
    // 默认选中首项（应用商店），Enter 确认进入商店
    await pressKey(client, "Enter");
    await client.waitFor(`document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "store"`, "进入应用商店");
    ctx.check(
      "商店初始目录包含 5 个待安装应用",
      (await client.evaluate(`(() => {
        const text = document.querySelector('[data-testid="os-state"]')?.textContent ?? "";
        const match = text.match(/store=([^ ]*)/);
        return match === null || match[1] === "" ? 0 : match[1].split(",").length;
      })()`)) === 5,
    );

    // 第一项“反恐特警2”触发在线下载：默认停在首项，Enter 确认安装
    await pressKey(client, "Enter");
    await client.waitFor(
      `document.querySelector('[data-testid="os-state"]')?.textContent?.includes("反恐特警2:已安装:打开") === true`,
      "商店条目安装完成",
      30000,
    );
    ctx.check("下载请求被本地拦截并完成", fulfilled > 0, { fulfilled });
    ctx.check("拦截过程没有错误", interceptErrors.length === 0, interceptErrors);
    ctx.check(
      "已安装条目显示“已安装 / 打开”",
      (await textOf(
        client,
        '[data-testid="os-state"]',
      )).includes("反恐特警2:已安装:打开"),
    );
    await client.captureScreenshot(join(ctx.outDir, "01-installed.png"));

    // 再确认一次“打开”启动刚安装的样本
    await pressKey(client, "Enter");
    await client.waitFor(
      `document.querySelector('[data-testid="state"]')?.textContent?.trim() === "运行中"`,
      "商店应用进入运行态",
    );
    await client.waitFor(
      `document.querySelector('[data-testid="loaded-name"]')?.textContent?.trim() === "反恐特警2.mrp"`,
      "加载已安装的反恐特警2.mrp",
    );
    await client.waitFor(
      `(() => {
        const text = document.querySelector('[data-testid="frame-count"]')?.textContent ?? "";
        return Number(text.replace(/\\D/g, "")) > 0;
      })()`,
      "商店应用帧计数增长",
    );
    await client.waitFor(
      `(() => {
        const canvas = document.querySelector('[data-testid="screen"]');
        const context = canvas?.getContext("2d");
        if (context === null || context === undefined) return false;
        const image = context.getImageData(0, 0, canvas.width, canvas.height).data;
        for (let index = 0; index < image.length; index += 400) {
          if (image[index] + image[index + 1] + image[index + 2] > 30) return true;
        }
        return false;
      })()`,
      "商店应用 Canvas 出现非黑像素",
    );
    ctx.check("已安装应用可以启动并输出画面", true);
    await client.captureScreenshot(join(ctx.outDir, "02-running.png"));

    // 返回主页后，样本库中保留该应用
    await click(client, '[data-testid="os-home"]');
    await client.waitFor(
      `document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "home"`,
      "返回功能机主页",
    );
    await pressKey(client, "F1");
    await client.waitFor(`document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "apps"`, "再次进入应用列表");
    const apps = await client.evaluate(`(() => {
      const text = document.querySelector('[data-testid="os-state"]')?.textContent ?? "";
      const match = text.match(/apps=([^ ]*)/);
      return match === null || match[1] === "" ? [] : match[1].split(",");
    })()`);
    ctx.check("安装的应用保留在桌面列表", apps.includes("反恐特警2"), apps);

    ctx.check(
      "Web 控制台没有未捕获异常或 console.error",
      client.runtimeErrors.length === 0,
      client.runtimeErrors,
    );
  },
};
