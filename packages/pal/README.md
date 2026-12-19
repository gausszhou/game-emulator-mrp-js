# @gausszhou/mrp-pal

MRP 模拟器的 **平台端口接口（PAL）**：宿主必须实现的最小能力契约。
本包**零依赖**，只包含类型接口，不依赖 DOM、浏览器 API 或任何其它 workspace 包。

## 当前端口

| 接口 | 用途 |
|---|---|
| `SandboxStorage` | 宿主沙盒存储适配器：`list()` / `read(path)` / `write(path, data)` / `remove(path)`，供 `@gausszhou/mrp-core` 的 VFS 做持久化 |
| `Clock` | 单调时钟：`now(): number`（毫秒，可为小数），供定时器与主循环使用 |
| `AudioSink` | 音频输出：`play(samples, format)` / `stop()` / `setVolume(volume)`，在宿主侧缓冲并播放 PCM |
| `InputSource` | 输入采集：`poll()` 返回本帧到达的 `InputEvent`（键盘 / 指针） |
| `FrameScheduler` | 帧驱动：`request(callback)` / `cancel(handle)`，浏览器端由 `requestAnimationFrame` 实现 |

后续阶段将按路线图补充 Surface / NetworkSink 等契约；
所有端口均为同步 / 值语义的最小接口，具体宿主实现（内存、OPFS / IndexedDB 等）
放在 `apps/web` 或测试辅助中。

## 使用

```ts
import type { SandboxStorage } from "@gausszhou/mrp-pal";

const storage: SandboxStorage = {
  list: () => [],
  read: () => undefined,
  write: () => undefined,
  remove: () => undefined,
};
```

## 许可证

GPLv2。
