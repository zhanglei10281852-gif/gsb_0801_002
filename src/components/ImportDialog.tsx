import { useRef, useState } from 'react';
import { useStore, useStoreState } from '../store/context';
import { PackageValidationError } from '../transport/package';
import { ConflictResolver } from './ConflictResolver';

/**
 * 审阅包导入对话框。
 * 负责：选择文件 -> 校验 -> 展示来源与指纹 -> 开始合并 -> 进度/暂停 -> 冲突处理。
 */
export function ImportDialog({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const state = useStoreState();
  const session = state.importSession;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);

  async function handleFile(file: File) {
    setParseError(null);
    try {
      const { pkg, summary } = await store.inspectPackageFile(file);
      await store.startImport(pkg, summary);
    } catch (err) {
      if (err instanceof PackageValidationError) {
        setParseError(err.message);
      } else {
        setParseError(err instanceof Error ? err.message : String(err));
      }
    }
  }

  async function handleProvideMedia(file: File) {
    setMediaError(null);
    const result = await store.provideImportMedia(file);
    if (result === 'mismatch') {
      setMediaError('所选文件的媒体指纹与包内记录不一致，请确认选择了同一个源文件。');
    }
  }

  if (!session) {
    return (
      <div className="modal-backdrop" role="dialog" aria-modal="true">
        <div className="modal">
          <header className="modal-header">
            <h2>导入审阅包</h2>
          </header>
          <div className="modal-body">
            <p className="muted">
              审阅包（<code>.mrpack.json</code>）包含项目元数据与媒体指纹，但
              <strong>不包含媒体本体</strong>。完整包含操作记录；脱敏包含快照批注但作者已匿名。导入后可能需要重新选择对应的本地媒体文件。
            </p>
            <label className="btn btn-primary btn-block">
              选择审阅包文件
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.mrpack.json,application/json"
                className="hidden-file-input"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleFile(f);
                  e.currentTarget.value = '';
                }}
              />
            </label>
            {parseError && <p className="form-error">{parseError}</p>}
          </div>
          <footer className="modal-footer">
            <button className="btn btn-ghost" onClick={onClose}>
              关闭
            </button>
          </footer>
        </div>
      </div>
    );
  }

  const pct =
    session.totalEvents > 0
      ? Math.round((session.appliedEvents / session.totalEvents) * 100)
      : 0;

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true">
      <div className="modal modal-lg">
        <header className="modal-header">
          <h2>导入审阅包</h2>
        </header>

        <div className="modal-body">
          {session.isExternalFeedback && (
            <section className="import-feedback-banner card-inner">
              <h3>外部反馈</h3>
              <p className="muted small">
                该包被识别为基于审批快照
                {session.feedbackBaseSnapshotId ? (
                  <code> {session.feedbackBaseSnapshotId.slice(0, 8)}</code>
                ) : null}{' '}
                的外部反馈。系统将只合并外部审阅人新增/修改的批注，
                <strong>不会改动已批准快照</strong>。
              </p>
            </section>
          )}

          {session.packageKind === 'redacted' && (
            <section className="import-redacted-notice card-inner">
              <h3>脱敏审阅包</h3>
              <p className="muted small">
                这是一个从审批快照派生的脱敏包，<strong>不含媒体本体</strong>，
                内部作者已匿名化。导入后将创建一个独立的外部审阅项目，你可以链接自己持有的媒体副本并添加批注。
              </p>
            </section>
          )}

          <section className="import-source card-inner">
            <h3>包来源</h3>
            <dl className="source-grid">
              <dt>项目名称</dt>
              <dd>{session.projectName}</dd>
              <dt>包类型</dt>
              <dd>
                {session.packageKind === 'redacted' ? (
                  <span className="badge badge-warn">脱敏包</span>
                ) : (
                  <span className="badge badge-muted">完整包</span>
                )}
              </dd>
              <dt>来源窗口</dt>
              <dd title={session.source?.instanceId}>
                …{session.source?.instanceId.slice(-8)}
              </dd>
              <dt>导出时间</dt>
              <dd>
                {session.source ? new Date(session.source.exportedAt).toLocaleString() : '-'}
              </dd>
              <dt>{session.packageKind === 'redacted' ? '批注数' : '操作记录'}</dt>
              <dd>
                {session.packageKind === 'redacted'
                  ? `${session.redactedAnnotations?.length ?? 0} 条快照批注`
                  : `${session.totalEvents} 条事件`}
              </dd>
              <dt>包 ID</dt>
              <dd className="mono small">{session.packageId.slice(0, 13)}…</dd>
            </dl>
          </section>

          <section className="import-fingerprint card-inner">
            <h3>媒体指纹</h3>
            {session.fingerprint && (
              <p className="muted small">
                {session.fingerprint.name}（{(session.fingerprint.size / (1024 * 1024)).toFixed(1)}{' '}
                MB）
                <br />
                <span className="mono">SHA-256: {session.fingerprint.hash.slice(0, 24)}…</span>
              </p>
            )}
            <FingerprintBadge match={session.fingerprintMatch} />
            {session.fingerprintMatch !== 'match' && (
              <div style={{ marginTop: 8 }}>
                <label className="btn btn-secondary btn-sm">
                  选择本地媒体文件进行校验
                  <input
                    type="file"
                    accept="video/*,audio/*"
                    className="hidden-file-input"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleProvideMedia(f);
                      e.currentTarget.value = '';
                    }}
                  />
                </label>
                {mediaError && <p className="form-error">{mediaError}</p>}
                <p className="muted small" style={{ marginTop: 6 }}>
                  媒体文件不包含在包内。你可以现在选择匹配的文件，也可以稍后在项目中重新链接。
                </p>
              </div>
            )}
          </section>

          {session.branchAnalysis && session.branchAnalysis.isBranch && (
            <section className="import-branch card-inner">
              <h3>分支合并</h3>
              <p className="muted small">
                该包基于较旧版本制作，与当前项目存在分叉。系统已识别共同祖先，将以
                <strong>分支合并</strong>方式导入，不会覆盖当前项目，冲突需人工处理。
              </p>
              {session.branchAnalysis.commonAncestorSnapshotId && (
                <p className="small">
                  共同祖先快照：<code>{session.branchAnalysis.commonAncestorSnapshotId.slice(0, 8)}</code>
                </p>
              )}
              {session.branchAnalysis.incomingDiff && (
                <DiffSummary label="传入分支变更" diff={session.branchAnalysis.incomingDiff} />
              )}
              {session.branchAnalysis.localDiff && (
                <DiffSummary label="本地修订变更" diff={session.branchAnalysis.localDiff} />
              )}
            </section>
          )}

          {(session.status === 'importing' ||
            session.status === 'paused' ||
            session.status === 'conflicts') && (
            <section className="import-progress card-inner">
              <div className="progress-row">
                <span>
                  {session.status === 'importing'
                    ? '正在合并操作记录…'
                    : session.status === 'paused'
                      ? '已暂停'
                      : '合并完成，检测到冲突'}
                </span>
                <span className="muted small">
                  {session.appliedEvents} / {session.totalEvents}
                </span>
              </div>
              <div className="progress-bar">
                <div className="progress-fill" style={{ width: `${pct}%` }} />
              </div>
              {session.error && <p className="form-error">{session.error}</p>}
            </section>
          )}

          {session.status === 'done' && (
            <section className="import-done card-inner">
              <p className="success-text">
                ✓ 导入完成{session.isNewProject ? '（新项目已创建）' : ''}。
              </p>
            </section>
          )}
        </div>

        <footer className="modal-footer">
          {session.status === 'awaiting-media' && (
            <button
              className="btn btn-primary"
              onClick={() => void store.confirmImport()}
            >
              {session.packageKind === 'redacted'
                ? '创建外部审阅项目'
                : session.isNewProject
                  ? '创建项目并合并'
                  : '开始合并'}
            </button>
          )}
          {session.status === 'importing' && (
            <button className="btn btn-secondary" onClick={() => store.pauseImport()}>
              暂停
            </button>
          )}
          {session.status === 'paused' && (
            <button
              className="btn btn-primary"
              onClick={() => void store.resumeImport()}
            >
              继续
            </button>
          )}
          {session.status === 'conflicts' && (
            <button
              className="btn btn-primary"
              onClick={() => void store.finishImportAfterConflicts()}
            >
              冲突已处理，完成导入
            </button>
          )}
          {session.status === 'done' && (
            <button
              className="btn btn-primary"
              onClick={() => void store.openImportedProject()}
            >
              打开项目
            </button>
          )}
          {(session.status === 'awaiting-media' ||
            session.status === 'paused' ||
            session.status === 'done') && (
            <button
              className="btn btn-ghost"
              onClick={() => {
                if (session.status === 'paused') {
                  if (!window.confirm('取消导入将清除进度记录，已合并的事件会保留。确定吗？')) return;
                }
                store.cancelImport();
                onClose();
              }}
            >
              {session.status === 'done' ? '关闭' : '取消'}
            </button>
          )}
          {session.status === 'importing' && (
            <span className="muted small">合并进行中，可随时暂停</span>
          )}
        </footer>
      </div>

      {session.status === 'conflicts' && <ConflictResolver conflicts={session.conflicts} />}
    </div>
  );
}

function FingerprintBadge({ match }: { match: string }) {
  switch (match) {
    case 'match':
      return <span className="badge badge-ok">✓ 本地媒体匹配</span>;
    case 'mismatch':
      return <span className="badge badge-warn">⚠ 指纹不匹配</span>;
    case 'missing-media':
      return <span className="badge badge-warn">⚠ 项目存在但媒体未持久化</span>;
    default:
      return <span className="badge badge-muted">新项目，需选择媒体</span>;
  }
}

function DiffSummary({ label, diff }: { label: string; diff: import('../types').VersionDiff }) {
  const total = diff.added.length + diff.removed.length + diff.modified.length;
  return (
    <div className="diff-summary">
      <strong>{label}</strong>
      <span className="muted small">
        {' '}
        · 新增 {diff.added.length}，修改 {diff.modified.length}，删除 {diff.removed.length}（共 {total}）
      </span>
    </div>
  );
}
