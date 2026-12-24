/**
 * MRP 模拟器 —— 依赖方向与工程边界守卫测试。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 对应 ADR-0002：包依赖方向、pal / unicorn 零依赖、核心包 DOM-free、
 * workspace 约定（catalog 版本、exports 指向）。这些规则不靠约定，靠本测试强制。
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = join(import.meta.dirname, "..");

/** 包目录名 → 作用域包名。 */
const SCOPED_NAMES: Record<string, string> = {
  pal: "@gausszhou/mrp-pal",
  unicorn: "@gausszhou/mrp-unicorn",
  core: "@gausszhou/mrp-core",
  runtime: "@gausszhou/mrp-runtime",
  mrp: "@gausszhou/mrp",
  web: "@gausszhou/mrp-web",
};

/** 每层允许依赖的其它 workspace 包（ADR-0002 依赖方向）。 */
const ALLOWED: Record<string, readonly string[]> = {
  pal: [],
  unicorn: [],
  core: ["pal", "unicorn"],
  runtime: ["core", "pal"],
  mrp: ["runtime", "core", "pal"],
  web: ["mrp"],
};

/** 阶段 0 已落地的包；apps/web 在 Web 骨架提交后加入。 */
const LIB_PACKAGES = ["pal", "unicorn", "core", "runtime", "mrp"] as const;

function packageDir(key: string): string {
  return key === "web" ? join(repoRoot, "apps", "web") : join(repoRoot, "packages", key);
}

function readJson<T>(path: string): T {
  // tsconfig 允许注释（JSONC），检查配置时先剥离注释再解析。
  const raw = readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/[^\n]*$/gm, "");
  return JSON.parse(raw) as T;
}

interface PackageManifest {
  name?: string;
  private?: boolean;
  type?: string;
  exports?: Record<string, { types?: string; import?: string }>;
  publishConfig?: { exports?: Record<string, { types?: string; import?: string }> };
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function collectSources(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectSources(full));
    } else if (
      entry.endsWith(".ts") &&
      !entry.endsWith(".d.ts") &&
      !entry.endsWith(".test.ts")
    ) {
      out.push(full);
    }
  }
  return out;
}

/** 抽取 import / export-from / 动态 import 的模块说明符与行号。 */
function importsOf(file: string): Array<{ specifier: string; line: number }> {
  const text = readFileSync(file, "utf8");
  const found: Array<{ specifier: string; line: number }> = [];
  const patterns = [
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^;]*?\bfrom\s+["']([^"']+)["']/g,
    /(?:^|\n)\s*import\s+["']([^"']+)["']/g,
    /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? 0;
      found.push({
        specifier: match[1]!,
        line: text.slice(0, index).split("\n").length,
      });
    }
  }
  return found;
}

