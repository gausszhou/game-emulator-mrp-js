# ADR-0024：OS 界面改用 zrender Canvas 渲染（搬骨架，不搬包）

- 状态：接受
- 日期：2026-12-24
- 关联：修订 [ADR-0017](./0017-feature-phone-os-mode.md)／[ADR-0018](./0018-feature-phone-mode-default.md)／[ADR-0021](./0021-feature-phone-home-toolbar-settings.md) 的宿主渲染边界；工程组织仍遵循 [ADR-0002](./0002-pnpm-workspace-packages.md)

## 背景

ADR-0017 在 Web 宿主内实现仿功能机 OS 模式时，选择了 Vue 模板 + CSS 叠层：
`.os-shell` 以绝对定位盖在 Guest 的 `<canvas>` 之上，OS 桌面、应用列表、应用
商店与软键菜单都是普通 DOM。该选择开发快，但带来结构性问题：

- OS 画面不在模拟器屏幕的同一块 Canvas 里，截图、录像与应用画面无法统一合成；
- 尺寸与排版由 CSS 决定，与 Guest 屏幕逻辑尺寸脱钩，高分屏与缩放行为不一致；
- 布局代码分散在 `App.vue` 模板与 `style.css` 中，状态、布局、绘制与点击
  混在一起，无法按 j2me-js 的方式在 Node 中单独测试快照与纯布局。

同生态的 `game-emulator-j2me-js` 在其 ADR-0028 中已经把 Symbian 界面拆为
无头 OS 层（`packages/symbian`：只产出 `ShellSnapshot` 与纯几何布局）与
浏览器渲染器（`packages/symbian-ui`：用 zrender Canvas 消费快照）。本项目
当初“参考 j2me-js”记录的范围主要是 workspace 工程实践、端口与工具栏顺序，
并未把该 Canvas 渲染分层列入参考项，落地时走了 DOM 捷径。本 ADR 把渲染层
对齐到同一结构，但不复制其包划分。

## 决策

### 1. 在 `apps/web` 内分三层，不新增 workspace 包

```
apps/web/src/os/
├─ shell.ts     （既有：应用映射 / 导航 / 菜单 / 图标纯逻辑，保持 DOM-free）
├─ store.ts     （既有：预置目录与安装状态纯逻辑，保持 DOM-free）
├─ mode.ts      （既有：OS / 直接模式偏好，保持 DOM-free）
├─ snapshot.ts  （新增：OsShellSnapshot / OsView / OsShellIntent，DOM-free）
├─ layout.ts    （新增：状态栏 / 软键栏 / 主页 / 九宫格 / 商店行 / 菜单纯布局，DOM-free）
└─ renderer.ts  （新增：浏览器专用 zrender 渲染器）
```

- 不新增 workspace 包，也不改动 ADR-0002 的六包与依赖方向；OS 功能层仍在
  `apps/web`（浏览器宿主允许使用 DOM / Canvas），`packages/*` 核心包保持
  DOM-free，依赖方向不变。
- `snapshot.ts` 与 `layout.ts` 不导入 zrender、不触碰 DOM，可在 Node 中用
  Vitest 单测；`renderer.ts` 是唯一导入 zrender 与浏览器 Canvas 的新模块。
- `App.vue` 改为宿主适配层：根据既有响应式状态建快照、调用渲染器、转发
  语义意图与 Guest 帧；不再在模板里写 OS 列表与菜单。

### 2. 用 zrender Canvas 渲染 OS 与应用画面（同一块 Canvas）

- 屏幕 host 只保留一块宿主 `<canvas>`（`data-testid="screen"`）；zrender
  挂在同一块 Canvas 上，Guest 帧与 OS 场景按视图合成，不再有 DOM 叠层。
- zrender 使用 Canvas 渲染器，逻辑尺寸恒为当前屏幕尺寸（`init` 时
  `devicePixelRatio: 1`，宿主通过 CSS 宽高继续缩放整屏），避免高分屏
  两套坐标系。
- 显式引入 `zrender/lib/canvas/canvas` 注册 CanvasPainter，否则生产构建会
  摇掉注册副作用导致 `init` 拿不到 painter。
- 宿主帧循环负责推进画面：每次合成后调用 `refreshImmediately()` 并停止
  zrender 自身的自动 rAF（`animation.stop()`），避免双循环。
