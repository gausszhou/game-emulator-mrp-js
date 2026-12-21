# 发布工程、合规护栏与安全上限

## Status

accepted

## 背景

阶段 9 要求：

- 扩展单元测试、ABI 契约测试与合成样本 golden 测试；
- CI 流水线覆盖 install / typecheck / test / build / Pages 部署；
- `NOTICE` 第三方组件清单与 GPLv2 源文件声明规范；
- 各包 README 与 API 示例；
- 安全与稳定性：畸形 `.mrp` / `.ext` 不崩溃、不越界、有上限；
- 闭源插件隔离边界与更多平台 API 的后续评估。

## 决策

### 1. 测试基础设施

- **API 契约测试** `packages/runtime/test/abiContract.test.ts`：固定 33 个 HLE API 的
  顺序、名称、跳板地址（`0x0001_0000 + index * 4`）、参数类型与返回类型；新 API
  只能追加在表尾，必须同步更新契约表，防止跳板地址漂移破坏合成样本 / 真实扩展。
- **合成样本 golden 测试** `tests/goldenSamples.test.ts`：对 `hello.mrp`（初始 /
  Enter 高亮 / Escape 退出）与 `bench.mrp`（两帧定时器绘制）的 RGB565 帧缓冲原始
  字节做 SHA-256 golden，并断言脏区、事件、退出码与 API 调用总数。
- **畸形输入安全性** `tests/malformed.test.ts`：确定性随机字节、任意长度截断、
  字节翻转、损坏 gzip、畸形 `.ext`；断言仅产生 `MrpFormatError` / `MrpLoadError`、
  不挂起、不越界读取。
- **许可证头检查** `tests/licenseHeaders.test.ts`：递归扫描自有源码 / 脚本 / 样式
  （排除 `.git`、`node_modules`、`dist`、`.tmp`、`vendor`），要求文件头部包含
  「自由软件」与「GNU 通用公共许可证」声明。
- **发布配置守卫** `tests/releaseConfig.test.ts`：校验 CI / Pages 工作流命令与权限、
  `NOTICE` 必需条目与各包 README 存在性及 API 示例代码块。

### 2. Gzip 输出上限与畸形输入

- `gunzipStream(compressed, { chunkSize?, maxOutputBytes? })` 新增
  `maxOutputBytes`，默认 `DEFAULT_GZIP_MAX_OUTPUT_BYTES = 64 MiB`；解压过程边读边
  累计，超过上限立即抛出 `RangeError` 并取消流（`MrpPackage.readEntry` 包装为
  `MrpFormatError("BAD_GZIP")`）；
- 与既有上限共同形成防御：零页不映射、Guest 指令预算、事件队列上限、Socket 上限、
  样本库单文件 64 MiB / ID 白名单、畸形 `.ext` 拒绝；
- 任意畸形 `.mrp` 不允许导致进程崩溃或未包装异常；`parseMrp` 入口校验魔数 /
  大小 / 条目表 / 数据区块边界。

### 3. GPLv2 声明与 NOTICE

- 补充 `apps/web/src/env.d.ts`、`apps/web/src/style.css`、`vitest.config.ts` 的 GPLv2
  声明头，使仓库内全部自有源码均有声明；由 `licenseHeaders.test.ts` 持续守卫；
- `NOTICE` 增补：
  - 第 3 节 Vue 3.5.48（MIT，随 `apps/web` 构建产物分发，附 MIT 许可全文与版权）；
  - 第 4 节开发 / 构建工具清单（TypeScript Apache-2.0、Vite / plugin-vue / vue-tsc /
    Vitest / @types/node / pnpm MIT；不随产物运行）；
  - 第 5 节 GPLv2 源文件声明规范与豁免范围（vendor / dist）。

### 4. CI 与 Pages 流水线

- `.github/workflows/ci.yml`：push main / PR / 手动触发；`concurrency` 取消同 ref
  旧运行；执行 `install --frozen-lockfile → vendor:check → typecheck → test → build
  → build:pages`（同时验证 Pages 子路径构建）；
- `.github/workflows/deploy.yml`：push main / 手动触发；权限 `contents: read` /
  `pages: write` / `id-token: write`；concurrency 组 `pages`（不取消排队部署）；
  install → vendor:check → typecheck → test → build:pages → configure-pages →
  upload-pages-artifact(`apps/web/dist`) → deploy-pages。
  `configure-pages@v5` 配置 `enablement: true`，在仓库尚未开启 Pages 时尝试通过
  API 启用（需要 `pages: write`）；若组织策略禁止自动启用，需在仓库 Settings →
  Pages 手动把 Source 设为 GitHub Actions。

### 5. 后续扩展边界

- 新增 `docs/EXTENSIONS.md`：记录闭源插件许可证风险（GPLv2 同进程加载的衍生作品
  不确定性，建议独立 Worker / 进程 + 消息白名单）、已有隔离与资源上限、API 覆盖
  现状与后续优先级（真实 Lua 字节码 / 固件运行层优先于新增 HLE 数量）；
- 不提供原生 / 同进程闭源插件入口；新能力扩展遵守「追加 API 表尾 + 契约测试 +
  追踪数据依据」纪律。

## 后果

- 契约、golden、许可证头与畸形输入均由 CI 持续检查；
- gzip 输出上限为 64 MiB，可能拒绝解压后超过 64 MiB 的极端资源包；正常样本远低于
  上限，必要时可在后续版本显式提高常量并同步测试；
- 阶段 9 的发布验收（CI 全绿、浏览器加载内置演示、许可证与第三方声明齐全）可满足；
  阶段 8 的真实商业样本可交互验收仍受 `start.mr` Lua 字节码 / 固件运行层缺失限制，
  本次不改变该结论。

## 被否决的备选方案

- **仅靠人工 review 维护许可证头 / NOTICE**：容易遗漏新增文件；自动化扫描与测试
  更可靠。
- **把 Vue 等构建工具全部列入可执行产物组件**：Vite / TypeScript / Vitest 不在
  发布产物中运行，仅 Vue 运行时随包分发；在 NOTICE 中分节列明更准确。
- **为畸形 `.mrp` 引入外部 fuzz 依赖**：增加依赖与 CI 复杂度；用确定性伪随机 +
  结构感知变异即可覆盖基本健壮性，保持零新增运行时依赖。
