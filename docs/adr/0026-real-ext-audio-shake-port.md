# ADR-0026：真实 `.ext` 音频 / 震动端口（核心同步转发 + Web 整段播放）

- 状态：接受
- 日期：2026-12-24
- 关联：补齐 [ADR-0013](./0013-real-ext-abi-runtime.md) / [ADR-0014](./0014-real-ext-graphics-input-bridge.md) 遗留的真实音频槽；不修改 [ADR-0008](./0008-async-network-and-web-audio.md) 的流式 PCM 通道与 [ADR-0020](./0020-real-ext-fake-network-and-pointer-reclaim.md) 的网络假成功
- **部分修订**：[ADR-0027](./0027-host-side-smf-midi-synthesis.md) 改变了本文「MIDI(0) 同步返回 `MR_FAILED`」的结论——真实样本实测几乎只用 MIDI，宿主已自带 SMF 合成器，MIDI 现在可同步成功。AMR(3) 仍明确失败，端口形状、震动语义与 PCM / WAV / MP3 分发不变。

## 背景

真实 `.ext` 的震动 / 声音槽 55–58（`mr_startShake` / `mr_stopShake` / `mr_playSound` / `mr_stopSound`）在 ADR-0013 落地时统一登记为返回 0 的空桩，ADR-0014 接入图形 / 输入槽时明确把真实音频列为未完成项。空桩的返回值为 `MR_SUCCESS`，所以依赖声音才能继续的应用不会卡住，但声音实际从不发出、震动从不触发，与真实固件语义有差距。

参考桥接实现（仓库内 `.tmp/resources_ref/` 的只读参考源码）给出了固件侧签名：

- `mr_startShake(int32 ms)` / `mr_stopShake()`；
- `mr_playSound(int type, const void *data, uint32 dataLen, int32 loop)`，`type` 为 `MR_SOUND_MIDI(0)` / `MR_SOUND_WAV(1)` / `MR_SOUND_MP3(2)` / `MR_SOUND_AMR(3)` / `MR_SOUND_PCM(4)`，`loop` 为 0 单次、1 循环，返回 `MR_SUCCESS` / `MR_FAILED`。参考实现在无 Emscripten 时同样只返回 `MR_SUCCESS`，真实播放由 JS 侧 `js_playSound(type, data, dataLen, loop)` 完成。

> **枚举冲突（须知）**：同一参考目录的 `mrc_mrc_base.h` 把 `MR_SOUND_TYPE` 定义为
> MIDI(0) / WAV(1) / MP3(2) / **PCM(3)** / M4A(4) / AMR(5) / AMR_WB(6)，与
> `bridge.c` 的 MIDI / WAV / MP3 / AMR(3) / PCM(4) 不一致。本仓库已接入的桥接实现是
> `bridge.c`（`js_playSound` 的转发点），且 `bridge.c` 的注释只承诺支持 MIDI / WAV / MP3，
> 因此**跟随 `bridge.c`**：3=AMR、4=PCM。该取舍影响「哪些 type 会被当作 PCM 解码」，
> 若后续发现真实样本传 3 期望 PCM 播放，需重新评估并在新 ADR 中改判。

难点与既有流式音频不同：整段声音是“一次性把整段缓冲交给宿主播放”，而现有 `WebAudioSink`（ADR-0008）是合成路径的 PCM 流式管线（环形缓冲 + AudioWorklet）。真实 `.ext` 的 PCM 也是整段 8 kHz 16 位缓冲，不能直接复用流式接口；且核心 ABI 是同步返回值的，宿主解码天然异步，两者形状不一致。会话还可能运行在 Web Worker 中，声音数据需跨线程转移。

## 决策

### 1. 核心层只做同步端口转发，不引入宿主音频依赖

