<script setup lang="ts">
import { ref, watch } from 'vue';
import { ANNOTATION_STATUSES, type Annotation, type AnnotationStatus } from '../core/model';
import { formatClock, type Micros } from '../core/micros';

/**
 * Create/edit dialog for a single annotation. Emits canonical micros values
 * that were captured from the player (passed in), so the persisted time points
 * are always exact integer microseconds, not re-parsed from a text field.
 */
const props = defineProps<{
  mode: 'create' | 'edit';
  start: Micros;
  end: Micros;
  existing?: Annotation | null;
}>();

const emit = defineEmits<{
  (e: 'submit', payload: { status: AnnotationStatus; tags: string[]; body: string }): void;
  (e: 'cancel'): void;
}>();

const status = ref<AnnotationStatus>(props.existing?.status ?? 'open');
const tagsText = ref((props.existing?.tags ?? []).join(', '));
const body = ref(props.existing?.body ?? '');

watch(
  () => props.existing,
  (e) => {
    if (e) {
      status.value = e.status;
      tagsText.value = e.tags.join(', ');
      body.value = e.body;
    }
  },
);

function submit(): void {
  const tags = tagsText.value
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  emit('submit', { status: status.value, tags, body: body.value.trim() });
}
</script>

<template>
  <div class="modal-backdrop" @click.self="emit('cancel')">
    <div class="modal">
      <h3 style="margin: 0">{{ mode === 'create' ? '新建批注' : '编辑批注' }}</h3>
      <div class="mono time" style="color: var(--text-dim)">
        {{ formatClock(start) }} → {{ formatClock(end) }}
      </div>
      <div class="field">
        <label>状态</label>
        <select v-model="status">
          <option v-for="s in ANNOTATION_STATUSES" :key="s" :value="s">{{ s }}</option>
        </select>
      </div>
      <div class="field">
        <label>标签（逗号分隔）</label>
        <input v-model="tagsText" placeholder="音频, 画面, 字幕" />
      </div>
      <div class="field">
        <label>批注内容</label>
        <textarea v-model="body" rows="4" placeholder="描述这一区间发现的问题…" />
      </div>
      <div class="row-gap" style="justify-content: flex-end">
        <button class="ghost" @click="emit('cancel')">取消</button>
        <button class="primary" @click="submit">保存</button>
      </div>
    </div>
  </div>
</template>
