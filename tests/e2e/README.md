# MRP 端到端测试（tests/e2e）

本目录提供不依赖 Vitest 的端到端脚本，覆盖 Node 会话流程、Web 宿主浏览器流程与本地真实样本验收。
脚本与产物都不提交到仓库；测试产物写入 `.tmp/e2e/`。

## 快速开始

```bash
pnpm e2e                  # 构建后运行全部套件
pnpm e2e --list           # 列出套件
pnpm e2e --group node     # 只跑 Node 套件（无需浏览器）
pnpm e2e --group web      # 只跑 Web 宿主套件（需要 Chrome/Chromium）
pnpm e2e --group real     # 只跑本地真实样本套件（需要 .tmp/roms/）
pnpm e2e --suite web-shell --skip-build --verbose
```

默认先执行 `pnpm build`；已经构建过时可以加 `--skip-build` 复用产物。`--skip-build` 下如果
`apps/web/dist` 是 GitHub Pages 构建（`base=/game-emulator-mrp-js/`），Web 套件会直接报错，
请重新执行 `pnpm build`。

其他选项：

```text
--suite <id[,id...]>   只运行指定套件（可重复）
--only <关键字>         按套件 id / title 过滤
--strict               缺少 Chrome 或本地真实样本时视为失败（默认跳过）
--chrome <路径>        显式指定 Chrome/Chromium 可执行文件（也可用 CHROME 环境变量）
--verbose, -v          输出所有通过的检查项
```

## 套件

| 套件 id | 分组 | 说明 | 需要 |
| --- | --- | --- | --- |
| `node-synthetic` | node | 解析 `tests/fixtures/synthetic.mrp`，用 `apps/web/public/samples/hello.mrp` 走会话启动 / 输入 / 退出并核对 API 追踪 | 已构建的 `packages/*/dist` |
| `web-shell` | web | 无头 Chrome 验证默认功能机 OS、应用列表、商店目录、`.mrp` 文件导入、Worker 运行与 Canvas 像素、键盘输入、设置面板与模式切换 | 已构建的 Web、Chrome |
| `web-store` | web | 用 CDP 拦截商店域名下载并返回仓库内 `hello.mrp`，验证在线安装 → 已安装状态 → 启动 → 桌面保留 | 已构建的 Web、Chrome |
| `real-pvz` | real | 调用 `scripts/e2e-real.mjs` 验证本地 PvZ 样本启动、软键输入、真实脏帧与显存变化 | 已构建产物、`.tmp/roms/植物大战僵尸.mrp` |

商业样本只放在 `.tmp/roms/`，不提交；缺少样本时 `real-pvz` 默认跳过，`--strict` 会失败。
`pnpm e2e:real` 仍然保留，用于直接运行 `scripts/e2e-real.mjs`。

## 产物

- `.tmp/e2e/REPORT.md`：本次运行汇总表
- `.tmp/e2e/results.json`：完整结果与检查项
- `.tmp/e2e/<suite>/result.json`：单个套件结果
- `.tmp/e2e/web-shell`、`.tmp/e2e/web-store` 下的 PNG 截图
- `.tmp/e2e/real-pvz/e2e-real.json`：真实样本检查的原始输出

## 环境要求

- Node.js ≥ 20.19；Web 套件需要全局 `WebSocket` 连接 Chrome CDP（已验证 Node 24，较旧版本可升级 Node 或启用实验性 WebSocket）
- pnpm
- Web 套件需要可执行的 Chrome / Chromium（`google-chrome`、`chromium` 等，或通过 `CHROME` / `--chrome` 指定）
- 脚本不会访问外网：合成样本来自仓库，商店下载由 CDP 在本地伪造响应
