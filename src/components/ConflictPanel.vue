<script setup lang="ts">
import type { Conflict } from '../core/reducer';

/**
 * Surfaces unresolved concurrency conflicts so the user understands WHERE the
 * conflict came from (which window/author, which revisions) and can decide the
 * outcome explicitly — never a silent overwrite or last-writer-wins.
 */
defineProps<{ conflicts: Conflict[] }>();

const emit = defineEmits<{
  (e: 'keep', c: Conflict): void;
  (e: 'apply', c: Conflict): void;
}>();

function when(ts: number): string {
  return new Date(ts).toLocaleTimeString();
}

function describe(c: Conflict): string {
  if (c.kind === 'annotation.delete') return '尝试删除该批注';
  const parts: string[] = [];
  const a = c.attempted ?? {};
  if (a.body !== undefined) parts.push(`内容 → "${a.body}"`);
  if (a.status !== undefined) parts.push(`状态 → ${a.status}`);
  if (a.tags !== undefined) parts.push(`标签 → [${a.tags.join(', ')}]`);
  if (a.start !== undefined || a.end !== undefined) parts.push('区间时间点');
  return parts.length ? parts.join('；') : '（无变更）';
}
</script>

<template>
  <div v-if="conflicts.length" class="panel" style="border-color: var(--warn)">
    <h3 style="color: var(--warn)">⚠️ 冲突（{{ conflicts.length }}）</h3>
    <div v-for="c in conflicts" :key="c.opId" class="conflict-card">
      <div>
        批注 <span class="mono">{{ c.annotationId }}</span> 发生并发修改。
      </div>
      <div class="sides">
        <div class="side">
          <strong>当前已保存（胜出）</strong>
          <div>作者：{{ c.winning.author }}</div>
          <div>来源窗口：{{ c.winning.origin }}</div>
          <div>版本：rev {{ c.currentRev }}</div>
          <div class="mono">{{ when(c.winning.ts) }}</div>
        </div>
        <div class="side" style="border-color: var(--warn)">
          <strong>你的这次修改（被拦截）</strong>
          <div>作者：{{ c.losing.author }}</div>
          <div>来源窗口：{{ c.losing.origin }}</div>
          <div>基于版本：rev {{ c.baseRev }}</div>
          <div>{{ describe(c) }}</div>
        </div>
      </div>
      <div class="row-gap" style="justify-content: flex-end">
        <button class="ghost" @click="emit('keep', c)">保留当前（放弃我的修改）</button>
        <button
          v-if="c.kind === 'annotation.update'"
          class="primary"
          @click="emit('apply', c)"
        >
          应用我的修改
        </button>
      </div>
    </div>
  </div>
</template>