- Guest 帧继续走既有 `display.ts` 的 `CanvasPresenter` 路径写到源分辨率
  离屏画布，再作为 zrender `Image` 节点贴进应用视图；平滑开关继续由
  `CanvasPresenter` 的 `imageSmoothingEnabled` 控制，zrender 侧不私自启用
  平滑。切换到非应用视图时渲染器改画 OS 场景，不再呈现应用帧。

### 3. 渲染器只读快照，点击只发语义意图

- 新增意图类型 `OsShellIntent`：`activate-app{index}`、
  `activate-store{index}`、`activate-menu{action}`、
  `softkey{side}`、`home`。
- 渲染器只消费只读快照，不修改 `osView`／`osSelected` 等状态。点击命中后
  先由宿主把选中项切到目标，再执行与既有键盘路径相同的确认语义。
- 既有键盘路由（`interceptOsKey`）与应用启动／安装／菜单动作函数
  （`launchOsApp`、`activateStoreEntry`、`activateOsMenuAction`）原样复用，
  不新增第二条执行管线。

### 4. 保留测试与验收契约的迁移路径

- 纯逻辑测试（`osShell.test.ts`、`osMode.test.ts`、`osStore.test.ts`）继续
  覆盖 `shell.ts`／`mode.ts`／`store.ts`；新增快照与布局单测
  （`osSnapshot.test.ts`、`osLayout.test.ts`）。
- 浏览器 e2e 不再依赖 `.os-app__name` 等 DOM 选择器；改为通过键盘事件
  驱动状态流转，并读取无障碍隐藏区的 `data-testid="os-view"` /
  `osApps` 状态镜像与 Canvas 像素断言导航、安装与启动结果。商店安装状态
  以快照状态镜像为准。

## 后果

正面：

- OS 与应用画面合成到同一块 Canvas，截图覆盖当前可见画面；逻辑尺寸与
  Guest 屏幕一致，缩放由宿主 CSS 统一负责；
- 快照与纯布局可在 Node 测试，渲染器只做绘制，后续新增视图只加纯布局与
  场景绘制，不触碰宿主状态机；
- 与 j2me-js 的分层（无头快照／布局 → 浏览器 Canvas 渲染器 → 宿主转发
  意图）一致，跨项目维护心智相同。

负面／代价：

- 新增一个浏览器专用依赖 `zrender`（BSD-3-Clause），随 `apps/web` 构建
  产物分发，需同步维护 `NOTICE`；
- OS 失去 DOM 原生无障碍语义（按钮／listbox）；宿主以隐藏状态镜像与
  Canvas `aria-label` 保留机器可读的视图状态，真实屏幕阅读体验弱于 DOM 版；
- 视觉回归不再由 DOM 断言保证，依赖浏览器 e2e 的 Canvas 像素检查与截图；
- zrender 在 DPR=1 下大量级缩放时文字与形状锐度由 CSS 放大决定，与现状
  一致，不额外做高分屏放大设计。

## 被否决的备选

| 备选 | 否决理由 |
| --- | --- |
| 把 `packages/symbian-ui` 整包搬入本仓 | 它深度依赖 `packages/symbian` 的 `ShellSnapshot`、AMS、`DecodedIcon` 与 S60 布局体系（约 3600 行状态机），且包含本项目不存在的安装／任务／设置视图；整包搬入还需新增 workspace 包并改 layering，与 ADR-0002 冲突 |
| 在 `apps/web` 内自研 Canvas 2D 绘制（不引 zrender） | 文字截断、命中测试、增量更新都要自理，最终是第二套场景系统；与“参考 j2me-js”的意图偏离最远 |
| 继续用 Vue DOM 叠层 | 保留本 ADR 要解决的问题：OS 脱离屏幕 Canvas、无法统一截图、布局无法在 Node 测试 |
| 新增一个 `packages/os-ui` workspace 包 | 本项目 OS 功能层本就只存在于 `apps/web`，再拆一包只增加构建与 layering 成本，没有第二个消费者 |
| 把 OS 画进 Guest 显存伪造固件桌面 | 需要伪造 MRP 渲染／输入 API，会污染真实样本的显存与诊断，ADR-0017 已否决 |

## 后续

- 若 OS 视图数量明显增加，再评估是否把 `renderer.ts` 拆为独立模块文件组
  （仍不出 `apps/web`，不新增 workspace 包）；
- 若高分屏清晰度成为需求，再单独设计 zrender DPR 策略与应用帧预放大。
