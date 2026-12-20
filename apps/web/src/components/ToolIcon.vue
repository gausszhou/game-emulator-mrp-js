<!--
  MRP 模拟器 —— 工具栏与设置对话框的线性图标。

  本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
  （第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
  本程序按“现状”分发，不附带任何担保；详见 LICENSE。
-->
<script setup lang="ts">
defineProps<{
  name:
    | "panel"
    | "sample"
    | "file"
    | "play"
    | "pause"
    | "resume"
    | "stop"
    | "reset"
    | "camera"
    | "settings"
    | "screen"
    | "screen-off"
    | "os"
    | "home"
    | "fullscreen";
}>();
</script>

<template>
  <svg
    class="tool-icon"
    viewBox="0 0 24 24"
    width="18"
    height="18"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <template v-if="name === 'panel'">
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M9 4.5v15M12.5 9h5M12.5 12h5M12.5 15h3" />
    </template>
    <template v-else-if="name === 'sample'">
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4" />
      <path d="M12 10v6M9 13l3 3 3-3" />
    </template>
    <template v-else-if="name === 'file'">
      <path d="M4 7.5A1.5 1.5 0 0 1 5.5 6h4l2 2.2h7A1.5 1.5 0 0 1 20 9.7v7.8a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z" />
      <path d="M4 10h16" />
    </template>
    <template v-else-if="name === 'play'">
      <path d="M8 5.2 19 12 8 18.8z" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'pause'">
      <path d="M9 5.5v13M15 5.5v13" />
    </template>
    <template v-else-if="name === 'resume'">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M10 8.6 15.2 12 10 15.4z" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'stop'">
      <rect x="6.5" y="6.5" width="11" height="11" rx="1.3" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'reset'">
      <path d="M4.5 5v5h5" />
      <path d="M5 9.7A8 8 0 1 1 4.6 14" />
    </template>
    <template v-else-if="name === 'camera'">
      <path d="M4 8.5h3l1.8-2.2h6.4L17 8.5h3v10.2H4z" />
      <circle cx="12" cy="13.4" r="3" />
    </template>
    <template v-else-if="name === 'settings'">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </template>
    <template v-else-if="name === 'screen'">
      <rect x="4" y="5" width="16" height="11" rx="1.5" />
      <path d="M9 20h6M12 16v4M8 9l2 2M16 9l-2 2" />
    </template>
    <template v-else-if="name === 'os'">
      <rect x="4" y="4" width="16" height="16" rx="2.5" />
      <path d="M4 8.5h16" />
      <rect x="7" y="11" width="3" height="3" rx="0.6" />
      <rect x="12" y="11" width="3" height="3" rx="0.6" />
      <rect x="7" y="15.5" width="3" height="2" rx="0.5" />
    </template>
    <template v-else-if="name === 'home'">
      <path d="M4 11.5 12 5l8 6.5" />
      <path d="M6.5 10v9h11v-9" />
      <path d="M10.5 19v-5h3v5" />
    </template>
    <template v-else-if="name === 'fullscreen'">
      <path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" />
    </template>
    <template v-else>
      <rect x="4" y="5" width="16" height="11" rx="1.5" />
      <path d="M9 20h6M12 16v4M5 4l14 14" />
    </template>
  </svg>
</template>
