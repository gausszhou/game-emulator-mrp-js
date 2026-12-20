# 真实扩展网络槽假装成功与字符串指针区回收

## Status

accepted（修订 [ADR-0016](./0016-startup-budget-and-real-ext-slot-table.md) 中网络槽
返回 `MR_FAILED` 的占位策略）

## 背景

- 真实样本“幻想三国”在启动后调用槽 81 `mr_initNetwork`；此前 81–90 号网络槽统一
  返回 `MR_FAILED`（-1），应用因此停在“冒泡网游 / 拨号失败!”提示，无法继续到后续
  流程。用户要求短信 / 拨号等能力在离线模拟器中假装成功，让应用能继续运行；
- 另有真实样本在调试中出现
  `guest 字符串指针区超出上限`（`RealExtError`，`guest-fault`）故障。`RealExtRuntime`
  的指针区统计此前只增不减，guest 通过 `mr_free` 释放 `_mr_readFile` / `string.subV`
  返回的指针时没有回收计数；4 MiB 的独立上限又低于 8 MiB 的 guest 堆，合法文件缓冲区
  可能在堆仍有余量时提前触发故障。

## 决策

1. **网络与短信 / 拨号槽假装成功**：
   - 59 `mr_sendSms`、60 `mr_call`、61 `mr_getNetworkID`、62 `mr_connectWAP` 继续返回
     成功值（0）；
   - 81 `mr_initNetwork`、82 `mr_closeNetwork`、83 `mr_getHostByName`、85 `mr_connect`、
     86 `mr_closeSocket`、87 `mr_recv`、88 `mr_recvfrom` 返回 0（成功 / 无数据），
     84 `mr_socket` 返回伪句柄 1，89 `mr_send` / 90 `mr_sendto` 返回请求长度；
   - 这只是离线占位，不建立真实 TCP/短信连接；依赖服务器响应的应用会停在连接 / 等待
     状态，但不会再因初始化失败直接显示“拨号失败”或崩溃。真实网络能力仍由后续
     `NetworkDriver` / 宿主 UI 方案补齐。
2. **字符串 / 文件指针区回收与上限调整**：
   - `RealExtRuntime` 新增 `#pointerAllocations` 记录宿主登记指针的分配大小；
     `mr_free` 释放到已登记指针时同步扣减 `#pointerBytesUsed` 并移除长度记录；
   - 登记时的占用统计统一使用实际分配大小（含空字符串的 1 字节占位）；
   - 默认 `maxPointerBytes` 从 4 MiB 调整为 `HEAP_SIZE`（8 MiB），由 guest 堆本身
     继续提供真实上限，避免合法文件缓冲区被额外阈值提前阻断；
   - Lua 会话诊断增加 `registeredPointerBytes`，便于观察指针占用；
   - 回归测试更新槽 82 的期望为 0（成功），并用真实样本 6000 帧冒烟确认指针占用
     稳定、无该故障。
3. **验收**：
   - 浏览器中“幻想三国”从“拨号失败”变为“正在连接服务器”，会话保持
     `running`、无故障；其余在线商店样本（反恐特警2、植物大战僵尸、生化之战、超级
     魂斗罗）仍可加载并运行；
   - 调试截图统一保存到 `.tmp/screenshots/`（不提交）。

## 后果

- 依赖短信 / 拨号 / 网络初始化的应用可以越过失败提示继续执行；它们仍无法完成需要
  真实服务器交互的流程，这是明确的兼容边界；
- 指针区回收只在 guest 合法 `mr_free` 后生效；仍由 8 MiB guest 堆限制总内存，恶意
  guest 不能无限占用宿主内存；
- 指针占用诊断字段扩展现有 Lua 诊断对象（可选字段，不破坏既有调用方）；
- 与参考 `vmrp` 的无网络行为相比，本模拟器选择“假成功”而非返回 `MR_FAILED`，以
  满足真实样本继续运行的目标。

## 被否决的备选方案

- **接入真实 TCP / 短信 / WAP**：浏览器不能开原始 TCP，且需要业务服务器配合；当前
  目标只是解除真实应用的启动阻断，保持离线可运行；
- **继续返回 `MR_FAILED`**：幻想三国会停在拨号失败提示，用户目标无法达成；
- **无限扩大指针区上限**：会绕过指令 / 内存边界；改为与 guest 堆同一上限并回收
  已释放的登记项，既保留安全约束又避免合法路径误报。
