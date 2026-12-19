/**
 * MRP 模拟器 —— Web 宿主 Vite 配置。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { DEV_PORT, PAGES_BASE } from "./src/config.ts";

export default defineConfig(({ mode }) => ({
  // GitHub Pages 的站点地址是 https://<user>.github.io/game-emulator-mrp-js/，
  // 用 `vite build --mode pages` 触发仓库前缀；本地开发仍走根路径。
  base: mode === "pages" ? PAGES_BASE : "/",
  plugins: [vue()],
  server: {
    port: DEV_PORT,
  },
  preview: {
    port: DEV_PORT,
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
}));
