import { useMemo, useState } from 'react';
import type { ProjectRepository } from '../services/ProjectRepository';
import type { SnapshotRecord } from '../state/projectReducer';
import { formatMicroseconds } from '../model/time';
import { downloadPackage } from '../services/reviewPackageService';

interface ApprovalPanelProps {
  repository: ProjectRepository;
  snapshots: SnapshotRecord[];
  selectedId: string | null;
  onSelect(id: string | null): void;
  onChanged(): void;
}

export function ApprovalPanel({ repository, snapshots, selectedId, onSelect, onChanged }: ApprovalPanelProps) {
  const [label, setLabel] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = snapshots.filter((snapshot) => !snapshot.withdrawn);
  const withdrawn = snapshots.filter((snapshot) => snapshot.withdrawn);
  const selected = useMemo(
    () => snapshots.find((snapshot) => snapshot.snapshot.snapshotId === selectedId) ?? null,
    [selectedId, snapshots]
  );
  const comparison = selected ? repository.compareWithSnapshot(selected.snapshot.snapshotId) : null;

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      const id = await repository.approveSnapshot(label);
      onSelect(id);
      setLabel('');
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async (snapshotId: string) => {
    setBusy(true);
    setError(null);
    try {
      await repository.withdrawApproval(snapshotId, reason);
      setReason('');
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const exportRedacted = async (snapshotId: string) => {
    setBusy(true);
    setError(null);
    try {
      const media = await repository.getMedia();
      let fingerprintValue = `redacted-${snapshotId}`;
      if (media?.blob) {
        const { computeSha256 } = await import('../media/fingerprint');
        fingerprintValue = await computeSha256(media.blob);
      } else if (media?.handle) {
        const { resolveStoredMedia } = await import('../media/mediaService');
        const resolved = await resolveStoredMedia(media);
        if (resolved.permissionState === 'ready') {
          const response = await fetch(resolved.url);
          const blob = await response.blob();
          const { computeSha256 } = await import('../media/fingerprint');
          fingerprintValue = await computeSha256(blob);
          resolved.revoke();
        }
      }
      const reviewPackage = repository.exportRedactedPackage(snapshotId, {
        algorithm: 'sha-256',
        value: fingerprintValue
      });
      downloadPackage(reviewPackage);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel">
      <h3>审批快照与版本比较</h3>
      <p className="project-meta">
        已批准的快照是不可变的审阅状态；之后的修改只会形成新修订，不会回写已批准内容。
      </p>
      <div className="form-grid">
        <div className="field">
          <label>快照名称</label>
          <input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="例如：导演初审 / 客户确认版" />
        </div>
        <button className="primary" type="button" disabled={busy} onClick={approve}>
          {busy ? '处理中…' : '冻结当前状态为审批快照'}
        </button>
      </div>
      {error && <div className="error-banner">{error}</div>}
      <div className="snapshot-list">
        {active.map((snapshot) => (
          <div
            key={snapshot.snapshot.snapshotId}
            className={`snapshot-item ${selectedId === snapshot.snapshot.snapshotId ? 'selected' : ''}`}
            role="button"
            tabIndex={0}
            onClick={() => onSelect(snapshot.snapshot.snapshotId)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') onSelect(snapshot.snapshot.snapshotId);
            }}
          >
            <strong>{snapshot.snapshot.label}</strong>
            <span>{snapshot.snapshot.approvedBy} · {new Date(snapshot.snapshot.approvedAt).toLocaleString()}</span>
            <span>位置：{formatMicroseconds(snapshot.snapshot.position)}</span>
            <span>{Object.keys(snapshot.snapshot.annotationStates).length} 条批注</span>
            <button
              type="button"
              disabled={busy || repository.isExternalRedactedProject()}
              onClick={(event) => {
                event.stopPropagation();
                void exportRedacted(snapshot.snapshot.snapshotId);
              }}
            >
              导出脱敏外部包
            </button>
          </div>
        ))}
        {active.length === 0 && <p className="project-meta">暂无有效审批快照。</p>}
      </div>
      {withdrawn.length > 0 && (
        <details>
          <summary>已撤回快照（{withdrawn.length}）</summary>
          {withdrawn.map((snapshot) => (
            <div className="snapshot-item withdrawn" key={snapshot.snapshot.snapshotId}>
              <strong>{snapshot.snapshot.label}</strong>
              <span>撤回原因：{snapshot.withdrawReason}</span>
              <div className="controls">
                <input value={reason} onChange={(event) => setReason(event.target.value)} placeholder="撤回原因" />
                <button type="button" disabled={busy} onClick={() => withdraw(snapshot.snapshot.snapshotId)}>重新撤回记录</button>
              </div>
            </div>
          ))}
        </details>
      )}
      {selected && comparison && (
        <div className="diff-panel">
          <h4>与快照 {selected.snapshot.label} 的差异</h4>
          {comparison.diffs.length === 0 ? (
            <p>当前版本与已批准快照一致。</p>
          ) : (
            <div className="diff-list">
              {comparison.diffs.map((diff) => (
                <div key={diff.annotationId} className={`diff-item diff-${diff.kind}`}>
                  <strong>{diff.kind === 'added' ? '新增' : diff.kind === 'removed' ? '删除' : '修改'}：{diff.annotationId.split('_').slice(-1)[0]}</strong>
                  {diff.fields && <span>字段：{diff.fields.join(', ')}</span>}
                  {diff.after && <span>当前：{diff.after.author} · {diff.after.status} · {diff.after.body || '（无说明）'}</span>}
                  {diff.before && <span>快照：{diff.before.author} · {diff.before.status} · {diff.before.body || '（无说明）'}</span>}
                </div>
              ))}
            </div>
          )}
          <div className="controls">
            <button type="button" disabled={busy || selected.withdrawn} onClick={() => withdraw(selected.snapshot.snapshotId)}>
              撤回此审批
            </button>
            <input value={reason} onChange={(event) => setReason(event.target.value)} placeholder="撤回原因" />
          </div>
        </div>
      )}
    </section>
  );
}
