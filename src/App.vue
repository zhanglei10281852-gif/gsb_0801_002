<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { useStore } from './stores/reviewStore';
import { storeToRefs } from 'pinia';
import Timeline from './components/Timeline.vue';
import StateView from './components/StateView.vue';
import AnnotationEditor from './components/AnnotationEditor.vue';
import ConflictPanel from './components/ConflictPanel.vue';
import PackagePanel from './components/PackagePanel.vue';
import ApprovalPanel from './components/ApprovalPanel.vue';
import {
  ANNOTATION_STATUSES,
  type Annotation,
  type AnnotationStatus,
} from './core/model';
import {
  formatClock,
  fromSeconds,
  toSeconds,
  type Micros,
} from './core/micros';
import type { Conflict } from './core/reducer';

const store = useStore();
const {
  phase,
  durable,
  errorMessage,
  projects,
  project,
  conflicts,
  statusFilter,
  activeAnnotationId,
  mediaUrl,
  author,
  visibleAnnotations,
  importProgress,
  pendingPackage,
  packageError,
  lastMergeResult,
  approvals,
  activeApproval,
  compareSnapshotId,
  comparisonDiff,
} = storeToRefs(store);

const mediaEl = ref<HTMLMediaElement | null>(null);
const playheadMicros = ref<Micros>('0');
const showEditor = ref(false);
const editorMode = ref<'create' | 'edit'>('create');
const editorStart = ref<Micros>('0');
const editorEnd = ref<Micros>('0');
const editorExisting = ref<Annotation | null>(null);
const markInStart = ref<Micros | null>(null);
const showNewProject = ref(false);
const newProjectName = ref('');
const authorDraft = ref(author.value);

onMounted(() => {
  store.init();
});

onBeforeUnmount(() => {
  store.closeProject();
});

// When media (re)loads, restore the persisted playhead once metadata is known.
watch(mediaUrl, () => {
  playheadMicros.value = project.value?.playhead ?? '0';
});

function onLoadedMetadata(): void {
  const el = mediaEl.value;
  if (!el) return;
  if (Number.isFinite(el.duration) && el.duration > 0) {
    store.setMediaDuration(fromSeconds(el.duration));
  }
  // Restore playhead position saved from a previous session.
  const restore = project.value?.playhead ?? '0';
  const secs = toSeconds(restore);
  if (secs > 0 && secs <= el.duration) {
    el.currentTime = secs;
  }
}

function onTimeUpdate(): void {
  const el = mediaEl.value;
  if (!el) return;
  playheadMicros.value = fromSeconds(el.currentTime);
  store.persistPlayhead(el.currentTime);
}

function seekFraction(fraction: number): void {
  const el = mediaEl.value;
  const dur = project.value?.media?.durationMicros;
  if (!el || !dur) return;
  el.currentTime = toSeconds(dur) * fraction;
}

function jumpTo(a: Annotation): void {
  const el = mediaEl.value;
  store.setActive(a.id);
  if (el) {
    el.currentTime = toSeconds(a.start);
  }
}

function markIn(): void {
  markInStart.value = playheadMicros.value;
}

function markOutAndCreate(): void {
  const start = markInStart.value ?? playheadMicros.value;
  const end = playheadMicros.value;
  editorStart.value = start;
  editorEnd.value = end;
  editorExisting.value = null;
  editorMode.value = 'create';
  showEditor.value = true;
}

function quickAnnotateAtPlayhead(): void {
  // Default a 2-second region starting at the current playhead.
  editorStart.value = playheadMicros.value;
  editorEnd.value = fromSeconds(toSeconds(playheadMicros.value) + 2);
  editorExisting.value = null;
  editorMode.value = 'create';
  showEditor.value = true;
}

function editAnnotation(a: Annotation): void {
  editorExisting.value = a;
  editorStart.value = a.start;
  editorEnd.value = a.end;
  editorMode.value = 'edit';
  showEditor.value = true;
}

async function onEditorSubmit(payload: {
  status: AnnotationStatus;
  tags: string[];
  body: string;
}): Promise<void> {
  if (editorMode.value === 'create') {
    await store.createAnnotation({
      start: editorStart.value,
      end: editorEnd.value,
      status: payload.status,
      tags: payload.tags,
      body: payload.body,
    });
    markInStart.value = null;
  } else if (editorExisting.value) {
    await store.updateAnnotation(editorExisting.value.id, {
      status: payload.status,
      tags: payload.tags,
      body: payload.body,
    });
  }
  showEditor.value = false;
}

async function cycleStatus(a: Annotation): Promise<void> {
  const idx = ANNOTATION_STATUSES.indexOf(a.status);
  const next = ANNOTATION_STATUSES[(idx + 1) % ANNOTATION_STATUSES.length];
  await store.updateAnnotation(a.id, { status: next });
}

function resolveKeep(c: Conflict): void {
  store.resolveConflict(c, 'keep-current');
}
function resolveApply(c: Conflict): void {
  store.resolveConflict(c, 'apply', c.attempted);
}

function onPickFile(ev: Event): void {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) store.attachLocalFile(file);
  input.value = '';
}

