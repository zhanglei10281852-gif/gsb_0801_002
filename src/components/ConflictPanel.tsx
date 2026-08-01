/** 冲突面板：展示并发修改双方来源，由用户选择保留/合并。 */

import { useState } from 'react';
import { shortTabId } from '../lib/ids';
import { formatUs } from '../lib/time';
import type { Annotation, Conflict } from '../lib/types';
import type { ReviewSession } from '../state/session';
import { StatusBadge } from './common';

interface Props {
  session: ReviewSession;
  conflicts: Conflict[];
}

export function ConflictPanel({ session, conflicts }: Props) {
  if (conflicts.length === 0) {
    return (
      <p className="muted empty-hint">
        没有待处理的冲突。当两个窗口同时修改同一条批注时，会在这里列出双方版本，由你决定保留哪一份。
      </p>
    );
  }
  return (
    <ul className="conflict-list">
      {conflicts.map((c) => (
        <ConflictCard key={c.id} session={session} conflict={c} />
      ))}
    </ul>
  );
}

function ConflictCard({ session, conflict }: { session: ReviewSession; conflict: Conflict }) {
  const [merging, setMerging] = useState(false);
  const [mergeNote, setMergeNote] = useState(conflict.incoming.note);
  const [mergeStatus, setMergeStatus] = useState(conflict.incoming.status);

  const resolve = (choice: 'local' | 'incoming') =>
    void session.resolveConflict(conflict.id, { choice });

  const submitMerge = () => {
    const merged: Annotation = {
      ...conflict.incoming,
      note: mergeNote,
      status: mergeStatus,
    };
    void session.resolveConflict(conflict.id, { choice: 'merged', annotation: merged });
    setMerging(false);
  };

  return (
    <li className="conflict-card">
      <h4>批注 {conflict.annotationId} 存在并发修改</h4>
      <p className="muted">
        对方来自窗口 {shortTabId(conflict.incomingTabId)}（操作 #{conflict.incomingOpSeq}，
        {formatUs(conflict.createdAtUs).slice(0, 8)} 检测到）。两个版本都完整保留，选择其一或编辑后合并。
      </p>
      <div className="conflict-sides">
        <VersionView title="本窗口版本" ann={conflict.local} />
        <VersionView title="另一窗口版本" ann={conflict.incoming} />
      </div>
      {merging ? (
        <div className="merge-box">
          <label>
            合并后的备注
            <textarea value={mergeNote} onChange={(e) => setMergeNote(e.target.value)} rows={2} />
          </label>
          <label>
            合并后的状态
            <select
              value={mergeStatus}
              onChange={(e) => setMergeStatus(e.target.value as Annotation['status'])}
            >
              <option value="open">待处理</option>
              <option value="in-review">复核中</option>
              <option value="resolved">已解决</option>
            </select>
          </label>
          <div className="actions-row">
            <button className="btn btn-primary" onClick={submitMerge}>
              保存合并结果
            </button>
            <button className="btn" onClick={() => setMerging(false)}>
              取消
            </button>
          </div>
        </div>
      ) : (
        <div className="actions-row">
          <button className="btn" onClick={() => resolve('local')}>
            保留本窗口版本
          </button>
          <button className="btn" onClick={() => resolve('incoming')}>
            采用对方版本
          </button>
          <button className="btn" onClick={() => setMerging(true)}>
            编辑后合并
          </button>
        </div>
      )}
    </li>
  );
}

function VersionView({ title, ann }: { title: string; ann: Annotation }) {
  return (
    <div className="version-view">
      <strong>
        {title}
        {ann.deleted ? '（删除该批注）' : ''}
      </strong>
      <span>
        {formatUs(ann.startUs)} → {formatUs(ann.endUs)}
      </span>
      <span>
        {ann.author} · <StatusBadge status={ann.status} />
      </span>
      <span className="muted">{ann.note || '（无备注）'}</span>
    </div>
  );
}
