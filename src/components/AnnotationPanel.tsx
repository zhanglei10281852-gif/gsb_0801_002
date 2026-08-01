/** 批注面板：状态筛选、列表、新建/编辑表单。 */

import { useMemo, useState } from 'react';
import {
  addUs,
  clampUs,
  cmpUs,
  formatUs,
  parseTimecode,
  secondsToUs,
  ZERO_US,
  type Micros,
} from '../lib/time';
import type { Annotation, AnnotationStatus } from '../lib/types';
import { ANNOTATION_STATUSES } from '../lib/types';
import type { AnnotationDraft, ReviewSession } from '../state/session';
import { StatusBadge, STATUS_LABEL } from './common';

interface PanelProps {
  session: ReviewSession;
  annotations: Annotation[];
  currentUs: Micros;
  durationUs: Micros;
  selectedId: string | null;
  onJump: (ann: Annotation) => void;
}

type Filter = 'all' | AnnotationStatus;

export function AnnotationPanel({
  session,
  annotations,
  currentUs,
  durationUs,
  selectedId,
  onJump,
}: PanelProps) {
  const [filter, setFilter] = useState<Filter>('all');
  const [editing, setEditing] = useState<Annotation | 'new' | null>(null);

  const filtered = useMemo(
    () => (filter === 'all' ? annotations : annotations.filter((a) => a.status === filter)),
    [annotations, filter],
  );

  return (
    <div className="annotation-panel">
      <div className="filter-row" role="tablist" aria-label="按状态筛选">
        {(['all', ...ANNOTATION_STATUSES] as Filter[]).map((f) => (
          <button
            key={f}
            className={filter === f ? 'chip chip-active' : 'chip'}
            onClick={() => setFilter(f)}
          >
            {f === 'all' ? '全部' : STATUS_LABEL[f]}
          </button>
        ))}
      </div>

      <button
        className="btn btn-primary btn-block"
        onClick={() => setEditing('new')}
        disabled={editing !== null}
      >
        在当前位置添加批注（{formatUs(currentUs)}）
      </button>

      {editing !== null && (
        <AnnotationEditor
          key={editing === 'new' ? 'new' : editing.id}
          initial={editing === 'new' ? null : editing}
          currentUs={currentUs}
          durationUs={durationUs}
          onCancel={() => setEditing(null)}
          onSave={(draft) => {
            void session.putAnnotation(draft);
            setEditing(null);
          }}
        />
      )}

      {filtered.length === 0 ? (
        <p className="muted empty-hint">
          {annotations.length === 0
            ? '这个项目还没有批注。播放媒体，在需要的位置点击上方按钮即可添加。'
            : '当前筛选状态下没有批注。'}
        </p>
      ) : (
        <ul className="ann-list">
          {filtered.map((ann) => (
            <li
              key={ann.id}
              className={`ann-item ${ann.id === selectedId ? 'ann-item-selected' : ''}`}
            >
              <button className="ann-jump" onClick={() => onJump(ann)}>
                <span className="ann-time">
                  {formatUs(ann.startUs)} → {formatUs(ann.endUs)}
                </span>
                <span className="ann-note">{ann.note || '（无备注）'}</span>
                <span className="ann-meta muted">
                  {ann.author} · {ann.tags.map((t) => `#${t}`).join(' ')}
                </span>
                <StatusBadge status={ann.status} />
              </button>
              <div className="ann-actions">
                <button className="btn btn-small" onClick={() => setEditing(ann)}>
                  编辑
                </button>
                <button
                  className="btn btn-small btn-danger"
                  onClick={() => void session.deleteAnnotation(ann.id)}
                >
                  删除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface EditorProps {
  initial: Annotation | null;
  currentUs: Micros;
  durationUs: Micros;
  onCancel: () => void;
  onSave: (draft: AnnotationDraft) => void;
}

const AUTHOR_KEY = 'frd.author';

function AnnotationEditor({ initial, currentUs, durationUs, onCancel, onSave }: EditorProps) {
  const defaultEnd = clampUs(addUs(currentUs, secondsToUs(2)), ZERO_US, durationUs);
  const [startText, setStartText] = useState(formatUs(initial?.startUs ?? currentUs));
  const [endText, setEndText] = useState(formatUs(initial?.endUs ?? defaultEnd));
  const [author, setAuthor] = useState(
    initial?.author ?? localStorage.getItem(AUTHOR_KEY) ?? '',
  );
  const [status, setStatus] = useState<AnnotationStatus>(initial?.status ?? 'open');
  const [tags, setTags] = useState(initial?.tags.join(', ') ?? '');
  const [note, setNote] = useState(initial?.note ?? '');
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    try {
      const startUs = parseTimecode(startText);
      const endUs = parseTimecode(endText);
      if (cmpUs(startUs, endUs) >= 0) throw new Error('结束时间必须晚于开始时间');
      if (cmpUs(endUs, durationUs) > 0) throw new Error('区间超出媒体时长');
      if (!author.trim()) throw new Error('请填写作者');
      localStorage.setItem(AUTHOR_KEY, author.trim());
      onSave({
        id: initial?.id,
        startUs,
        endUs,
        author: author.trim(),
        status,
        tags: tags
          .split(/[,，]/)
          .map((t) => t.trim())
          .filter(Boolean),
        note: note.trim(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <form
      className="editor"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <h3>{initial ? '编辑批注' : '新建批注'}</h3>
      <div className="editor-grid">
        <label>
          开始（hh:mm:ss.ffffff）
          <input value={startText} onChange={(e) => setStartText(e.target.value)} />
        </label>
        <label>
          结束
          <input value={endText} onChange={(e) => setEndText(e.target.value)} />
        </label>
        <label>
          作者
          <input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="姓名" />
        </label>
        <label>
          状态
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as AnnotationStatus)}
          >
            {ANNOTATION_STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
        <label className="editor-wide">
          标签（逗号分隔）
          <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="穿帮, 音画不同步" />
        </label>
        <label className="editor-wide">
          备注
          <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} />
        </label>
      </div>
      {error && <p className="error-text">{error}</p>}
      <div className="actions-row">
        <button type="submit" className="btn btn-primary">
          保存
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          取消
        </button>
      </div>
    </form>
  );
}
