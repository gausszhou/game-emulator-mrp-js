/**
 * MRP 模拟器 —— Web 宿主端到端套件：功能机 OS、设置、导入与运行。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { join } from "node:path";
import { ROOT, delay } from "../lib/util.mjs";

const SAMPLE_PATH = join(ROOT, "apps", "web", "public", "samples", "hello.mrp");
const STORE_NAMES = ["反恐特警2", "植物大战僵尸", "幻想三国", "生化之战", "超级魂斗罗"];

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

/** 隐藏区视图镜像表达式（ADR-0024）：e2e 不再依赖已删除的 DOM 壳选择器。 */
function OS_VIEW(view) {
  return `document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "${view}"`;
}

const CANVAS_HAS_CONTENT = `(() => {
  const canvas = document.querySelector('[data-testid="screen"]');
  if (canvas === null) return false;
  const context = canvas.getContext("2d");
  if (context === null) return false;
  const image = context.getImageData(0, 0, canvas.width, canvas.height).data;
  const stepX = Math.max(1, Math.floor(canvas.width / 24));
  const stepY = Math.max(1, Math.floor(canvas.height / 24));
  let nonBlack = 0;
  for (let y = 0; y < canvas.height; y += stepY) {
    for (let x = 0; x < canvas.width; x += stepX) {
      const offset = (y * canvas.width + x) * 4;
      if (image[offset] + image[offset + 1] + image[offset + 2] > 30) nonBlack += 1;
    }
  }
  return nonBlack > 0;
})()`;

