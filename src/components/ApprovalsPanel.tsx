/** 审批面板：冻结快照、撤回、与当前状态的版本比较（微秒定位，可跳回时间线）。 */

import { useState } from 'react';
import { diffAnnotations, summarizeDiff, type DiffEntry } from '../lib/diff';
import { formatUs } from '../lib/time';
import type { Annotation, Approval } from '../lib/types';
import type { ReviewSession } from '../state/session';
import { serializePackage } from '../transfer/package';

interface Props {
  session: ReviewSession;
  approvals: Approval[];
  current: Annotation[];
  onJump: (ann: Annotation) => void;
}

const APPROVER_KEY = 'frd.approver';

export function ApprovalsPanel({ session, approvals, current, onJump }: Props) {
  const [creating, setCreating] = useState(false);
  const [label, setLabel] = useState('');
  const [approver, setApprover] = useState(localStorage.getItem(APPROVER_KEY) ?? '');
  const [note, setNote] = useState('');
  const [compareId, setCompareId] = useState<string | null>(null);

  const submit = () => {
    if (!label.trim() || !approver.trim()) return;
    localStorage.setItem(APPROVER_KEY, approver.trim());
    void session.createApproval({
      label: label.trim(),
      approver: approver.trim(),
      note: note.trim(),
    });
    setCreating(false);
    setLabel('');
    setNote('');
  };

  const comparing = approvals.find((a) => a.id === compareId) ?? null;

  const derivePackage = async (a: Approval) => {
    const pkg = await session.deriveSanitizedPackage(a.id);
    const blob = new Blob([serializePackage(pkg)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${a.label}.sanitized.reviewpack.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="approvals-panel">
      <button
        className="btn btn-primary btn-block"
        onClick={() => setCreating(true)}
        disabled={creating}
      >
        冻结当前状态为审批快照（{current.length} 条批注）
      </button>

      {creating && (
        <form
          className="editor"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <h3>新建审批快照</h3>
          <div className="editor-grid">
            <label>
              名称
              <input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="如：一审通过 v1"
              />
            </label>
            <label>
              审批人
              <input value={approver} onChange={(e) => setApprover(e.target.value)} />
            </label>
            <label className="editor-wide">
              备注
              <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} />
            </label>
          </div>
          <p className="muted">
            冻结后快照内容不可回写；之后的修改只形成新修订，可随时与快照比较。
          </p>
          <div className="actions-row">
            <button type="submit" className="btn btn-primary">
              冻结
            </button>
            <button type="button" className="btn" onClick={() => setCreating(false)}>
              取消
            </button>
          </div>
        </form>
      )}

      {approvals.length === 0 ? (
        <p className="muted empty-hint">
          还没有审批快照。复核负责人确认某一版批注后，可把它冻结为可追溯的审批基准。
        </p>
      ) : (
        <ul className="approval-list">
          {approvals.map((a) => (
            <li key={a.id} className={`approval-card ${a.status === 'withdrawn' ? 'approval-withdrawn' : ''}`}>
              <div className="approval-head">
                <strong>{a.label}</strong>
                <span className={`badge ${a.status === 'active' ? 'badge-resolved' : 'badge-open'}`}>
                  {a.status === 'active' ? '已批准' : '已撤回'}
                </span>
              </div>
              <p className="muted">
                {a.approver} · 冻结于{' '}
                {new Date(Number(BigInt(a.createdAtUs) / 1000n)).toLocaleString()} · 批注{' '}
                {a.annotations.length} 条 · 冻结点 op #{a.headSeq}
                {a.status === 'withdrawn' && a.withdrawnBy
                  ? ` · 由 ${a.withdrawnBy} 撤回`
                  : ''}
              </p>
              {a.note && <p className="muted">{a.note}</p>}
              <div className="actions-row">
                <button
                  className="btn btn-small"
                  onClick={() => setCompareId(compareId === a.id ? null : a.id)}
                >
                  {compareId === a.id ? '收起比较' : '与当前比较'}
                </button>
                <button
                  className="btn btn-small"
                  title="导出脱敏审阅包：不含媒体与作者信息，外部反馈可接回原项目谱系"
                  onClick={() => void derivePackage(a)}
                >
                  派生脱敏包
                </button>
                {a.status === 'active' && (
                  <button
                    className="btn btn-small btn-danger"
                    onClick={() => {
                      if (window.confirm(`撤回审批「${a.label}」？快照内容保留，撤回操作可追溯。`)) {
                        void session.withdrawApproval(a.id);
                      }
                    }}
                  >
                    撤回审批
                  </button>
                )}
              </div>
              {comparing?.id === a.id && (
                <CompareView base={a.annotations} current={current} onJump={onJump} />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function CompareView({
  base,
  current,
  onJump,
}: {
  base: Annotation[];
  current: Annotation[];
  onJump: (ann: Annotation) => void;
}) {
  const entries = diffAnnotations(base, current);
  const summary = summarizeDiff(entries);
  if (entries.length === 0) {
    return <p className="muted empty-hint">当前状态与该快照完全一致。</p>;
  }
  return (
    <div className="compare-view">
      <p className="muted">
        与当前状态的差异：新增 {summary.added} · 修改 {summary.modified} · 删除 {summary.removed}
      </p>
      <ul className="diff-list">
        {entries.map((e) => (
          <DiffRow key={e.annotationId} entry={e} onJump={onJump} />
        ))}
      </ul>
    </div>
  );
}

const KIND_LABEL = { added: '新增', removed: '删除', modified: '修改' } as const;
const FIELD_LABEL = {
  range: '区间',
  status: '状态',
  tags: '标签',
  note: '备注',
  author: '作者',
} as const;

function DiffRow({ entry, onJump }: { entry: DiffEntry; onJump: (ann: Annotation) => void }) {
  const ann = entry.target ?? entry.base!;
  return (
    <li className={`diff-row diff-${entry.kind}`}>
      <div className="diff-head">
        <span className="badge">{KIND_LABEL[entry.kind]}</span>
        <button className="diff-jump" onClick={() => onJump(ann)}>
          {formatUs(ann.startUs)} → {formatUs(ann.endUs)}
        </button>
        <span className="muted">{entry.annotationId}</span>
      </div>
      {entry.changes.length > 0 && (
        <ul className="diff-fields">
          {entry.changes.map((c) => (
            <li key={c.field}>
              {FIELD_LABEL[c.field]}：
              {c.field === 'range' ? (
                <>
                  <code>{c.from}</code> → <code>{c.to}</code>（微秒）
                </>
              ) : (
                <>
                  {c.from || '（空）'} → {c.to || '（空）'}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
