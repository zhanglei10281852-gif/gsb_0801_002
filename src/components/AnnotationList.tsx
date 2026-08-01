import { useMemo, useState } from 'react';
import { useStore, useStoreState } from '../store/context';
import { formatTimecode } from '../lib/time';
import { statusLabel } from './Timeline';
import type { Annotation, AnnotationStatus } from '../types';

const STATUS_OPTIONS: AnnotationStatus[] = ['open', 'in-progress', 'resolved', 'rejected'];
const FILTER_OPTIONS: (AnnotationStatus | 'all')[] = [
  'all',
  'open',
  'in-progress',
  'resolved',
  'rejected',
];

export function AnnotationList() {
  const store = useStore();
  const state = useStoreState();
  const project = state.project!;

  const [statusFilter, setStatusFilter] = useState<AnnotationStatus | 'all'>('all');
  const [tagFilter, setTagFilter] = useState<string>('');
  const [editingId, setEditingId] = useState<string | null>(null);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const a of project.annotations) for (const t of a.tags) set.add(t);
    return Array.from(set).sort();
  }, [project.annotations]);

  const filtered = useMemo(() => {
    return project.annotations.filter((a) => {
      if (statusFilter !== 'all' && a.status !== statusFilter) return false;
      if (tagFilter && !a.tags.includes(tagFilter)) return false;
      return true;
    });
  }, [project.annotations, statusFilter, tagFilter]);

  return (
    <div className="annotation-list">
      <div className="filter-bar">
        <div className="filter-chips">
          {FILTER_OPTIONS.map((s) => (
            <button
              key={s}
              className={`chip ${statusFilter === s ? 'is-active' : ''}`}
              onClick={() => setStatusFilter(s)}
            >
              {s === 'all' ? '全部' : statusLabel(s)}
            </button>
          ))}
        </div>
        {allTags.length > 0 && (
          <select
            className="text-input tag-select"
            value={tagFilter}
            onChange={(e) => setTagFilter(e.target.value)}
          >
            <option value="">所有标签</option>
            {allTags.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        )}
      </div>

      {filtered.length === 0 ? (
        <p className="muted small empty-hint">
          {project.annotations.length === 0
            ? '还没有批注。在播放器中定位时间点，使用左侧表单添加第一条。'
            : '当前筛选条件下没有批注。'}
        </p>
      ) : (
        <ul className="annotation-items">
          {filtered.map((a) => (
            <AnnotationItem
              key={a.id}
              annotation={a}
              isEditing={editingId === a.id}
              onStartEdit={() => setEditingId(a.id)}
              onCancelEdit={() => setEditingId(null)}
              onSaved={() => setEditingId(null)}
              onSeek={() => store.setPlaybackPosition(a.startUs)}
              onDelete={() => {
                if (window.confirm('删除这条批注？')) void store.deleteAnnotation(a.id);
              }}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function AnnotationItem({
  annotation,
  isEditing,
  onStartEdit,
  onCancelEdit,
  onSaved,
  onSeek,
  onDelete,
}: {
  annotation: Annotation;
  isEditing: boolean;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaved: () => void;
  onSeek: () => void;
  onDelete: () => void;
}) {
  const store = useStore();
  if (isEditing) {
    return (
      <li className="annotation-item is-editing">
        <AnnotationEditForm annotation={annotation} onSaved={onSaved} onCancel={onCancelEdit} />
      </li>
    );
  }

  return (
    <li className="annotation-item" data-status={annotation.status}>
      <div className="annotation-item-head">
        <button className="annotation-time" onClick={onSeek} title="跳回原片位置">
          {formatTimecode(annotation.startUs)} – {formatTimecode(annotation.endUs)}
        </button>
        <span className={`status-pill status-${annotation.status}`}>
          {statusLabel(annotation.status)}
        </span>
      </div>
      {annotation.note && <p className="annotation-note">{annotation.note}</p>}
      <div className="annotation-meta">
        <span className="muted small">作者：{annotation.author}</span>
        {annotation.tags.length > 0 && (
          <span className="tag-row">
            {annotation.tags.map((t) => (
              <span key={t} className="tag">
                {t}
              </span>
            ))}
          </span>
        )}
      </div>
      <div className="annotation-actions">
        <select
          className="text-input status-select"
          value={annotation.status}
          onChange={(e) =>
            void store.setAnnotationStatus(annotation.id, e.target.value as AnnotationStatus)
          }
        >
          {STATUS_OPTIONS.map((s) => (
            <option key={s} value={s}>
              {statusLabel(s)}
            </option>
          ))}
        </select>
        <button className="btn btn-ghost btn-sm" onClick={onStartEdit}>
          编辑
        </button>
        <button className="btn btn-ghost btn-sm btn-danger" onClick={onDelete}>
          删除
        </button>
      </div>
    </li>
  );
}

function AnnotationEditForm({
  annotation,
  onSaved,
  onCancel,
}: {
  annotation: Annotation;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const store = useStore();
  const [note, setNote] = useState(annotation.note);
  const [author, setAuthor] = useState(annotation.author);
  const [tags, setTags] = useState(annotation.tags.join(', '));
  const [status, setStatus] = useState<AnnotationStatus>(annotation.status);

  async function handleSave() {
    await store.updateAnnotation(annotation.id, {
      note: note.trim(),
      author: author.trim() || '匿名',
      tags: tags.split(/[,，\s]+/).filter(Boolean),
      status,
    });
    onSaved();
  }

  return (
    <div className="edit-form">
      <label>
        作者
        <input className="text-input" value={author} onChange={(e) => setAuthor(e.target.value)} />
      </label>
      <label>
        标签
        <input className="text-input" value={tags} onChange={(e) => setTags(e.target.value)} />
      </label>
      <label>
        状态
        <select
          className="text-input"
          value={status}
          onChange={(e) => setStatus(e.target.value as AnnotationStatus)}
        >
          {STATUS_OPTIONS.map((s) => (
            <option key={s} value={s}>
              {statusLabel(s)}
            </option>
          ))}
        </select>
      </label>
      <label>
        备注
        <textarea
          className="text-input"
          rows={2}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      <div className="edit-actions">
        <button className="btn btn-primary btn-sm" onClick={handleSave}>
          保存
        </button>
        <button className="btn btn-ghost btn-sm" onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}
