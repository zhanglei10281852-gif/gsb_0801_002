import { useState } from 'react';
import { useStore } from '../store/context';

/** 导出审阅包对话框：计算媒体指纹并下载（不含媒体本体） */
export function ExportDialog({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const [progress, setProgress] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function handleExport() {
    setBusy(true);
    setError(null);
    try {
      await store.downloadCurrentPackage((ratio) => setProgress(ratio));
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
          <h2>导出审阅包</h2>
        </header>
        <div className="modal-body">
          <p className="muted">
            将导出一个 <code>.mrpack.json</code> 文件，包含：
          </p>
          <ul className="muted small">
            <li>项目元数据（名称、类型、时长）</li>
            <li>媒体指纹（SHA-256、大小、文件名），<strong>不包含媒体本体</strong></li>
            <li>完整操作记录（所有事件与向量时钟）</li>
            <li>包校验和，导入时会校验完整性</li>
          </ul>
          <p className="muted small">
            交接时请将此包发给另一台机器，并确保对方拥有同一个媒体文件。
          </p>

          {busy && (
            <div className="import-progress">
              <div className="progress-row">
                <span>正在计算媒体指纹…</span>
                <span className="muted small">{Math.round(progress * 100)}%</span>
              </div>
              <div className="progress-bar">
                <div className="progress-fill" style={{ width: `${Math.round(progress * 100)}%` }} />
              </div>
            </div>
          )}
          {error && <p className="form-error">{error}</p>}
          {done && <p className="success-text">✓ 审阅包已下载。</p>}
        </div>
        <footer className="modal-footer">
          {!busy && (
            <button className="btn btn-primary" onClick={handleExport}>
              计算指纹并下载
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