export default {
  id: "web-shell",
  group: "web",
  title: "Web 宿主：功能机 OS / 设置 / 导入与运行",
  requires: { build: true, web: true, chrome: true },
  timeoutMs: 180_000,
  async run(ctx) {
    const web = await ctx.ensureWeb();
    const { client } = await ctx.openBrowser({ windowSize: "1280,1000" });
    await client.send("Runtime.enable");
    await client.send("Page.enable");
    await client.navigate(web.url);

    await client.waitFor(
      `document.readyState === "complete" && ${OS_VIEW("home")}`,
      "默认进入功能机主页",
    );
    await client.waitFor(CANVAS_HAS_CONTENT, "主页经 Canvas 呈现后有非黑像素");
    await client.waitFor(
      `document.querySelector('[data-testid="ui-mode"]')?.textContent?.trim() === "功能机系统模式"`,
      "默认模式为功能机系统模式",
    );
    ctx.check("默认进入功能机主页并处于功能机系统模式", true);
    ctx.check("初始状态为未加载", (await textOf(client, '[data-testid="state"]')) === "未加载");
    ctx.check(
      "工具栏与实体按键面板存在",
      await client.evaluate(`(() => {
        const required = [
          "choose-file", "toggle-settings", "toggle-os-mode", "screenshot",
          "toggle-screen", "screen", "key-soft-left", "key-soft-right", "key-enter"
        ];
        return required.every((id) => document.querySelector('[data-testid="' + id + '"]') !== null);
      })()`),
    );
    await client.captureScreenshot(join(ctx.outDir, "01-home.png"));

    // 左软键进入应用列表
    await pressKey(client, "F1");
    await client.waitFor(
      `document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "apps"`,
      "进入应用列表",
    );
    let apps = await client.evaluate(
      `(() => {
        const text = document.querySelector('[data-testid="os-state"]')?.textContent ?? "";
        const match = text.match(/apps=([^ ]*)/);
        return match === null || match[1] === "" ? [] : match[1].split(",");
      })()`,
    );
    ctx.check(
      "应用列表默认只包含应用商店",
      apps.length === 1 && apps[0] === "应用商店",
      apps,
    );

    // 商店入口与预置目录：方向键已停在首项（应用商店），Enter 确认进入商店
    await pressKey(client, "Enter");
    await client.waitFor(`document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "store"`, "进入应用商店");
    await client.waitFor(CANVAS_HAS_CONTENT, "商店经 Canvas 呈现后有非黑像素");
    const store = await client.evaluate(`(() => {
      const text = document.querySelector('[data-testid="os-state"]')?.textContent ?? "";
      const match = text.match(/store=([^ ]*)/);
      if (match === null || match[1] === "") return [];
      return match[1].split(",").map((item) => {
        const parts = item.split(":");
        return { name: parts[0], status: parts[1], action: parts[2] };
      });
    })()`);
    ctx.check(
      "应用商店预置目录顺序与条目正确",
      JSON.stringify(store.map((item) => item.name)) === JSON.stringify(STORE_NAMES),
      store.map((item) => item.name),
    );
    ctx.check(
      "未安装条目显示在线安装状态",
      store.every((item) => item.status === "在线安装" && item.action === "安装"),
      store,
    );
    ctx.check(
      "商店镜像包含默认选中首项",
      (await textOf(client, '[data-testid="os-state"]')).includes("selectedStore=0"),
    );
    await client.captureScreenshot(join(ctx.outDir, "02-store.png"));

    // 右软键返回应用列表，返回键再回到主页
    await pressKey(client, "F2");
    await client.waitFor(`document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "apps"`, "从商店返回应用列表");
    await pressKey(client, "Escape");
    await client.waitFor(
      `document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "home"`,
      "从应用列表返回主页",
    );

    // 导入仓库自带的公开合成样本
    await client.setFileInputFiles('input[type="file"]', [SAMPLE_PATH]);
    await client.waitFor(
      `document.querySelector('[data-testid="notice"]')?.textContent?.includes("已导入 1 个应用") === true`,
      "导入 hello.mrp 成功",
    );
    await pressKey(client, "F1");
    await client.waitFor(`document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "apps"`, "导入后进入应用列表");
    apps = await client.evaluate(
      `(() => {
        const text = document.querySelector('[data-testid="os-state"]')?.textContent ?? "";
        const match = text.match(/apps=([^ ]*)/);
        return match === null || match[1] === "" ? [] : match[1].split(",");
      })()`,
    );
    ctx.check(
      "导入的 hello 应用出现在桌面列表",
      apps.length === 2 && apps.includes("hello"),
      apps,
    );

    // 从桌面启动 hello，验证 Worker 会话、帧循环与 Canvas 输出：
    // 当前停在首项（应用商店），右移一格到 hello 后 Enter 确认启动。
    await pressKey(client, "ArrowRight");
    await client.waitFor(
      `document.querySelector('[data-testid="os-state"]')?.textContent?.includes("selectedApp=1") === true`,
      "已选中 hello 应用",
    );
    await pressKey(client, "Enter");
    ctx.check("确认启动 hello 应用", true);
    await client.waitFor(
      `document.querySelector('[data-testid="state"]')?.textContent?.trim() === "运行中"`,
      "hello 应用进入运行态",
    );
    await client.waitFor(
      `document.querySelector('[data-testid="loaded-name"]')?.textContent?.trim() === "hello.mrp"`,
      "已加载 hello.mrp",
    );
    await client.waitFor(
      `(() => {
        const text = document.querySelector('[data-testid="frame-count"]')?.textContent ?? "";
        return Number(text.replace(/\\D/g, "")) > 0;
      })()`,
      "帧计数增长",
    );
    await client.waitFor(CANVAS_HAS_CONTENT, "Canvas 出现非黑像素");
    ctx.check("hello 运行后无故障", (await textOf(client, '[data-testid="fault"]')) === "");
    await client.captureScreenshot(join(ctx.outDir, "03-running.png"));

    // 键盘输入进入 Guest：Enter 对应 hello 的黄色高亮块
    await pressKey(client, "Enter");
    await client.waitFor(
      `(() => {
        const canvas = document.querySelector('[data-testid="screen"]');
        const context = canvas?.getContext("2d");
        if (context === null || context === undefined) return false;
        const pixel = context.getImageData(50, 150, 1, 1).data;
        return pixel[0] > 200 && pixel[1] > 200 && pixel[2] < 50;
      })()`,
      "Enter 触发 Guest 绘制黄色高亮块",
    );
    ctx.check("键盘 Enter 事件送达 Guest 并改变画面", true);

    // 返回主页停止应用
    await click(client, '[data-testid="os-home"]');
    await client.waitFor(
      `document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "home"`,
      "返回功能机主页",
    );

    // 设置面板
    await click(client, '[data-testid="toggle-settings"]');
    await client.waitFor(`!!document.querySelector('[data-testid="settings"]')`, "打开设置");
    const sections = await client.evaluate(
      `[...document.querySelectorAll(".settings-section > h3")].map((el) => el.textContent?.trim())`,
    );
    ctx.check(
      "设置分组完整且不再包含旧“音频与提示”模块",
      JSON.stringify(sections) ===
        JSON.stringify(["运行模式", "游戏设置", "音效设置", "画面设置", "按键设置", "调试设置"]),
      sections,
    );
    const settingsText = await textOf(client, '[data-testid="settings"]');
    ctx.check("设置面板没有“音频与提示”文案", !settingsText.includes("音频与提示"));
    ctx.check(
      "设置控件齐全",
      await client.evaluate(`(() => {
        const ids = [
          "mode-os", "mode-direct", "frame-cap-15", "frame-cap-30", "frame-cap-60", "frame-cap-0",
          "audio-enabled", "zoom-1", "smoothing-off", "smoothing-on", "device-position-top",
          "keymap-default", "keymap-wasd", "show-keypad", "show-hits", "show-fps", "vconsole"
        ];
        return ids.every((id) => document.querySelector('[data-testid="' + id + '"]') !== null);
      })()`),
    );
    ctx.check(
      "默认未显示 FPS 浮层",
      !(await client.evaluate(`!!document.querySelector('[data-testid="fps-overlay"]')`)),
    );
    await click(client, '[data-testid="show-fps"]');
    await client.waitFor(
      `!!document.querySelector('[data-testid="fps-overlay"]')`,
      "开启 FPS 浮层",
    );
    await click(client, '[data-testid="show-hits"]');
    await client.waitFor(
      `document.querySelector('.app')?.classList.contains("show-hits") === true`,
      "显示按键响应区域",
    );
    await click(client, '[data-testid="device-position-center"]');
    await client.waitFor(
      `document.querySelector('.app')?.classList.contains("app--device-center") === true`,
      "机身居中",
    );
    await click(client, '[data-testid="smoothing-on"]');
    ctx.check(
      "画面平滑开关生效",
      (await client.evaluate(
        `document.querySelector('[data-testid="smoothing-on"]')?.getAttribute("aria-pressed")`,
      )) === "true",
    );
    await click(client, '[data-testid="frame-cap-30"]');
    ctx.check(
      "帧率上限切换生效",
      (await client.evaluate(
        `document.querySelector('[data-testid="frame-cap-30"]')?.getAttribute("aria-pressed")`,
      )) === "true",
    );
    await client.captureScreenshot(join(ctx.outDir, "04-settings.png"));

    // 运行模式切换：直接模式隐藏 OS，切回后恢复桌面
    await click(client, '[data-testid="mode-direct"]');
    await client.waitFor(
      `document.querySelector('[data-testid="ui-mode"]')?.textContent?.trim() === "直接模式"`,
      "切换到直接模式",
    );
    ctx.check(
      "直接模式下视图镜像为 direct",
      (await client.evaluate(`document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "direct"`)) &&
        (await textOf(client, '[data-testid="os-state"]')) === "view=direct",
    );
    await click(client, '[data-testid="mode-os"]');
    await client.waitFor(
      `document.querySelector('[data-testid="ui-mode"]')?.textContent?.trim() === "功能机系统模式"`,
      "切回功能机系统模式",
    );
    await client.waitFor(
      `document.querySelector('[data-testid="os-view"]')?.textContent?.trim() === "home"`,
      "切回后显示功能机主页",
    );
    await click(client, '[data-testid="close-settings"]');
    await client.waitFor(
      `!document.querySelector('[data-testid="settings"]')`,
      "关闭设置面板",
    );

    ctx.check(
      "Web 控制台没有未捕获异常或 console.error",
      client.runtimeErrors.length === 0,
      client.runtimeErrors,
    );
  },
};
