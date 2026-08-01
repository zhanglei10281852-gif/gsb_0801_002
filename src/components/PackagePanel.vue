<script setup lang="ts">
import type { ReviewPackage } from '../core/reviewPackage';
import type { ImportProgress, ImportResult } from '../core/importer';
import { formatClock } from '../core/micros';

/**
 * Package handoff dialog. Shows, in order:
 *   1. a verification error if the picked file is corrupt/unsupported;
 *   2. the staged package's PROVENANCE (who exported it, when, op count, media
 *      fingerprint) so the user can see where it came from before applying;
 *   3. live IMPORT PROGRESS with pause/resume for large packages;
 *   4. a MERGE SUMMARY once done: how the package related to local history
 *      (branch / fast-forward), the common ancestor, and the diff of the merged
 *      result against the current approved snapshot — never an overwrite.
 * All persistence is driven by the store; this component only renders + emits.
 */
defineProps<{
  pending: ReviewPackage | null;
  progress: ImportProgress | null;
  error: string | null;
  mergeResult: ImportResult | null;
}>();

const emit = defineEmits<{
  (e: 'confirm'): void;
  (e: 'pause'): void;
  (e: 'resume'): void;
  (e: 'dismiss'): void;
}>();

function when(ts: number): string {
  return new Date(ts).toLocaleString();
}

function pct(p: ImportProgress): number {
  if (p.total <= 0) return 100;
  return Math.round((p.applied / p.total) * 100);
}

const CLASS_LABEL: Record<string, string> = {
  fresh: '全新项目',
  'up-to-date': '已是最新（无新增）',
  'fast-forward': '线性扩展',
  branch: '分支合并（基于较旧版本）',
};
</script>

