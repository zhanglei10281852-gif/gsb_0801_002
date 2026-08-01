import { useState } from 'react';
import type { Conflict } from '../store/conflict';
import { useStore } from '../store/context';
import { formatTimecode } from '../lib/time';
import { statusLabel } from './Timeline';

/**
 * 并发冲突解决面板。
 *
 * 当检测到两个窗口对同一条批注产生并发修改时，展示冲突来源（窗口实例、时间）
 * 以及每个方案的最终批注形态，由用户选择保留哪一个。既不静默覆盖，也不
 * 简单采用最后写入者。
 */
export function ConflictResolver({ conflicts }: { conflicts: Conflict[] }) {
  const store = useStore();
  const [resolving, setResolving] = useState<string | null>(null);

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="并发冲突">
      <div className="modal modal-lg">
        <header className="modal-header">
          <h2>检测到并发修改冲突</h2>
          <p className="muted">
            同一个项目在多个窗口中被同时编辑，以下批注存在互不感知的并发修改。
            请逐条选择要保留的版本，另一个版本将被丢弃（操作记录仍可追溯）。
          </p>
        </header>

        <div className="conflict-list">
          {conflicts.map((conflict) => (
            <ConflictCard
              key={conflict.annotationId}
              conflict={conflict}
              busy={resolving === conflict.annotationId}
              onResolve={async (keptEventId) => {
                setResolving(conflict.annotationId);
                try {
                  await store.resolveConflict(conflict.annotationId, keptEventId);
                } finally {
                  setResolving(null);
                }
              }}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function ConflictCard({
  conflict,
  busy,
  onResolve,
}: {
  conflict: Conflict;
  busy: boolean;
  onResolve: (keptEventId: string) => void;
}) {
  return (
    <section className="conflict-card">
      <h3>批注：{conflict.annotationId.slice(0, 8)}</h3>
      <div className="conflict-variants">
        {conflict.variants.map((v, idx) => (
          <div key={v.eventId} className="conflict-variant">
            <div className="variant-head">
              <span className="variant-index">方案 {idx + 1}</span>
              <span className="muted small">窗口 …{v.instanceId.slice(-6)}</span>
              <span className="muted small">{new Date(v.wallClock).toLocaleString()}</span>
            </div>
            <p className="variant-summary">{v.summary}</p>
            {v.resultingAnnotation ? (
              <div className="variant-preview">
                <div>
                  <strong>区间：</strong>
                  {formatTimecode(v.resultingAnnotation.startUs)} –{' '}
                  {formatTimecode(v.resultingAnnotation.endUs)}
                </div>
                <div>
                  <strong>作者：</strong>
                  {v.resultingAnnotation.author}
                </div>
                <div>
                  <strong>状态：</strong>
                  {statusLabel(v.resultingAnnotation.status)}
                </div>
                {v.resultingAnnotation.tags.length > 0 && (
                  <div>
                    <strong>标签：</strong>
                    {v.resultingAnnotation.tags.join(', ')}
                  </div>
                )}
                {v.resultingAnnotation.note && (
                  <div>
                    <strong>备注：</strong>
                    {v.resultingAnnotation.note}
                  </div>
                )}
              </div>
            ) : (
              <p className="variant-preview variant-deleted">该版本将删除此批注</p>
            )}
            <button
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => onResolve(v.eventId)}
            >
              保留此方案
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}
