# Unicorn Wasm 构建产物（vendored）

`unicorn_arm.cjs` 是 **Unicorn Engine 2.1.4** 的 ARM（含 Thumb）单一架构
Emscripten 构建，来自 npm 包 [`@alexaltea/unicorn-js@2.1.4`](https://www.npmjs.com/package/@alexaltea/unicorn-js)
的 `dist/unicorn_arm.js`（上游仓库 [AlexAltea/unicorn.js](https://github.com/AlexAltea/unicorn.js)，
发布提交 `560284c59c11c8d6c94d537f4354339f069ddcdf`）。

## 固定版本

| 项 | 值 |
|---|---|
| Unicorn Engine | 2.1.4（运行时 `uc_version()` = `0x020104ff`） |
| unicorn.js | 2.1.4 |
| 架构变体 | `arm`（ARM + Thumb） |
| npm tarball | `unicorn-js-2.1.4.tgz`，SHA-256 `f071d202289df08859bbfa0abe4cfebc7de44bd92988ab747c55a937cdfa2c9b` |
| tarball 内路径 | `package/dist/unicorn_arm.js` |
| 产物 SHA-256 | `13b0852dc0d9bdac7f25728913d57a496feee29b607388ac47d7e3344dec8422` |
| 许可证 | GPL-2.0（GPLv2，全文见仓库根 `LICENSE`） |

产物内容未做修改，仅将扩展名 `.js` 改为 `.cjs` 以明确其 CommonJS 导出形态；
运行时版本校验与选型理由见 [ADR-0003](../../../docs/adr/0003-vendored-unicorn-wasm.md)。

## 为什么随仓库分发

- `@gausszhou/mrp-unicorn` 保持零运行时依赖，且不依赖外网即可在 Node 与浏览器中加载；
- 避免在浏览器构建时额外解析 npm 包的多架构大包（仅 `arm` 变体约 818 KB）；
- 许可证与源码对应义务可在仓库内直接审计：产物摘要、上游来源与重建步骤都固定在这里。

该 Emscripten 产物内嵌 Wasm 二进制，Node 与浏览器（含 Web Worker）均可直接加载。
它是单线程构建，**不支持 `uc_emu_start` 的 timeout 参数**（会触发
`qemu_thread_create: Not supported`）；指令中断请使用指令数预算。

## 获取与校验

```bash
pnpm vendor:check   # 只校验仓库内产物的 SHA-256，不联网（CI 使用）
pnpm vendor:fetch   # 从 npm registry 下载固定版本 tarball，校验后重新落盘
```

脚本见 `scripts/fetch-unicorn-wasm.mjs`，内置 tarball 与产物的 SHA-256 校验。

## 从源码重建（上游流程）

上游 `AlexAltea/unicorn.js` 通过 Emscripten 构建 Unicorn：

```bash
git clone --recursive https://github.com/AlexAltea/unicorn.js
cd unicorn.js
git checkout 560284c59c11c8d6c94d537f4354339f069ddcdf
# 安装 Python 3、CMake 与 Emscripten SDK
python3 build.py arm   # 生成 dist/unicorn_arm.js
```

重建产物的 SHA-256 需与上表一致（Emscripten 版本不同可能产生不同哈希，此时应按
ADR 流程更新本文档、脚本与 `NOTICE`）。
