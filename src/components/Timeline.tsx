import { useEffect, useMemo, useRef, useState } from "react";
import type { Annotation } from "../model/annotations";
import type { ApprovalSnapshot } from "../model/operations";
import type { MicrosecondString } from "../model/time";
import {
  compareMicroseconds,
  formatMicroseconds,
  microsecondsToSeconds,
} from "../model/time";

interface TimelineProps {
  annotations: Annotation[];
  snapshots: ApprovalSnapshot[];
  position: MicrosecondString;
  timelineDuration?: MicrosecondString;
  onSeek(position: MicrosecondString): void;
  onSelect(id: string): void;
  onSelectSnapshot(id: string): void;
  selectedAnnotationId: string | null;
}

export function Timeline({
  annotations,
  snapshots,
  position,
  timelineDuration,
  onSeek,
  onSelect,
  onSelectSnapshot,
  selectedAnnotationId,
}: TimelineProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [durationMicros, setDurationMicros] = useState<MicrosecondString>(
    "1" as MicrosecondString,
  );

  useEffect(() => {
    if (timelineDuration) {
      setDurationMicros(timelineDuration);
      return;
    }
    const media = document.querySelector<HTMLMediaElement>("video, audio");
    if (!media) return;
    const update = () => {
      if (Number.isFinite(media.duration) && media.duration > 0) {
        setDurationMicros(
          Math.round(
            media.duration * 1_000_000,
          ).toString() as MicrosecondString,
        );
      }
    };
    update();
    media.addEventListener("loadedmetadata", update);
    media.addEventListener("durationchange", update);
    return () => {
      media.removeEventListener("loadedmetadata", update);
      media.removeEventListener("durationchange", update);
    };
  }, [timelineDuration]);

  const playheadPercent = useMemo(() => {
    const duration = BigInt(durationMicros);
    if (duration <= 0n) return 0;
    return Number((BigInt(position) * 10000n) / duration) / 100;
  }, [durationMicros, position]);

  const seekFromClientX = (clientX: number) => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const micros =
      (BigInt(durationMicros) * BigInt(Math.round(ratio * 1_000_000))) /
      1_000_000n;
    onSeek(micros.toString() as MicrosecondString);
  };

  return (
    <div
      ref={ref}
      className="timeline"
      role="slider"
      aria-label="媒体时间线"
      tabIndex={0}
      onClick={(event) => seekFromClientX(event.clientX)}
      onKeyDown={(event) => {
        const current = BigInt(position);
        if (event.key === "ArrowLeft") {
          onSeek(
            (current > 1_000_000n
              ? current - 1_000_000n
              : 0n
            ).toString() as MicrosecondString,
          );
        }
        if (event.key === "ArrowRight") {
          onSeek((current + 1_000_000n).toString() as MicrosecondString);
        }
      }}
    >
      <div className="timeline-ruler" />
      <div className="timeline-track">
        {annotations.length === 0 ? (
          <div className="timeline-empty">
            暂无批注，播放后用下方表单添加区间
          </div>
        ) : (
          annotations.map((annotation) => {
            const duration = BigInt(durationMicros);
            const left =
              duration > 0n
                ? Number((BigInt(annotation.start) * 10000n) / duration) / 100
                : 0;
            const width =
              duration > 0n
                ? Math.max(
                    1.5,
                    Number(
                      ((BigInt(annotation.end) - BigInt(annotation.start)) *
                        10000n) /
                        duration,
                    ) / 100,
                  )
                : 0;
            return (
              <button
                key={annotation.id}
                type="button"
                className={`timeline-annotation status-${annotation.status}`}
                style={{ left: `${left}%`, width: `${width}%` }}
                title={`${annotation.author}: ${annotation.body || annotation.status}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelect(annotation.id);
                  onSeek(annotation.start);
                }}
              >
                {annotation.author || annotation.status}
              </button>
            );
          })
        )}
        {snapshots.map((snapshot) => {
          const duration = BigInt(durationMicros);
          const left =
            duration > 0n
              ? Number((BigInt(snapshot.position) * 10000n) / duration) / 100
              : 0;
          return (
            <button
              key={snapshot.snapshotId}
              type="button"
              className="timeline-snapshot"
              style={{ left: `${left}%` }}
              title={`已批准快照：${snapshot.label}（${snapshot.approvedBy}）`}
              onClick={(event) => {
                event.stopPropagation();
                onSelectSnapshot(snapshot.snapshotId);
                onSeek(snapshot.position);
              }}
            >
              ✓
            </button>
          );
        })}
        <div
          className="timeline-playhead"
          style={{ left: `${playheadPercent}%` }}
        />
      </div>
    </div>
  );
}

export function jumpTo(
  seek: (seconds: number) => void,
  position: MicrosecondString,
) {
  seek(microsecondsToSeconds(position));
}

export function formatTimeRange(
  start: MicrosecondString,
  end: MicrosecondString,
): string {
  return `${formatMicroseconds(start)} → ${formatMicroseconds(end)}`;
}

export function isVisible(
  annotation: Annotation,
  position: MicrosecondString,
): boolean {
  return (
    compareMicroseconds(annotation.start, position) <= 0 &&
    compareMicroseconds(position, annotation.end) <= 0
  );
}