function confirmNewProject(): void {
  store.createProject(newProjectName.value);
  newProjectName.value = '';
  showNewProject.value = false;
}

function saveAuthor(): void {
  store.setAuthor(authorDraft.value);
}

function onPickPackage(ev: Event): void {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    showPackagePanel.value = true;
    store.loadPackageFile(file);
  }
  input.value = '';
}

function closePackagePanel(): void {
  showPackagePanel.value = false;
  store.dismissImport();
}

function doApprove(): void {
  const label = window.prompt('审批快照名称（如 v1 现场初审）：', `审批 ${new Date().toLocaleDateString()}`);
  if (label === null) return;
  const note = window.prompt('审批说明（可留空）：', '') ?? '';
  store.approve(label, note);
}

function doWithdraw(approvalId: string): void {
  const note = window.prompt('撤回说明（可留空）：', '') ?? '';
  store.withdrawApproval(approvalId, note);
}

const showPackagePanel = ref(false);
const isVideo = computed(() => project.value?.media?.kind !== 'audio');
const showWorkspace = computed(
  () => project.value !== null && phase.value !== 'loading',
);
</script>

<template>
  <div class="app-shell">
    <header class="topbar">
      <span class="title">本地媒体审阅台</span>
      <span class="badge" :class="durable ? 'durable' : 'volatile'">
        {{ durable ? '本地持久化' : '仅当前会话（不持久化）' }}
      </span>
      <div class="author-box">
        <label style="color: var(--text-dim); font-size: 12px">审阅人</label>
        <input v-model="authorDraft" @blur="saveAuthor" @keyup.enter="saveAuthor" />
      </div>
      <button v-if="project" class="ghost" @click="store.exportPackage()">
        导出审阅包
      </button>
      <button v-if="project" class="ghost" @click="store.closeProject()">← 项目列表</button>
    </header>

    <!-- Error banner (recoverable, non-blocking) -->
    <div v-if="errorMessage" style="padding: 0 16px; padding-top: 12px">
      <div class="banner error">
        <span>{{ errorMessage }}</span>
        <span class="spacer" />
        <button class="ghost" @click="store.dismissError()">知道了</button>
      </div>
    </div>

    <!-- First load -->
    <StateView v-if="phase === 'loading'" kind="loading" />

    <!-- Storage full -->
    <StateView v-else-if="phase === 'storage-full'" kind="storage-full" :message="errorMessage ?? undefined" />

    <!-- Project picker (empty / no project open) -->
    <main v-else-if="!showWorkspace" style="padding: 16px; overflow: auto">
      <div class="toolbar" style="margin-bottom: 16px">
        <h2 style="margin: 0">审阅项目</h2>
        <span class="spacer" />
        <label class="ghost" style="padding: 6px 12px; border-radius: 8px; cursor: pointer; border: 1px solid var(--border)">
          导入审阅包
          <input type="file" accept=".json,.mrvpkg,application/json" style="display: none" @change="onPickPackage" />
        </label>
        <button class="primary" @click="showNewProject = true">+ 新建项目</button>
      </div>
      <StateView v-if="projects.length === 0 && phase !== 'processing'" kind="empty" />
      <StateView v-else-if="phase === 'processing'" kind="processing" />
      <div v-else class="project-grid">
        <div
          v-for="p in projects"
          :key="p.id"
          class="project-card"
          @click="store.openProject(p.id)"
        >
          <strong>{{ p.name }}</strong>
          <span style="color: var(--text-dim); font-size: 12px">
            {{ p.opCount }} 条操作记录
          </span>
          <span style="color: var(--text-dim); font-size: 12px">
            更新于 {{ new Date(p.updatedAt).toLocaleString() }}
          </span>
          <div class="row-gap" style="margin-top: 6px" @click.stop>
            <button class="ghost" @click="store.openProject(p.id)">打开</button>
            <button class="danger ghost" @click="store.deleteProject(p.id)">删除</button>
          </div>
        </div>
      </div>
    </main>

    <!-- Workspace -->
    <div v-else class="workspace">
      <section class="main-col">
        <!-- Media stage -->
        <div v-if="!project?.media" class="panel">
          <h3>媒体</h3>
          <StateView kind="empty" />
          <div class="toolbar" style="justify-content: center">
            <label class="primary" style="padding: 6px 12px; border-radius: 8px; cursor: pointer">
              选择本机视频/音频
              <input type="file" accept="video/*,audio/*" style="display: none" @change="onPickFile" />
            </label>
          </div>
          <p style="color: var(--text-dim); text-align: center; font-size: 12px">
            媒体只保存在本机浏览器，不会上传。
          </p>
        </div>

        <StateView
          v-else-if="phase === 'media-error'"
          kind="media-error"
        >
          <template #action>
            <label class="primary" style="padding: 6px 12px; border-radius: 8px; cursor: pointer">
              重新选择同一文件
              <input type="file" accept="video/*,audio/*" style="display: none" @change="onPickFile" />
            </label>
          </template>
        </StateView>

        <template v-else>
          <div class="media-stage">
            <video
              v-if="isVideo"
              ref="mediaEl"
              :src="mediaUrl ?? undefined"
              controls
              @loadedmetadata="onLoadedMetadata"
              @timeupdate="onTimeUpdate"
            />
            <audio
              v-else
              ref="mediaEl"
              :src="mediaUrl ?? undefined"
              controls
              style="width: 100%"
              @loadedmetadata="onLoadedMetadata"
              @timeupdate="onTimeUpdate"
            />
          </div>

          <div class="toolbar">
            <span class="mono">{{ formatClock(playheadMicros) }}</span>
            <span class="spacer" />
            <button @click="markIn">
              标入点 <span v-if="markInStart" class="mono">({{ formatClock(markInStart) }})</span>
            </button>
            <button :disabled="!markInStart" @click="markOutAndCreate">标出点并批注</button>
            <button class="primary" @click="quickAnnotateAtPlayhead">+ 在此处批注</button>
          </div>

          <Timeline
            :duration-micros="project?.media?.durationMicros ?? null"
            :playhead-micros="playheadMicros"
            :annotations="visibleAnnotations"
            :active-id="activeAnnotationId"
            @seek="seekFraction"
            @select="(id) => { const a = project?.annotations[id]; if (a) jumpTo(a); }"
          />
        </template>
      </section>

      <aside class="side-col">
        <ConflictPanel :conflicts="conflicts" @keep="resolveKeep" @apply="resolveApply" />

        <ApprovalPanel
          :approvals="approvals"
          :active-approval-id="activeApproval?.id ?? null"
          :compare-selected-id="compareSnapshotId"
          :comparison="comparisonDiff"
          @approve="doApprove"
          @withdraw="doWithdraw"
          @select="(id) => store.setCompareSnapshot(id)"
          @export-redacted="(id) => store.exportRedactedPackage(id)"
        />

        <div class="panel">
          <h3>按状态筛选</h3>
          <div class="filters">
            <span
              v-for="s in ANNOTATION_STATUSES"
              :key="s"
              class="chip"
              :class="{ on: statusFilter.has(s) }"
              @click="store.toggleStatusFilter(s)"
            >
              <span class="status-dot" :class="`status-${s}`" />
              {{ s }}
            </span>
            <span
              class="chip"
              :class="{ on: statusFilter.size === 0 }"
              @click="store.clearStatusFilter()"
            >
              全部
            </span>
          </div>
        </div>

        <div class="panel" style="flex: 1; min-height: 0; display: flex; flex-direction: column">
          <h3>批注（{{ visibleAnnotations.length }}）</h3>
          <StateView
            v-if="visibleAnnotations.length === 0"
            kind="empty"
            style="padding: 24px"
          />
          <ul v-else class="ann-list">
            <li
              v-for="a in visibleAnnotations"
              :key="a.id"
              class="ann-item"
              :class="{ active: a.id === activeAnnotationId }"
              @click="jumpTo(a)"
            >
              <div class="row">
                <span class="status-dot" :class="`status-${a.status}`" @click.stop="cycleStatus(a)" />
                <span class="time mono">{{ formatClock(a.start) }} → {{ formatClock(a.end) }}</span>
                <span class="spacer" />
                <button class="ghost" style="padding: 2px 8px" @click.stop="editAnnotation(a)">编辑</button>
                <button class="ghost danger" style="padding: 2px 8px" @click.stop="store.deleteAnnotation(a.id)">删</button>
              </div>
              <div class="row" style="margin-top: 4px">
                <span style="color: var(--text-dim); font-size: 12px">{{ a.author }}</span>
                <span v-for="t in a.tags" :key="t" class="tag">{{ t }}</span>
              </div>
              <p v-if="a.body" class="body">{{ a.body }}</p>
            </li>
          </ul>
        </div>
      </aside>
    </div>

    <!-- New project modal -->
    <div v-if="showNewProject" class="modal-backdrop" @click.self="showNewProject = false">
      <div class="modal">
        <h3 style="margin: 0">新建审阅项目</h3>
        <div class="field">
          <label>项目名称</label>
          <input v-model="newProjectName" placeholder="如：现场样片复核 08-01" @keyup.enter="confirmNewProject" />
        </div>
        <div class="row-gap" style="justify-content: flex-end">
          <button class="ghost" @click="showNewProject = false">取消</button>
          <button class="primary" @click="confirmNewProject">创建</button>
        </div>
      </div>
    </div>

    <!-- Annotation editor modal -->
    <AnnotationEditor
      v-if="showEditor"
      :mode="editorMode"
      :start="editorStart"
      :end="editorEnd"
      :existing="editorExisting"
      @submit="onEditorSubmit"
      @cancel="showEditor = false"
    />

    <!-- Package import/export dialog -->
    <PackagePanel
      v-if="showPackagePanel"
      :pending="pendingPackage"
      :progress="importProgress"
      :error="packageError"
      :merge-result="lastMergeResult"
      @confirm="store.confirmImport()"
      @pause="store.pauseImport()"
      @resume="store.resumeImport()"
      @dismiss="closePackagePanel()"
    />
  </div>
</template>
