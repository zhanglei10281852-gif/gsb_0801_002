<script setup lang="ts">
import type { ApprovalSnapshot } from '../core/model';
import type { VersionDiff } from '../core/diff';
import { formatClock } from '../core/micros';

/**
 * Approvals + version comparison panel.
 *  - Lists approval snapshots (the frozen, traceable versions) with approve /
 *    withdraw controls.
 *  - Shows the diff of the CURRENT live state vs the selected/active snapshot.
 *    All region positions render from canonical integer micros via formatClock,
 *    honouring the first-round microsecond convention.
 */
defineProps<{
  approvals: ApprovalSnapshot[];
  activeApprovalId: string | null;
  compareSelectedId: string | null;
  comparison: { snapshot: ApprovalSnapshot; diff: VersionDiff } | null;
}>();

const emit = defineEmits<{
  (e: 'approve'): void;
  (e: 'withdraw', approvalId: string): void;
  (e: 'select', approvalId: string | null): void;
  (e: 'export-redacted', approvalId: string): void;
}>();

function when(ts: number): string {
  return new Date(ts).toLocaleString();
}
</script>

<template>
  <div class="panel">
    <h3>审批快照 / 版本比较</h3>

    <div class="toolbar" style="margin-bottom: 8px">
      <button class="primary" @click="emit('approve')">冻结当前为审批快照</button>
    </div>

    <div v-if="approvals.length === 0" style="color: var(--text-dim); font-size: 13px">
      还没有审批快照。冻结后，已批准内容将只读，之后的修改只能形成新的修订。
    </div>

    <ul v-else class="ann-list" style="max-height: 160px">
      <li
        v-for="a in [...approvals].reverse()"
        :key="a.id"
        class="ann-item"
        :class="{ active: a.id === (compareSelectedId ?? activeApprovalId) }"
        @click="emit('select', a.id)"
      >
        <div class="row">
          <span
            class="status-dot"
            :class="a.withdrawn ? 'status-wont-fix' : 'status-resolved'"
          />
          <strong>{{ a.label }}</strong>
          <span v-if="a.withdrawn" class="tag">已撤回</span>
          <span v-else-if="a.id === activeApprovalId" class="tag">当前批准</span>
          <span class="spacer" />
          <button
            class="ghost"
            style="padding: 2px 8px"
            title="导出脱敏审阅包（供外部协作，不含原始媒体与内部作者信息）"
            @click.stop="emit('export-redacted', a.id)"
          >
            脱敏导出
          </button>
          <button
            v-if="!a.withdrawn"
            class="ghost danger"
            style="padding: 2px 8px"
            @click.stop="emit('withdraw', a.id)"
          >
            撤回
          </button>
        </div>
        <div class="row" style="margin-top: 4px">
          <span style="color: var(--text-dim); font-size: 12px">
            {{ a.approvedBy }} · {{ when(a.approvedAt) }} · 冻结 {{ Object.keys(a.annotations).length }} 条
          </span>
        </div>
        <div v-if="a.note" class="body">{{ a.note }}</div>
        <div v-if="a.withdrawn && a.withdrawNote" class="body" style="color: var(--warn)">
          撤回说明：{{ a.withdrawNote }}
        </div>
      </li>
    </ul>

    <!-- Diff vs selected/active snapshot -->
    <template v-if="comparison">
      <h3 style="margin-top: 12px">
        与「{{ comparison.snapshot.label }}」的差异
        <span v-if="comparison.diff.identical" style="color: var(--ok)">（无变化）</span>
      </h3>
      <div v-if="!comparison.diff.identical" class="diff-list">
        <div v-for="d in comparison.diff.added" :key="'a-' + d.id" class="diff-row added">
          <span class="diff-badge">新增</span>
          <span class="mono">{{ formatClock(d.target!.start) }} → {{ formatClock(d.target!.end) }}</span>
          <span class="diff-text">{{ d.target!.body || '（无内容）' }}</span>
        </div>
        <div v-for="d in comparison.diff.removed" :key="'r-' + d.id" class="diff-row removed">
          <span class="diff-badge">删除</span>
          <span class="mono">{{ formatClock(d.base!.start) }} → {{ formatClock(d.base!.end) }}</span>
          <span class="diff-text">{{ d.base!.body || '（无内容）' }}</span>
        </div>
        <div v-for="d in comparison.diff.modified" :key="'m-' + d.id" class="diff-row modified">
          <span class="diff-badge">修改</span>
          <span class="mono">{{ formatClock(d.target!.start) }} → {{ formatClock(d.target!.end) }}</span>
          <ul class="change-list">
            <li v-for="(c, i) in d.changes" :key="i">
              <template v-if="c.field === 'start' || c.field === 'end'">
                {{ c.field }}：{{ formatClock(c.before as string) }} → {{ formatClock(c.after as string) }}
              </template>
              <template v-else-if="c.field === 'tags'">
                标签：[{{ (c.before as string[]).join(', ') }}] → [{{ (c.after as string[]).join(', ') }}]
              </template>
              <template v-else>
                {{ c.field }}：{{ c.before }} → {{ c.after }}
              </template>
            </li>
          </ul>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.diff-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.diff-row {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 8px;
  font-size: 13px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.diff-row.added {
  border-left: 3px solid var(--ok);
}
.diff-row.removed {
  border-left: 3px solid var(--danger);
}
.diff-row.modified {
  border-left: 3px solid var(--warn);
}
.diff-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg);
  border: 1px solid var(--border);
}
.diff-text {
  color: var(--text-dim);
}
.change-list {
  margin: 4px 0 0;
  padding-left: 18px;
  width: 100%;
  color: var(--text-dim);
}
</style>
