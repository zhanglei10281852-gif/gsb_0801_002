<script setup lang="ts">
/**
 * Renders the required lifecycle states as full-panel placeholders:
 * first-load / processing / empty / storage-full / media-error.
 */
defineProps<{
  kind: 'loading' | 'processing' | 'empty' | 'storage-full' | 'media-error';
  message?: string;
}>();
</script>

<template>
  <div class="state-view">
    <template v-if="kind === 'loading'">
      <div class="spinner" />
      <div>正在恢复本地项目…</div>
    </template>
    <template v-else-if="kind === 'processing'">
      <div class="spinner" />
      <div>处理中…</div>
    </template>
    <template v-else-if="kind === 'empty'">
      <div class="glyph">🎬</div>
      <div>还没有审阅项目。创建一个并选择本机媒体开始。</div>
    </template>
    <template v-else-if="kind === 'storage-full'">
      <div class="glyph">💾</div>
      <div><strong>本地存储空间不足</strong></div>
      <div>{{ message ?? '请清理浏览器存储或删除旧项目后重试。已提交的批注不会丢失。' }}</div>
    </template>
    <template v-else-if="kind === 'media-error'">
      <div class="glyph">⚠️</div>
      <div><strong>媒体不可用</strong></div>
      <div>
        {{ message ?? '找不到原始媒体，或文件已发生变化。请重新选择同一个文件。批注与状态仍然保留。' }}
      </div>
      <slot name="action" />
    </template>
  </div>
</template>
