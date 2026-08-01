import { useState } from 'react';
import { useStore, useStoreState } from '../store/context';

/**
 * 脱敏审阅包导出对话框。
 * 从指定审批快照派生：不含媒体本体、不含内部作者真实身份，
 * 保留批注 ID 与微秒定位，供外部审阅人围绕同一时间线给出意见。
 */
export function RedactedExportDialog({
  snapshotId,
  onClose,
}: {
  snapshotId: string;
  onClose: () => void;
}) {
  const store = useStore();
  const state = useStoreState();
  const snapshot = state.snapshots.find((s) => s.snapshotId === snapshotId);
  const [progress, setProgress] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function handleExport() {
    setBusy(true);
    setError(null);
    try {
      await store.downloadRedactedPackage(snapshotId, (ratio) => setProgress(ratio));
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true">
      <div className="modal">
        <header className="modal-header">
          <h2>导出脱敏审阅包</h2>
        </header>
        <div className="modal-body">
          {snapshot && (
            <p className="muted">
              将从审批快照「<strong>{snapshot.name}</strong>」派生一个脱敏包。
            </p>
          )}
          <p className="muted">
            导出的 <code>.mrpack.json</code> 文件将：
          </p>
          <ul className="muted small">
            <li>
              <strong>不包含媒体本体</strong>，仅保留 SHA-256 指纹用于验证来源
            </li>
            <li>
              <strong>不包含内部作者真实姓名</strong>，作者替换为「审阅人 A/B/C…」别名
            </li>
            <li>保留批注 ID、微秒级时间区间、标签、状态和备注，便于外部人员围绕同一时间线给意见</li>
            <li>保留与审批快照的可验证来源关系，反馈导回时可重新接到原项目谱系</li>
            <li>包级校验和保证完整性，篡改即被拒绝</li>
          </ul>
          <p className="muted small">
            外部审阅人导入此包后将得到一个独立的审阅项目，可添加自己的批注；其反馈导出后可由你导回原项目。
          </p>

          {busy && (
            <div className="import-progress">
              <div className="progress-row">
                <span>正在计算媒体指纹并生成脱敏包…</span>
                <span className="muted small">{Math.round(progress * 100)}%</span>
              </div>
              <div className="progress-bar">
                <div className="progress-fill" style={{ width: `${Math.round(progress * 100)}%` }} />
              </div>
            </div>
          )}
          {error && <p className="form-error">{error}</p>}
          {done && (
            <p className="success-text">
              ✓ 脱敏审阅包已下载。可将其交给外部审阅人（媒体源文件需另行提供）。
            </p>
          )}
        </div>
        <footer className="modal-footer">
          {!busy && !done && (
            <button className="btn btn-primary" onClick={handleExport}>
              生成并下载脱敏包
            </button>
          )}
          <button className="btn btn-ghost" onClick={onClose} disabled={busy}>
            {done ? '关闭' : '取消'}
          </button>
        </footer>
      </div>
    </div>
  );
}
