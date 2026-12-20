/**
 * MRP 模拟器 —— Web 宿主 Vite 配置。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { defineConfig, transformWithEsbuild, type Plugin } from "vite";
import vue from "@vitejs/plugin-vue";
import { DEV_PORT, PAGES_BASE } from "./src/config.ts";

/**
 * 开发服务器把 Unicorn 的 vendored `.cjs` 工厂函数转换为 ESM。
 *
 * 生产构建由 Vite / Rollup 的 CommonJS 插件处理；开发服务器不会预构建
 * workspace 链接包里的 `vendor/unicorn_arm.cjs`，浏览器会因缺少 default 导出
 * 而白屏。这里在 serve 模式先用 esbuild 做一次 CJS → ESM 转换，保持 Node 与
 * 浏览器共用同一份 vendor 产物。
 */
function unicornCommonJs(): Plugin {
  return {
    name: "mrp-unicorn-commonjs",
    apply: "serve",
    enforce: "pre",
    async transform(code, id) {
      const file = id.split("?")[0]!.replaceAll("\\", "/");
      if (!file.endsWith("/packages/unicorn/vendor/unicorn_arm.cjs")) return null;
      return transformWithEsbuild(code, file, {
        loader: "js",
        format: "esm",
        target: "esnext",
        sourcemap: true,
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  // GitHub Pages 的站点地址是 https://<user>.github.io/game-emulator-mrp-js/，
  // 用 `vite build --mode pages` 触发仓库前缀；本地开发仍走根路径。
  base: mode === "pages" ? PAGES_BASE : "/",
  plugins: [vue(), unicornCommonJs()],
  server: {
    port: DEV_PORT,
  },
  preview: {
    port: DEV_PORT,
  },
  build: {
    outDir: "dist",
    sourcemap: true,
    // Worker（真实模拟器）与无 Worker 时的本地回退各自都是独立 chunk，
    // 内含 vendored Unicorn Wasm（约 0.8 MB 源码/内嵌二进制），单块体积本就
    // 超过默认 500 kB 阈值；它们都不在主线程首屏链路上，放宽阈值避免噪声告警。
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        // 将 Vue 运行时拆到独立 vendor chunk，应用代码更新时不失效其缓存。
        manualChunks(id) {
          if (
            id.includes("/node_modules/vue/") ||
            id.includes("/node_modules/@vue/") ||
            id.includes("/node_modules/.pnpm/vue@")
          ) {
            return "vendor-vue";
          }
          return undefined;
        },
      },
    },
  },
}));