<template>
  <div class="modal-backdrop" @click.self="emit('dismiss')">
    <div class="modal">
      <h3 style="margin: 0">审阅包导入</h3>

      <!-- Verification failure -->
      <div v-if="error" class="banner error">
        <span>⚠️ {{ error }}</span>
      </div>

      <!-- Live / finished progress -->
      <template v-if="progress">
        <div class="field">
          <label>来源</label>
          <div>{{ progress.source }}</div>
        </div>
        <div class="field">
          <label>
            进度：{{ progress.applied }} / {{ progress.total }} 条操作（{{ pct(progress) }}%）
            <span v-if="progress.status === 'running'">· 导入中</span>
            <span v-else-if="progress.status === 'paused'">· 已暂停</span>
            <span v-else-if="progress.status === 'complete'">· 完成</span>
            <span v-else-if="progress.status === 'error'">· 中断</span>
          </label>
          <div class="progress-track">
            <div class="progress-fill" :style="{ width: pct(progress) + '%' }" />
          </div>
        </div>
        <div v-if="progress.message" class="banner warn">
          <span>{{ progress.message }}</span>
        </div>

        <!-- Merge summary once the branch merge settled (never an overwrite) -->
        <template v-if="progress.status === 'complete' && mergeResult">
          <div class="field" v-if="mergeResult.analysis">
            <label>合并方式</label>
            <div>{{ CLASS_LABEL[mergeResult.analysis.classification] ?? mergeResult.analysis.classification }}</div>
            <div style="color: var(--text-dim); font-size: 12px">
              共同祖先：
              <span class="mono">{{ mergeResult.analysis.commonAncestorPackageId ?? '（无，作为新分支引入）' }}</span>
            </div>
            <div style="color: var(--text-dim); font-size: 12px">
              新增 {{ mergeResult.analysis.incomingNewOpIds.length }} 条 · 本地独有
              {{ mergeResult.analysis.localOnlyOpIds.length }} 条
            </div>
            <div
              v-if="mergeResult.analysis.behindApproval"
              class="banner warn"
              style="margin-top: 6px"
            >
              ⚠️ 该包基于已批准快照之前的版本制作，已作为分支合并，未覆盖当前项目。
            </div>
          </div>

          <div
            class="field"
            v-if="mergeResult.approvedDiff && mergeResult.approvedDiff.diff"
          >
            <label>
              与已批准快照「{{ mergeResult.approvedDiff.approvalLabel }}」的差异
            </label>
            <div
              v-if="mergeResult.approvedDiff.diff.identical"
              style="color: var(--ok); font-size: 13px"
            >
              与已批准内容一致，无差异。
            </div>
            <div v-else class="diff-list">
              <div
                v-for="d in mergeResult.approvedDiff.diff.added"
                :key="'a-' + d.id"
                class="diff-row added"
              >
                <span class="diff-badge">新增</span>
                <span class="mono">{{ formatClock(d.target!.start) }}</span>
                <span class="diff-text">{{ d.target!.body || '（无内容）' }}</span>
              </div>
              <div
                v-for="d in mergeResult.approvedDiff.diff.removed"
                :key="'r-' + d.id"
                class="diff-row removed"
              >
                <span class="diff-badge">删除</span>
                <span class="mono">{{ formatClock(d.base!.start) }}</span>
                <span class="diff-text">{{ d.base!.body || '（无内容）' }}</span>
              </div>
              <div
                v-for="d in mergeResult.approvedDiff.diff.modified"
                :key="'m-' + d.id"
                class="diff-row modified"
              >
                <span class="diff-badge">修改</span>
                <span class="mono">{{ formatClock(d.target!.start) }}</span>
                <span class="diff-text">{{ d.changes.map((c) => c.field).join('、') }}</span>
              </div>
            </div>
          </div>

          <div
            v-if="mergeResult.conflicts.length > 0"
            class="banner warn"
          >
            ⚠️ 有 {{ mergeResult.conflicts.length }} 处并发修改需在冲突面板人工处理。
          </div>
        </template>

        <div class="row-gap" style="justify-content: flex-end">
          <button
            v-if="progress.status === 'running'"
            class="ghost"
            @click="emit('pause')"
          >
            暂停
          </button>
          <button
            v-if="progress.status === 'paused' || progress.status === 'error'"
            class="primary"
            @click="emit('resume')"
          >
            继续导入
          </button>
          <button
            v-if="progress.status === 'complete'"
            class="primary"
            @click="emit('dismiss')"
          >
            完成
          </button>
        </div>
      </template>

      <!-- Staged package awaiting confirmation -->
      <template v-else-if="pending">
        <div
          v-if="pending.redaction"
          class="banner warn"
        >
          🕶️ 这是一份<strong>脱敏审阅包</strong>（来自外部协作反馈），派生自审批快照
          「{{ pending.redaction.fromApprovalLabel }}」。不含原始媒体与内部作者信息；
          导入后将按共同祖先<strong>作为分支合并</strong>接回项目谱系，不会覆盖当前项目或改动已批准内容。
        </div>
        <div class="field">
          <label>项目</label>
          <div>{{ pending.project.name }}</div>
          <div class="mono" style="color: var(--text-dim); font-size: 12px">
            {{ pending.project.id }}
          </div>
        </div>
        <div class="field">
          <label>来源（导出方）</label>
          <div>
            {{ pending.provenance.exportedBy }}
            <span class="mono" style="color: var(--text-dim); font-size: 12px">
              （{{ pending.provenance.exportedByOrigin }}）
            </span>
          </div>
          <div style="color: var(--text-dim); font-size: 12px">
            导出于 {{ when(pending.provenance.exportedAt) }}
          </div>
        </div>
        <div class="field">
          <label>内容</label>
          <div>{{ pending.opCount }} 条操作记录</div>
        </div>
        <div class="field">
          <label>媒体指纹（不含媒体本体）</label>
          <div v-if="pending.media">
            {{ pending.media.name }} · {{ (pending.media.size / 1024 / 1024).toFixed(1) }} MB
            <div class="mono" style="color: var(--text-dim); font-size: 12px">
              hash: {{ pending.media.contentHash ?? '（导出时不可用）' }}
            </div>
            <div style="color: var(--warn); font-size: 12px">
              导入后需在本机重新选择同一媒体文件；系统会用指纹校验是否一致。
            </div>
          </div>
          <div v-else style="color: var(--text-dim)">（此项目未绑定媒体）</div>
        </div>
        <div class="banner" style="background: rgba(76, 141, 255, 0.1); border: 1px solid var(--accent)">
          <span>
            校验通过 · 校验和 <span class="mono">{{ pending.checksum }}</span>。
            重复导入同一个包不会产生重复记录。
          </span>
        </div>
        <div class="row-gap" style="justify-content: flex-end">
          <button class="ghost" @click="emit('dismiss')">取消</button>
          <button class="primary" @click="emit('confirm')">开始导入</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.progress-track {
  height: 10px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 999px;
  overflow: hidden;
}
.progress-fill {
  height: 100%;
  background: var(--accent);
  transition: width 0.2s ease;
}
.diff-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 200px;
  overflow: auto;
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
</style>
