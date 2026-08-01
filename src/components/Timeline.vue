<script setup lang="ts">
import { computed } from 'vue';
import type { Annotation } from '../core/model';
import { toBigInt } from '../core/micros';

/**
 * Timeline: renders annotation regions positioned by their micros start/end
 * against the media duration, plus the current playhead. Clicking the track
 * seeks; clicking a region selects it. All positioning uses bigint math on the
 * canonical micros so a region never drifts from where it was authored.
 */
const props = defineProps<{
  durationMicros: string | null;
  playheadMicros: string;
  annotations: Annotation[];
  activeId: string | null;
}>();

const emit = defineEmits<{
  (e: 'seek', fraction: number): void;
  (e: 'select', id: string): void;
}>();

const total = computed(() => (props.durationMicros ? toBigInt(props.durationMicros) : 0n));

function pct(microStr: string): number {
  if (total.value <= 0n) return 0;
  const v = toBigInt(microStr);
  // Use Number only for pixel layout; never for persisted values.
  return Math.max(0, Math.min(100, Number((v * 10000n) / total.value) / 100));
}

const playheadPct = computed(() => pct(props.playheadMicros));

function regionStyle(a: Annotation): Record<string, string> {
  const left = pct(a.start);
  const right = pct(a.end);
  const width = Math.max(0.6, right - left);
  return { left: `${left}%`, width: `${width}%` };
}

function onTrackClick(ev: MouseEvent): void {
  const el = ev.currentTarget as HTMLElement;
  const rect = el.getBoundingClientRect();
  const fraction = (ev.clientX - rect.left) / rect.width;
  emit('seek', Math.max(0, Math.min(1, fraction)));
}
</script>

<template>
  <div class="timeline" @click="onTrackClick" role="slider" aria-label="时间线">
    <div
      v-for="a in annotations"
      :key="a.id"
      class="region"
      :class="[`status-${a.status}`, { active: a.id === activeId }]"
      :style="regionStyle(a)"
      :title="a.body"
      @click.stop="emit('select', a.id)"
    />
    <div class="playhead" :style="{ left: `${playheadPct}%` }" />
  </div>
</template>
