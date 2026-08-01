import type { Annotation, AnnotationConflict } from '../model/annotations';
import { formatMicroseconds } from '../model/time';

interface ConflictPanelProps {
  conflicts: AnnotationConflict[];
  onResolve(annotationId: string, annotation: Annotation): void;
}

export function ConflictPanel({ conflicts, onResolve }: ConflictPanelProps) {
  if (conflicts.length === 0) return null;
  return (
    <section className="panel warning-banner">
      <h3>需要人工处理的并发冲突</h3>
      <p>以下批注被两个窗口同时修改。系统保留了双方版本，不会静默覆盖。</p>
      <div className="conflict-list">
        {conflicts.map((conflict) => (
          <div className="conflict-card" key={conflict.annotationId}>
            <strong>批注 {conflict.annotationId.split('_').slice(-1)[0]}</strong>
            {conflict.versions.map((version) => (
              <div className="conflict-version" key={version.operationId}>
                <strong>{version.clientLabel}</strong>
                <span>{new Date(version.wallTime).toLocaleString()}</span>
                <span>
                  {formatMicroseconds(version.annotation.start)} - {formatMicroseconds(version.annotation.end)}
                </span>
                <span>作者：{version.annotation.author}</span>
                <span>状态：{version.annotation.status}</span>
                <span>标签：{version.annotation.tags.join(', ') || '无'}</span>
                <p className="annotation-body">{version.annotation.body || '（无说明）'}</p>
                <button type="button" onClick={() => onResolve(conflict.annotationId, version.annotation)}>
                  采用此版本
                </button>
              </div>
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}
