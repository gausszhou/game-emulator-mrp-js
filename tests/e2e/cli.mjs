#!/usr/bin/env node
/**
 * MRP 模拟器 —— 端到端测试入口。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 用法：
 *   pnpm e2e [--group node|web|real|all] [--suite id[,id...]] [--only 关键字]
 *            [--skip-build] [--strict] [--chrome <路径>] [--verbose] [--list]
 */

import { runSuites } from "./lib/runner.mjs";
import { suites } from "./registry.mjs";

function parseArgs(argv) {
  const options = {
    group: "all",
    suiteFilters: [],
    only: undefined,
    strict: false,
    skipBuild: false,
    verbose: false,
    list: false,
    chrome: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (arg === "--group" || arg === "-g") options.group = argv[++index];
    else if (arg === "--suite") {
      options.suiteFilters.push(...String(argv[++index]).split(",").filter(Boolean));
    } else if (arg === "--only") options.only = argv[++index];
    else if (arg === "--chrome") options.chrome = argv[++index];
    else if (arg === "--strict") options.strict = true;
    else if (arg === "--skip-build") options.skipBuild = true;
    else if (arg === "--verbose" || arg === "-v") options.verbose = true;
    else if (arg === "--list") options.list = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(`用法：node tests/e2e/cli.mjs [选项]

选项：
  --group, -g <all|node|web|real>  选择套件分组（默认 all）
  --suite <id[,id...]>             只运行指定套件（可重复）
  --only <关键字>                   按套件 id/title 过滤
  --skip-build                     跳过 pnpm build，复用已有产物
  --strict                         缺少 Chrome / 本地真实样本时视为失败
  --chrome <路径>                  显式指定 Chrome/Chromium 可执行文件
  --verbose, -v                    输出全部通过的检查项
  --list                           列出套件

分组：
  node  Node 会话级端到端检查（无需浏览器）
  web   浏览器 Web 宿主检查（需要 Chrome/Chromium）
  real  本地真实 MRP 样本检查（需要 .tmp/roms/，不提交）
`);
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

const selected = suites.filter((suite) => {
  if (options.group !== "all" && suite.group !== options.group) return false;
  if (
    options.suiteFilters.length > 0 &&
    !options.suiteFilters.includes(suite.id)
  ) {
    return false;
  }
  if (
    options.only &&
    !suite.id.includes(options.only) &&
    !suite.title.includes(options.only)
  ) {
    return false;
  }
  return true;
});

if (options.list) {
  for (const suite of selected) {
    const requires = [
      suite.requires?.build ? "build" : null,
      suite.requires?.web ? "web" : null,
      suite.requires?.chrome ? "chrome" : null,
    ].filter(Boolean);
    console.log(
      `${suite.group.padEnd(5)} ${suite.id.padEnd(16)} ${suite.title}${
        requires.length > 0 ? ` [${requires.join("; ")}]` : ""
      }`,
    );
  }
  process.exit(0);
}

if (selected.length === 0) {
  console.error("没有匹配的 e2e 套件");
  process.exit(1);
}

const { summary } = await runSuites(selected, options);
process.exitCode = summary.failed > 0 ? 1 : 0;