- 在 `packages/mrp/src/realExt.ts` 新增 `RealExtAudioPort` 接口（`playSound(type, data, loop)`、`stopSound(type)`、`startShake(ms)`、`stopShake()`，均返回 `MR_SUCCESS(0)` / `MR_FAILED(-1)`），经 `RealExtRuntimeOptions.audio` 注入；`LuaSessionBackendOptions.audio` 与会话级 `MrpSessionOptions.extAudio` 逐级透传。核心包不新增对 `runtime`/`pal` 音频接口的依赖，方向不变。
- 槽 55–58 的处理器改为调用端口：`#playSoundSlot` 按参考签名读取 Guest 内存（`arg(0)=type`、`arg(1)=data 指针`、`arg(2)=dataLen`、`arg(3)=loop`，长度上限 `#maxInputBytes`，默认 256 KiB，即 8 kHz 16 位单声道约 16 秒，超长会静默截断）；指针为 0 或长度为 0 时以空数据调用端口。读取失败或端口抛错时核心层捕获并返回 `-1`，不让宿主异常中断 Guest（与既有槽的诊断回调容错一致）。
- 未注入端口时保持落地以来的兼容语义：55–58 仍返回 0（假装成功），Node 脚本与旧测试不受影响。

### 2. Web 宿主用独立整段通道播放，不碰流式队列

- `apps/web/src/audioOutput.ts` 的 `WebAudioSink` 新增 `playSound` / `stopSound` / `startShake` / `stopShake`，与流式 PCM 通道独立：整段声音走 `AudioBufferSourceNode` → 既有 `GainNode`（受宿主开关与音量共同控制），按 `type` 分发——PCM(4) 按 8 kHz 16 位小端单声道同步建缓冲（解码后由浏览器重采样到上下文采样率），WAV(1) / MP3(2) 经 `decodeAudioData` 异步解码后播放；MIDI(0) / AMR(3) / 未知类型浏览器没有内置解码器，**类型在同步阶段即可判定，直接返回 `MR_FAILED(-1)`** 并计入 `clipFailed`，不假装播放（MIDI 一项已被 [ADR-0027](./0027-host-side-smf-midi-synthesis.md) 改判为可播放，见文首「部分修订」；AMR 与未知类型仍按本文执行）。
- 同 `type` 再次播放先停旧声；`loop` 参数透传给声源。空数据、宿主音频关闭、已释放时明确返回 `-1` 并计入 `clipFailed`；`stop()` / `setEnabled(false)` / `dispose()` 一并停掉全部整段声源。
- 震动经可注入的 `AudioHost.vibrate`（默认 `navigator.vibrate`）：`startShake(ms)` 在 `ms>0` 时震动、`ms<=0` 时停震，`stopShake()` 恒停震；无震动硬件时返回值仍为 0（假装成功，桌面端常态），真实接受另以 `shakeAccepted` 计数——该计数只统计 `ms>0` 且 `vibrate` 返回 true 的**启动**，`ms<=0` 的停震不计入。`setEnabled(false)` 时停震。
- 统计新增 `clipStarted` / `clipFailed` / `shakeAccepted`，与既有流式统计并列输出，供诊断区分两条音频路径。

### 3. Worker 路径用 transfer 消息回传整段数据

- 协议新增两类响应消息：`ext-sound`（`kind: "play" | "stop"`，`soundType`，播放时含拷贝后的 `ArrayBuffer` 数据与 `loop`）与 `ext-shake`（`kind: "start" | "stop"`，起始时含 `ms`）。Worker 内的端口实现复制出可转移的字节（不转移 Guest 内存视图本身）并以 transfer 列表发送，`loop` 缺省按单次播放。
- 链路：`SessionWorkerHost.#extAudio`（副本进程内）→ 协议消息 → `WorkerEmulatorClient` 分发 `onExtSound` / `onExtShake` 回调 → `App.vue` 转调 `audioSink.playSound/stopSound/startShake/stopShake`。Local 路径不经协议，直接注入同一组回调适配。故两条宿主路径共用一份端口语义。
- 宿主音频关闭（`audio-enabled: false`）时，Worker 端口对播放 / 震动返回 `-1`，并补发 `ext-shake stop`；Local 端口同样以 `enabled` 标志拦截播放与震动，并向回调发出停震。`stopSound` / `stopShake` 在关闭时仍可转发（停声幂等）。
- **返回值两条路径不对称，这是刻意的**：`onExtSound` / `onExtShake` 的签名返回 `number | void`，省略视为 `MR_SUCCESS`。
  - Local 与宿主同线程，端口把回调返回值（`WebAudioSink.playSound` 对 MIDI / AMR 的 `-1`）**原样同步回给 Guest**——`createLocalExtAudioPort` 是该语义的唯一实现点。
  - Worker 跨线程，端口无法在调用栈上等待主线程解码结果，因此只按**类型可播放性**判定：`isExtSoundPlayable(type)`（`apps/web/src/extSound.ts`）同步拒绝 MIDI / AMR / 未知类型并返回 `-1`，其余受理返回 0。同一个 `isExtSoundPlayable` 也被 `WebAudioSink` 复用，避免两处规则漂移。WAV / MP3 的异步解码失败仍只能在主线程计入 `clipFailed`。
  - 结论：被否决的「MIDI / AMR 假装成功」在两条路径上都不成立——Local 直接透传宿主结论，Worker 至少在类型层面同步失败；仅「WAV / MP3 解码失败」无法同步告知 Guest。