function stripCommentsAndStrings(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .replace(/(["'`])(?:\\.|(?!\1)[\s\S])*?\1/g, '""');
}

const BROWSER_GLOBALS = new RegExp(
  "\\b(" +
    [
      "window",
      "document",
      "navigator",
      "localStorage",
      "sessionStorage",
      "indexedDB",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "Worker",
      "WebSocket",
      "XMLHttpRequest",
      "HTMLCanvasElement",
      "OffscreenCanvas",
      "AudioContext",
      "AudioWorkletNode",
      "ImageData",
      "createImageBitmap",
      "fetch",
    ].join("|") +
    ")\\b",
);

/** 裸说明符的包名：`@scope/pkg/sub` 取前两段，其余取首段。 */
function barePackageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") && parts.length > 1
    ? `${parts[0]}/${parts[1]}`
    : parts[0]!;
}

function workspaceTarget(specifier: string): string | undefined {
  return Object.entries(SCOPED_NAMES).find(
    ([, scoped]) => specifier === scoped || specifier.startsWith(`${scoped}/`),
  )?.[0];
}

function sourceViolations(key: string): string[] {
  const violations: string[] = [];
  const allowed = ALLOWED[key]!;
  const myScope = SCOPED_NAMES[key]!;
  const srcDir = join(packageDir(key), "src");
  const manifest = readJson<PackageManifest>(
    join(packageDir(key), "package.json"),
  );
  const declaredDependencies = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ]);

  for (const file of collectSources(srcDir)) {
    const rel = relative(repoRoot, file);
    for (const { specifier, line } of importsOf(file)) {
      // 自身内部导入
      if (specifier.startsWith(myScope)) continue;

      const target = workspaceTarget(specifier);
      if (target !== undefined) {
        if (!allowed.includes(target)) {
          violations.push(
            `${rel}:${line} ${key} 不许依赖 ${target}（"${specifier}"）`,
          );
        }
        continue;
      }

      if (!specifier.startsWith(".")) {
        // 外部依赖只能来自本包 package.json 已声明的依赖
        //（pal / unicorn / core 等核心包没有外部依赖，因此等价于完全禁止）。
        if (!declaredDependencies.has(barePackageName(specifier))) {
          violations.push(
            `${rel}:${line} ${key}/src 使用了未声明依赖 "${specifier}"`,
          );
        }
        continue;
      }

      // 相对导入必须留在本包内、目标存在；内部 TS 导入带 .ts 后缀
      //（web 允许样式/组件等资源，vendor/ 下的第三方构建产物允许 .cjs）。
      // Vite 资源查询（?url / ?raw 等）只影响打包方式，不改变目标文件位置。
      const targetPath = resolve(dirname(file), specifier.split(/[?#]/, 1)[0]!);
      const packageRoot = resolve(packageDir(key));
      if (
        targetPath !== packageRoot &&
        !targetPath.startsWith(packageRoot + sep)
      ) {
        violations.push(`${rel}:${line} 相对导入不得越出本包（"${specifier}"）`);
      } else if (!existsSync(targetPath)) {
        violations.push(`${rel}:${line} 相对导入目标不存在（"${specifier}"）`);
      } else if (
        key !== "web" &&
        !specifier.endsWith(".ts") &&
        !targetPath.startsWith(join(packageRoot, "vendor") + sep)
      ) {
        violations.push(`${rel}:${line} 内部相对导入缺少 .ts 后缀（"${specifier}"）`);
      }
    }

    if (key !== "web") {
      const code = stripCommentsAndStrings(readFileSync(file, "utf8"));
      const match = BROWSER_GLOBALS.exec(code);
      if (match) {
        violations.push(`${rel} 使用了浏览器 API "${match[1]}"，核心包必须 DOM-free`);
      }
    }
  }

  return violations;
}

describe("ADR-0002 workspace 约定", () => {
  it("根 package.json 为 private + ESM，版本集中在 catalog", () => {
    const root = readJson<PackageManifest>(join(repoRoot, "package.json"));
    expect(root.private).toBe(true);
    expect(root.type).toBe("module");
    expect(root.dependencies).toBeUndefined();
    for (const value of Object.values(root.devDependencies ?? {})) {
      expect(value).toBe("catalog:");
    }
    const workspace = readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8");
    expect(workspace).toMatch(/packages:\s*\n\s*- apps\/\*/);
    expect(workspace).toMatch(/- packages\/\*/);
    expect(workspace).toMatch(/catalog:/);
    expect(existsSync(join(repoRoot, "pnpm-lock.yaml"))).toBe(true);
  });

  it("根 tsconfig 开启严格与可擦除语法选项", () => {
    const base = readJson<{ compilerOptions: Record<string, unknown> }>(
      join(repoRoot, "tsconfig.base.json"),
    );
    const options = base.compilerOptions;
    expect(options.strict).toBe(true);
    expect(options.noUnusedLocals).toBe(true);
    expect(options.noUnusedParameters).toBe(true);
    expect(options.verbatimModuleSyntax).toBe(true);
    expect(options.erasableSyntaxOnly).toBe(true);
    expect(options.moduleResolution).toBe("bundler");
  });
});

describe("库包骨架", () => {
  for (const key of LIB_PACKAGES) {
    it(`${SCOPED_NAMES[key]} 具备 package.json、双 tsconfig 与 src/index.ts`, () => {
      const dir = packageDir(key);
      for (const file of [
        "package.json",
        "tsconfig.json",
        "tsconfig.build.json",
        "src/index.ts",
      ]) {
        expect(existsSync(join(dir, file)), `${key}/${file}`).toBe(true);
      }
      const manifest = readJson<PackageManifest>(join(dir, "package.json"));
      expect(manifest.name).toBe(SCOPED_NAMES[key]);
      expect(manifest.private).toBe(true);
      expect(manifest.type).toBe("module");
      expect(manifest.exports?.["."]?.import).toBe("./src/index.ts");
      expect(manifest.publishConfig?.exports?.["."]?.import).toBe("./dist/index.js");
      expect(manifest.scripts?.build).toBeTruthy();
      expect(manifest.scripts?.typecheck).toBeTruthy();
      for (const value of Object.values(manifest.devDependencies ?? {})) {
        expect(value).toBe("catalog:");
      }
    });

    it(`${key} 的 tsconfig 不引入 DOM 类型`, () => {
      const tsconfig = readJson<{
        compilerOptions: { lib?: string[]; types?: string[] };
      }>(join(packageDir(key), "tsconfig.json"));
      expect(tsconfig.compilerOptions.lib ?? []).not.toContain("DOM");
      expect(tsconfig.compilerOptions.types ?? []).not.toContain("dom");
    });
  }
});

describe("ADR-0002 依赖方向守卫", () => {
  const presentPackages = [...LIB_PACKAGES, "web"].filter((key) =>
    existsSync(join(packageDir(key), "package.json")),
  );

  for (const key of presentPackages) {
    it(`${key}: package.json 的 dependencies 只指向允许的下层包`, () => {
      const manifest = readJson<PackageManifest>(
        join(packageDir(key), "package.json"),
      );
      const violations: string[] = [];
      for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
        const target = workspaceTarget(dep);
        if (target === undefined) {
          // 宿主应用（apps/web）可使用 Vue 等外部运行时依赖；
          // 核心包保持零外部运行时依赖，便于在 Node 中独立运行。
          if (key !== "web") {
            violations.push(`${key} 不允许外部运行时依赖 "${dep}"`);
          }
          continue;
        }
        if (!ALLOWED[key]!.includes(target)) {
          violations.push(`${key} 不许依赖 ${target}（"${dep}"）`);
        }
        if (range !== "workspace:*") {
          violations.push(`${key} 对 ${dep} 必须使用 workspace:*（当前 "${range}"）`);
        }
      }
      expect(violations).toEqual([]);
    });

    it(`${key}/src 的 import 符合单向依赖且不泄漏宿主 API`, () => {
      expect(sourceViolations(key)).toEqual([]);
    });
  }

  it("pal 与 unicorn 零运行时依赖", () => {
    for (const key of ["pal", "unicorn"]) {
      const manifest = readJson<PackageManifest>(
        join(packageDir(key), "package.json"),
      );
      expect(manifest.dependencies ?? {}).toEqual({});
      const workspaceImport = collectSources(join(packageDir(key), "src")).some(
        (file) =>
          importsOf(file).some(({ specifier }) =>
            Object.values(SCOPED_NAMES).some(
              (scoped) =>
                specifier === scoped || specifier.startsWith(`${scoped}/`),
            ),
          ),
      );
      expect(workspaceImport).toBe(false);
    }
  });
});

describe("Web 宿主骨架", () => {
  it("apps/web 具备 Vue 3 + Vite 最小页面文件", () => {
    const dir = packageDir("web");
    for (const file of [
      "package.json",
      "tsconfig.json",
      "vite.config.ts",
      "index.html",
      "src/main.ts",
      "src/App.vue",
      "src/config.ts",
    ]) {
      expect(existsSync(join(dir, file)), `apps/web/${file}`).toBe(true);
    }
    const manifest = readJson<PackageManifest>(join(dir, "package.json"));
    expect(manifest.name).toBe(SCOPED_NAMES.web);
    expect(manifest.private).toBe(true);
    expect(manifest.type).toBe("module");
    expect(manifest.scripts?.dev).toBe("vite");
    expect(manifest.scripts?.build).toBe("vite build");
    expect(manifest.scripts?.preview).toBe("vite preview");
    expect(manifest.scripts?.typecheck).toBeTruthy();
  });

  it("只有 apps/web 的 tsconfig 启用 DOM 类型", () => {
    const webConfig = readJson<{
      compilerOptions: { lib?: string[]; types?: string[] };
    }>(join(packageDir("web"), "tsconfig.json"));
    expect(webConfig.compilerOptions.lib ?? []).toContain("DOM");
    expect(webConfig.compilerOptions.types ?? []).toContain("vite/client");
  });
});
