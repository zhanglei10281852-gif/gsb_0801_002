import { useMemo, useRef } from "react";
import type { Annotation, Microseconds } from "../types";
import { compareUs, formatTimecode, usToBigInt } from "../lib/time";
import { useStore, useStoreState } from "../store/context";

const STATUS_COLORS: Record<string, string> = {
  open: "var(--c-open)",
  "in-progress": "var(--c-progress)",
  resolved: "var(--c-resolved)",
  rejected: "var(--c-rejected)",
};

/**
 * 时间线。用相对百分比定位批注区间，点击可跳转。
 * 所有位置计算都基于微秒 BigInt，避免浮点误差。
 */
export function Timeline() {
  const store = useStore();
  const state = useStoreState();
  const trackRef = useRef<HTMLDivElement>(null);

  const project = state.project!;
  const durationUs = project.meta.durationUs;
  const positionUs = project.playbackPositionUs;

  const durationBig = useMemo(
    () => (durationUs ? usToBigInt(durationUs) : 0n),
    [durationUs],
  );

  function percent(us: Microseconds): number {
    if (durationBig <= 0n) return 0;
    const pct = Number((usToBigInt(us) * 10000n) / durationBig) / 100;
    return Math.max(0, Math.min(100, pct));
  }

  function handleTrackClick(e: React.MouseEvent<HTMLDivElement>) {
    if (!trackRef.current || durationBig <= 0n) return;
    const rect = trackRef.current.getBoundingClientRect();
    const ratio = (e.clientX - rect.left) / rect.width;
    const clamped = Math.max(0, Math.min(1, ratio));
    const targetUs = (
      (durationBig * BigInt(Math.round(clamped * 1_000_000))) /
      1_000_000n
    ).toString();
    void store.setPlaybackPosition(targetUs);
  }

  const playheadPct = percent(positionUs);

  const diff = state.versionDiff;
  const diffAnnotationIds = new Set<string>();
  if (diff) {
    for (const a of diff.added) diffAnnotationIds.add(a.id);
    for (const a of diff.removed) diffAnnotationIds.add(a.id);
    for (const m of diff.modified) diffAnnotationIds.add(m.annotationId);
  }
  const diffBandStart = diff?.affectedRangeStartUs
    ? percent(diff.affectedRangeStartUs)
    : 0;
  const diffBandEnd = diff?.affectedRangeEndUs
    ? percent(diff.affectedRangeEndUs)
    : 0;

  return (
    <div className="timeline">
      <div className="timeline-ruler">
        <span>00:00</span>
        <span>{durationUs ? formatTimecode(durationUs) : "--:--"}</span>
      </div>
      <div
        ref={trackRef}
        className={`timeline-track ${durationBig <= 0n ? "is-disabled" : ""} ${diff ? "has-diff" : ""}`}
        onClick={handleTrackClick}
        role="slider"
        aria-label="播放位置"
        aria-valuemin={0}
        aria-valuemax={durationUs ? Number(durationUs) : 0}
        aria-valuenow={Number(positionUs)}
        tabIndex={0}
      >
        {diff && diff.affectedRangeStartUs && diff.affectedRangeEndUs && (
          <div
            className="timeline-diff-band"
            style={{
              left: `${diffBandStart}%`,
              width: `${Math.max(diffBandEnd - diffBandStart, 0.6)}%`,
            }}
            title={`与「${diff.fromLabel}」的差异区间`}
          />
        )}
        {project.annotations.map((a) => (
          <AnnotationBlock
            key={a.id}
            annotation={a}
            startPct={percent(a.startUs)}
            endPct={percent(a.endUs)}
            isActive={
              compareUs(positionUs, a.startUs) >= 0 &&
              compareUs(positionUs, a.endUs) <= 0
            }
            isDiff={diffAnnotationIds.has(a.id)}
          />
        ))}
        {durationBig > 0n && (
          <div
            className="timeline-playhead"
            style={{ left: `${playheadPct}%` }}
          />
        )}
      </div>
      <div className="timeline-legend">
        {(["open", "in-progress", "resolved", "rejected"] as const).map((s) => (
          <span key={s} className="legend-item">
            <span
              className="legend-dot"
              style={{ background: STATUS_COLORS[s] }}
            />
            {statusLabel(s)}
          </span>
        ))}
      </div>
    </div>
  );
}

function AnnotationBlock({
  annotation,
  startPct,
  endPct,
  isActive,
  isDiff,
}: {
  annotation: Annotation;
  startPct: number;
  endPct: number;
  isActive: boolean;
  isDiff: boolean;
}) {
  const store = useStore();
  const width = Math.max(endPct - startPct, 0.6);
  return (
    <button
      type="button"
      className={`annotation-block ${isActive ? "is-active" : ""} ${isDiff ? "is-diff" : ""}`}
      style={{
        left: `${startPct}%`,
        width: `${width}%`,
        background: STATUS_COLORS[annotation.status],
      }}
      title={`${annotation.author}：${annotation.note || "（无备注）"}\n${formatTimecode(
        annotation.startUs,
      )} – ${formatTimecode(annotation.endUs)}`}
      onClick={(e) => {
        e.stopPropagation();
        void store.setPlaybackPosition(annotation.startUs);
      }}
    >
      <span className="annotation-block-label">
        {annotation.tags[0] ?? annotation.author}
      </span>
    </button>
  );
}

export function statusLabel(status: string): string {
  switch (status) {
    case "open":
      return "待处理";
    case "in-progress":
      return "处理中";
    case "resolved":
      return "已解决";
    case "rejected":
      return "已驳回";
    default:
      return status;
  }
}
