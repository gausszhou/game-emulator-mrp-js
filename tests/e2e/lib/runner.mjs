/**
 * MRP 模拟器 —— 端到端测试运行器。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBrowserPage, resolveChrome } from "./chrome.mjs";
import { ROOT, runCommand } from "./util.mjs";
import { startWebServer } from "./web-server.mjs";

const DEFAULT_TIMEOUT_MS = 180_000;

class SkipSuiteError extends Error {}

function formatDetail(detail) {
  if (detail === undefined) return "";
  if (typeof detail === "string") return detail;
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}

function prepareOutDir(outDir) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
}

async function runCleanups(cleanups) {
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch {
      /* 清理失败不覆盖主失败 */
    }
  }
}

function renderReport(results, durationMs) {
  const lines = [
    "# MRP E2E 报告",
    "",
    `- 时间：${new Date().toISOString()}`,
    `- 总耗时：${(durationMs / 1000).toFixed(2)}s`,
    "",
    "| 套件 | 结果 | 耗时 | 说明 |",
    "| --- | --- | --- | --- |",
  ];
  for (const result of results) {
    const detail =
      result.status === "passed"
        ? `${result.checks.length} 项检查通过`
        : result.status === "skipped"
          ? `跳过：${result.skipReason ?? ""}`
          : `失败：${result.error ?? "检查未通过"}`;
    lines.push(
      `| \`${result.id}\` | ${result.status} | ${(result.durationMs / 1000).toFixed(2)}s | ${detail.replaceAll("|", "\\|")} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export async function runSuites(suites, options) {
  const outRoot = join(ROOT, ".tmp", "e2e");
  mkdirSync(outRoot, { recursive: true });

  if (!options.skipBuild) {
    console.log("构建 workspace（pnpm build）…");
    await runCommand("pnpm", ["build"], { cwd: ROOT });
  }

  let chromePath;
  let chromeError;
  if (suites.some((suite) => suite.requires?.chrome)) {
    try {
      chromePath = resolveChrome(options.chrome);
    } catch (error) {
      chromeError = error instanceof Error ? error.message : String(error);
    }
  }

  let sharedWebServer = null;
  const results = [];
  const startedAll = Date.now();

  try {
    for (const suite of suites) {
      const outDir = join(outRoot, suite.id);
      prepareOutDir(outDir);
      const started = Date.now();
      console.log(`▶️  ${suite.id}（${suite.title}）`);

      if (suite.requires?.chrome && chromePath === undefined) {
        const reason = chromeError ?? "缺少 Chrome/Chromium";
        if (!options.strict) {
          console.log(`⏭️  ${suite.id}：${reason}`);
          results.push({
            id: suite.id,
            group: suite.group,
            title: suite.title,
            status: "skipped",
            durationMs: 0,
            skipReason: reason,
            checks: [],
          });
          continue;
        }
        const message = `需要 Chrome：${reason}`;
        results.push({
          id: suite.id,
          group: suite.group,
          title: suite.title,
          status: "failed",
          durationMs: 0,
          error: message,
          checks: [],
        });
        console.error(`❌ ${suite.id}：${message}`);
        continue;
      }

      const cleanups = [];
      const checks = [];
      const ctx = {
        root: ROOT,
        outDir,
        strict: options.strict,
        chromePath,
        log: (...args) => console.log(...args),
        verbose: (...args) => {
          if (options.verbose) console.log(...args);
        },
        check(name, ok, detail) {
          const item = {
            name,
            ok: Boolean(ok),
            detail: detail === undefined ? undefined : formatDetail(detail),
          };
          checks.push(item);
          if (!item.ok || options.verbose) {
            console.log(`   ${item.ok ? "✅" : "❌"} ${name}${item.detail ? `：${item.detail}` : ""}`);
          }
          if (!item.ok) throw new Error(`检查失败：${name}${item.detail ? `：${item.detail}` : ""}`);
        },
        skip(reason) {
          throw new SkipSuiteError(reason);
        },
        onCleanup(cleanup) {
          cleanups.push(cleanup);
        },
        async ensureWeb() {
          if (sharedWebServer !== null) return sharedWebServer;
          const dist = join(ROOT, "apps", "web", "dist");
          const indexFile = join(dist, "index.html");
          if (!existsSync(indexFile)) {
            throw new Error("缺少 apps/web/dist：请先执行 `pnpm build`");
          }
          if (readFileSync(indexFile, "utf8").includes("/game-emulator-mrp-js/")) {
            throw new Error(
              "apps/web/dist 是 GitHub Pages 构建（base=/game-emulator-mrp-js/），请先执行 `pnpm build` 生成根路径构建",
            );
          }
          sharedWebServer = await startWebServer({ root: dist });
          return sharedWebServer;
        },
        async openBrowser(browserOptions = {}) {
          if (chromePath === undefined) throw new Error("缺少 Chrome 可执行文件");
          const opened = await openBrowserPage({
            executable: chromePath,
            ...browserOptions,
          });
          ctx.onCleanup(() => opened.close());
          return opened;
        },
      };

      let error;
      let skipReason;
      let timeoutHandle;
      try {
        await Promise.race([
          Promise.resolve().then(() => suite.run(ctx)),
          new Promise((_, reject) => {
            timeoutHandle = setTimeout(
              () =>
                reject(
                  new Error(
                    `套件超时（${((suite.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000).toFixed(0)}s）`,
                  ),
                ),
              suite.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            );
          }),
        ]);
      } catch (caught) {
        if (caught instanceof SkipSuiteError) skipReason = caught.message;
        else error = caught instanceof Error ? caught.message : String(caught);
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        await runCleanups(cleanups);
      }

      const result = {
        id: suite.id,
        group: suite.group,
        title: suite.title,
        status: skipReason !== undefined ? "skipped" : error !== undefined ? "failed" : "passed",
        durationMs: Date.now() - started,
        error,
        skipReason,
        checks,
      };
      writeFileSync(
        join(outDir, "result.json"),
        `${JSON.stringify(result, null, 2)}\n`,
      );
      results.push(result);
      if (result.status === "passed") {
        console.log(`✅ ${suite.id}：${(result.durationMs / 1000).toFixed(2)}s`);
      } else if (result.status === "skipped") {
        console.log(`⏭️  ${suite.id}：${result.skipReason}`);
      } else {
        console.error(`❌ ${suite.id}：${result.error}`);
      }
    }
  } finally {
    if (sharedWebServer !== null) await sharedWebServer.close();
  }

  const summary = {
    passed: results.filter((item) => item.status === "passed").length,
    failed: results.filter((item) => item.status === "failed").length,
    skipped: results.filter((item) => item.status === "skipped").length,
    total: results.length,
  };
  const durationMs = Date.now() - startedAll;
  writeFileSync(join(outRoot, "REPORT.md"), renderReport(results, durationMs));
  writeFileSync(
    join(outRoot, "results.json"),
    `${JSON.stringify({ summary, durationMs, results }, null, 2)}\n`,
  );
  console.log(
    `\nE2E 汇总：通过 ${summary.passed} · 失败 ${summary.failed} · 跳过 ${summary.skipped}（${(durationMs / 1000).toFixed(2)}s）`,
  );
  console.log(`产物：${join(".tmp", "e2e", "REPORT.md")}`);
  return { summary, results };
}
