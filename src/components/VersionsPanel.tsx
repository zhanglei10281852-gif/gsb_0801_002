import { useState } from 'react';
import { useStore, useStoreState } from '../store/context';
import { formatTimecode } from '../lib/time';
import type { VersionDiff } from '../types';
import { RedactedExportDialog } from './RedactedExportDialog';

/** 版本面板：审批快照、撤回、版本比较、脱敏导出 */
export function VersionsPanel() {
  const store = useStore();
  const state = useStoreState();
  const snapshots = state.snapshots;
  const current = state.currentSnapshot;

  const [approving, setApproving] = useState(false);
  const [name, setName] = useState('');
  const [approver, setApprover] = useState('');
  const [note, setNote] = useState('');
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null);
  const [withdrawReason, setWithdrawReason] = useState('');
  const [redactingId, setRedactingId] = useState<string | null>(null);

  async function handleApprove() {
    try {
      await store.approveSnapshot({ name, approver, note });
      setApproving(false);
      setName('');
      setApprover('');
      setNote('');
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleWithdraw(snapshotId: string) {
    await store.withdrawSnapshot(snapshotId, withdrawReason);
    setWithdrawingId(null);
    setWithdrawReason('');
  }

  if (snapshots.length === 0 && !approving) {
    return (
      <div className="versions-panel card">
        <h3>审批版本</h3>
        <p className="muted small">尚无审批快照。冻结当前状态后，后续修改将形成新修订，已批准内容不可回写。</p>
        <button className="btn btn-primary btn-block" onClick={() => setApproving(true)}>
          冻结为审批快照
        </button>
      </div>
    );
  }

  return (
    <div className="versions-panel card">
      <div className="section-head">
        <h3>审批版本</h3>
        {!approving && (
          <button className="btn btn-secondary btn-sm" onClick={() => setApproving(true)}>
            新建快照
          </button>
        )}
      </div>

      {current && (
        <div className="current-snapshot">
          <span className="badge badge-ok">当前已批准</span>
          <strong>{current.name}</strong>
          <span className="muted small">
            {' '}· {current.approver} · {new Date(current.approvedAt).toLocaleString()}
          </span>
          <button
            className="btn btn-ghost btn-sm btn-danger"
            onClick={() => setWithdrawingId(current.snapshotId)}
          >
            撤回
          </button>
        </div>
      )}

      <ul className="snapshot-list">
        {[...snapshots].reverse().map((s) => (
          <li key={s.snapshotId} className={`snapshot-item ${s.withdrawn ? 'is-withdrawn' : ''}`}>
            <div className="snapshot-head">
              <span className="snapshot-name">{s.name}</span>
              {s.withdrawn ? (
                <span className="badge badge-warn">已撤回</span>
              ) : current?.snapshotId === s.snapshotId ? (
                <span className="badge badge-ok">已批准</span>
              ) : (
                <span className="badge badge-muted">历史</span>
              )}
            </div>
            <p className="muted small">
              {s.approver} · {new Date(s.approvedAt).toLocaleString()}
            </p>
            {s.note && <p className="snapshot-note">{s.note}</p>}
            {s.withdrawn && s.withdrawnReason && (
              <p className="muted small">撤回原因：{s.withdrawnReason}</p>
            )}
            <div className="snapshot-actions">
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => store.compareWithSnapshot(s.snapshotId)}
              >
                与当前比较
              </button>
              {!s.withdrawn && (
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => setRedactingId(s.snapshotId)}
                  title="派生不含媒体本体与内部作者的脱敏包，供外部审阅"
                >
                  导出脱敏包
                </button>
              )}
              {!s.withdrawn && current?.snapshotId !== s.snapshotId && (
                <button
                  className="btn btn-ghost btn-sm btn-danger"
                  onClick={() => setWithdrawingId(s.snapshotId)}
                >
                  撤回
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>

      {approving && (
        <div className="approve-form">
          <input
            className="text-input"
            placeholder="快照名称（如：一审通过）"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <input
            className="text-input"
            placeholder="审批人"
            value={approver}
            onChange={(e) => setApprover(e.target.value)}
          />
          <textarea
            className="text-input"
            placeholder="审批备注（可选）"
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="edit-actions">
            <button className="btn btn-primary btn-sm" onClick={handleApprove}>
              确认冻结
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => setApproving(false)}>
              取消
            </button>
          </div>
        </div>
      )}

      {withdrawingId && (
        <div className="withdraw-form">
          <p className="muted small">撤回后该快照标记为已撤回，但记录保留可追溯。</p>
          <input
            className="text-input"
            placeholder="撤回原因"
            value={withdrawReason}
            onChange={(e) => setWithdrawReason(e.target.value)}
          />
          <div className="edit-actions">
            <button
              className="btn btn-danger btn-sm"
              onClick={() => handleWithdraw(withdrawingId)}
            >
              确认撤回
            </button>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setWithdrawingId(null);
                setWithdrawReason('');
              }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {state.versionDiff && (
        <VersionDiffView
          diff={state.versionDiff}
          onClose={() => store.clearComparison()}
          onSeek={(us) => store.setPlaybackPosition(us)}
        />
      )}

      {redactingId && (
        <RedactedExportDialog
          snapshotId={redactingId}
          onClose={() => setRedactingId(null)}
        />
      )}
    </div>
  );
}

function VersionDiffView({
  diff,
  onClose,
  onSeek,
}: {
  diff: VersionDiff;
  onClose: () => void;
  onSeek: (us: string) => void;
}) {
  const total = diff.added.length + diff.removed.length + diff.modified.length;
  return (
    <div className="version-diff">
      <div className="diff-head">
        <h4>
          与「{diff.fromLabel}」比较：{total} 处差异
        </h4>
        <button className="btn btn-ghost btn-sm" onClick={onClose}>
          关闭
        </button>
      </div>
      {diff.added.length > 0 && (
        <DiffSection title="新增" variant="added" items={diff.added.map((a) => ({
          id: a.id,
          startUs: a.startUs,
          endUs: a.endUs,
          author: a.author,
          note: a.note,
          onSeek,
        }))} />
      )}
      {diff.modified.length > 0 && (
        <div className="diff-section">
          <h5 className="diff-modified">修改（{diff.modified.length}）</h5>
          <ul className="diff-items">
            {diff.modified.map((m) => (
              <li key={m.annotationId} className="diff-item diff-modified-item">
                <button
                  className="annotation-time"
                  onClick={() => m.after && onSeek(m.after.startUs)}
                >
                  {m.after
                    ? `${formatTimecode(m.after.startUs)} – ${formatTimecode(m.after.endUs)}`
                    : m.before
                      ? `${formatTimecode(m.before.startUs)} – ${formatTimecode(m.before.endUs)}`
                      : ''}
                </button>
                <span className="muted small">{m.changedFields.join('、')}</span>
                {m.before?.note !== m.after?.note && (
                  <p className="diff-note-change">
                    <del className="muted">{m.before?.note || '（空）'}</del>
                    <br />
                    <span>{m.after?.note || '（空）'}</span>
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {diff.removed.length > 0 && (
        <DiffSection title="删除" variant="removed" items={diff.removed.map((a) => ({
          id: a.id,
          startUs: a.startUs,
          endUs: a.endUs,
          author: a.author,
          note: a.note,
          onSeek,
        }))} />
      )}
      {total === 0 && <p className="muted small">当前修订与该快照无差异。</p>}
    </div>
  );
}

function DiffSection({
  title,
  variant,
  items,
}: {
  title: string;
  variant: 'added' | 'removed';
  items: { id: string; startUs: string; endUs: string; author: string; note: string; onSeek: (us: string) => void }[];
}) {
  return (
    <div className="diff-section">
      <h5 className={variant === 'added' ? 'diff-added' : 'diff-removed'}>
        {title}（{items.length}）
      </h5>
      <ul className="diff-items">
        {items.map((a) => (
          <li key={a.id} className={`diff-item diff-${variant}-item`}>
            <button className="annotation-time" onClick={() => a.onSeek(a.startUs)}>
              {formatTimecode(a.startUs)} – {formatTimecode(a.endUs)}
            </button>
            <span className="muted small">{a.author}</span>
            {a.note && <p className="small">{a.note}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}
