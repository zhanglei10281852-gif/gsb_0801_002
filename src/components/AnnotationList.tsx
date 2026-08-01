import type { Annotation, AnnotationStatus } from "../model/annotations";
import type { MicrosecondString } from "../model/time";
import { microsecondsToSeconds } from "../model/time";
import { formatTimeRange } from "./Timeline";

interface AnnotationListProps {
  annotations: Annotation[];
  conflictIds: Set<string>;
  selectedId: string | null;
  statusFilter: AnnotationStatus | "all";
  tagFilter: string;
  onStatusFilterChange(status: AnnotationStatus | "all"): void;
  onTagFilterChange(tag: string): void;
  onSelect(id: string): void;
  onSeek(seconds: number): void;
  onDelete(id: string): void;
}

const STATUS_LABELS: Record<AnnotationStatus, string> = {
  draft: "草稿",
  open: "待处理",
  resolved: "已解决",
  rejected: "已驳回",
};

export function AnnotationList({
  annotations,
  conflictIds,
  selectedId,
  statusFilter,
  tagFilter,
  onStatusFilterChange,
  onTagFilterChange,
  onSelect,
  onSeek,
  onDelete,
}: AnnotationListProps) {
  return (
    <section className="panel">
      <h3>批注列表</h3>
      <div className="filter-bar">
        <select
          value={statusFilter}
          onChange={(event) =>
            onStatusFilterChange(event.target.value as AnnotationStatus | "all")
          }
        >
          <option value="all">全部状态</option>
          {Object.entries(STATUS_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <input
          value={tagFilter}
          placeholder="按标签筛选"
          onChange={(event) => onTagFilterChange(event.target.value)}
        />
      </div>
      <div className="annotation-list">
        {annotations.length === 0 ? (
          <p>当前筛选下没有批注。</p>
        ) : (
          annotations.map((annotation) => (
            <article
              className={`annotation-item ${selectedId === annotation.id ? "selected" : ""} ${
                conflictIds.has(annotation.id) ? "conflict" : ""
              }`}
              key={annotation.id}
            >
              <div className="annotation-meta">
                <span className={`status-chip status-${annotation.status}`}>
                  {STATUS_LABELS[annotation.status]}
                </span>
                <strong>{annotation.author}</strong>
                {annotation.redactedReference && (
                  <span className="status-chip status-draft">脱敏参考</span>
                )}
                {annotation.external && (
                  <span className="status-chip status-open">外部反馈</span>
                )}
                {conflictIds.has(annotation.id) && (
                  <span className="status-chip status-open">有冲突</span>
                )}
              </div>
              <button type="button" onClick={() => onSelect(annotation.id)}>
                {formatTimeRange(annotation.start, annotation.end)}
              </button>
              <p className="annotation-body">
                {annotation.body || "（无说明）"}
              </p>
              <div className="tag-list">
                {annotation.tags.map((tag) => (
                  <span className="tag" key={tag}>
                    {tag}
                  </span>
                ))}
              </div>
              <div className="controls">
                <button
                  type="button"
                  onClick={() =>
                    onSeek(
                      microsecondsToSeconds(
                        annotation.start as MicrosecondString,
                      ),
                    )
                  }
                >
                  跳回此处
                </button>
                {!annotation.redactedReference && (
                  <button
                    className="danger"
                    type="button"
                    onClick={() => onDelete(annotation.id)}
                  >
                    删除
                  </button>
                )}
              </div>
              <small>
                更新于 {new Date(annotation.updatedAt).toLocaleString()}
              </small>
            </article>
          ))
        )}
      </div>
    </section>
  );
}