- 核心会话默认不注入端口时，Worker / Local 仍会建起整段通道吗？不会：端口存在才转发；不注入时槽仍返回 0，与决策 1 一致。Web 宿主生产路径恒注入端口。

### 4. 不在本次范围的内容保持原状

- 网络槽 81–90 的离线假成功（ADR-0020）不变，`mr_plat(1106)` 等仍按无副作用返回。
- `_mr_c_internal_table` 的 Lua C API 函数项仍为空，本次不填充（数据项更为宿主占位，见 ADR-0013）。
- PCM 之外的扩展格式（MIDI 合成、AMR 解码）明确失败而非静默假装播放；后续如需，先补解码器再改分发，不改变端口与协议。

## 后果

正面：

- 真实应用调用 `mr_playSound` / `mr_startShake` 时，WAV / MP3 / PCM 整段声音与真机震动真正发出；无端口的 Node 路径与既有行为完全一致。
- 整段与流式两条音频路径互不占用：合成样本的 AudioWorklet 队列统计不受整段播放影响，整段失败只进 `clipFailed`，不污染流式错误状态。
- 核心层同步端口 + Web 层异步解码把形状差异收敛在宿主适配器里；Guest 只看到同步返回值，符合真实 ABI 的同步语义。

负面／代价：

- WAV / MP3 路径的 `playSound` 同步返回 0 只表示“已受理”，实际解码失败在异步阶段才计入 `clipFailed`，Guest 无法在本次调用内感知失败——与参考固件的同步语义天然不一致，是异步解码的必然取舍，诊断计数可事后观察。MIDI / AMR / 未知类型不在此列：它们的不可播放性在同步阶段已确定，因此同步返回 `-1`（MIDI 经 ADR-0027 后已可播放，其余两类不变）。
- PCM 固定按 8 kHz 单声道解码：若真实固件未来出现其他采样率 / 声道参数，当前分发会失真；参考签名无采样率参数，8 kHz 是其既定约定。
- AMR 游戏在浏览器内无声（明确失败），需要在引入解码器前接受该限制；不得为“不卡关”而改回假装成功播放，那会把“静默失败”伪装成“已播放”。MIDI 的游戏内音乐已由 ADR-0027 的宿主侧合成器解决。
- Worker 路径每段声音多一次整段拷贝 + transfer：长音频时主机侧峰值内存约翻倍；当前游戏音效为秒级以内的小缓冲，可接受。

## 被否决的备选

| 备选 | 否决理由 |
| --- | --- |
| 把整段声音塞进既有流式 PCM 管线（转码后写环形缓冲） | 流式接口要求 Guest 分片喂入且有队列上溢丢弃语义，整段一次性播放会被截断；且 MP3/WAV 转码需解码，放到核心层会把异步解码渗入同步 ABI |
| 在核心层同步解码音频（WAV/PCM 解码器写进 `packages/mrp`） | 核心包须保持 DOM-free 且 Node 可测，在核心重写解码器成本高且与浏览器 `decodeAudioData` 双维护；宿主层解码即可满足播放 |
| MIDI/AMR 也假装成功（返回 0） | Guest 会误以为已播放、走后续分支反而更难排查；明确失败 + `clipFailed` 计数让限制可观察（仅无端口核心路径保留假成功，那是未接入宿主时的兼容语义）。MIDI 后来的真正解法是补合成器（ADR-0027），不是改成假装成功 |
| 槽 55–58 维持空桩，只在 Web 层猜测意图 | 真实声音发不出是阶段 8 的实际缺口；猜测无法区分循环 / 停声 / 震动时长，端口转发的参数才是固件语义 |
