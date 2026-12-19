<!--
  MRP 模拟器 —— Web 宿主最小页面（阶段 0）。

  本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
  （第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
  本程序按“现状”分发，不附带任何担保；详见 LICENSE。
-->
<script setup lang="ts">
import { onMounted, ref } from "vue";
import { APP_STAGE_LABEL, APP_TITLE } from "./config.ts";
import { runCpuSmoke, type CpuSmokeReport } from "./cpuSmoke.ts";

const layers = [
  { name: "宿主", detail: "Web Canvas / Web Audio / 输入 / 本地样本库" },
  { name: "运行时服务", detail: "图形 · 定时器 · 网络状态机 · 字体 · 音频" },
  { name: "虚拟内存与 ABI 桥接", detail: "地址空间 · 跳板分发表 · 重入保护" },
  { name: "CPU 后端", detail: "Unicorn Engine Wasm（ARMv5TE + Thumb）" },
] as const;

const smoke = ref<CpuSmokeReport | null>(null);
const smokeError = ref<string | null>(null);

onMounted(async () => {
  try {
    smoke.value = await runCpuSmoke();
  } catch (error) {
    smokeError.value = error instanceof Error ? error.message : String(error);
  }
});
</script>

<template>
  <main class="shell">
    <header class="hero">
      <p class="eyebrow">Mythroad Runtime Platform</p>
      <h1>{{ APP_TITLE }}</h1>
      <p class="lead">
        在现代浏览器中运行早期功能机的 <code>.mrp</code> 应用，无需安装原生程序。
      </p>
      <p class="stage">{{ APP_STAGE_LABEL }}</p>
    </header>

    <ol class="layers">
      <li v-for="layer in layers" :key="layer.name">
        <strong>{{ layer.name }}</strong>
        <span>{{ layer.detail }}</span>
      </li>
    </ol>

    <section class="smoke" aria-live="polite">
      <h2>CPU 后端自检</h2>
      <p v-if="smokeError" class="smoke-error">自检失败：{{ smokeError }}</p>
      <p v-else-if="!smoke" class="smoke-pending">正在加载 Unicorn Wasm 并执行 ARM / Thumb 用例…</p>
      <template v-else>
        <p class="smoke-version">
          Unicorn Engine {{ smoke.version }} ·
          <span :class="smoke.pass ? 'ok' : 'fail'">{{ smoke.pass ? "全部通过" : "存在失败" }}</span>
        </p>
        <ul class="smoke-cases">
          <li v-for="item in smoke.cases" :key="item.name" :class="item.pass ? 'ok' : 'fail'">
            <span>{{ item.pass ? "✓" : "✗" }} {{ item.name }}</span>
            <code>r0=0x{{ item.actual.toString(16) }} / 期望 0x{{ item.expected.toString(16) }}</code>
          </li>
        </ul>
      </template>
    </section>

    <footer class="meta">
      <span>仅 Web 宿主</span>
      <span>GPLv2</span>
      <span>路线图阶段 4：HLE 运行时服务就绪</span>
    </footer>
  </main>
</template>
