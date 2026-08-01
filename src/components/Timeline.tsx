/** 时间线：刻度 + 批注区间块 + 播放头，点击跳转。 */

import { useCallback, useRef } from 'react';
import { cmpUs, formatUs, toBigIntUs, usToSeconds, secondsToUs, type Micros } from '../lib/time';
import type { Annotation } from '../lib/types';

interface Props {
  durationUs: Micros;
  currentUs: Micros;
  annotations: Annotation[];
  selectedId: string | null;
  onSeek: (us: Micros) => void;
  onSelect: (ann: Annotation) => void;
}

function percent(part: Micros, total: Micros): number {
  const t = toBigIntUs(total);
  if (t === 0n) return 0;
  return Number((toBigIntUs(part) * 10000n) / t) / 100;
}

export function Timeline({ durationUs, currentUs, annotations, selectedId, onSeek, onSelect }: Props) {
  const trackRef = useRef<HTMLDivElement>(null);

  const handleTrackClick = useCallback(
    (e: React.MouseEvent) => {
      const track = trackRef.current;
      if (!track) return;
      const rect = track.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      onSeek(secondsToUs(usToSeconds(durationUs) * ratio));
    },
    [durationUs, onSeek],
  );

  const playhead = percent(currentUs, durationUs);
  const ticks = buildTicks(durationUs);

  return (
    <div className="timeline">
      <div className="timeline-ruler">
        {ticks.map((t) => (
          <span key={t.us} className="tick" style={{ left: `${t.pct}%` }}>
            {formatUs(t.us).slice(0, 8)}
          </span>
        ))}
      </div>
      <div
        ref={trackRef}
        className="timeline-track"
        role="slider"
        aria-label="时间线"
        aria-valuenow={Math.round(usToSeconds(currentUs))}
        tabIndex={0}
        onClick={handleTrackClick}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            const delta = e.key === 'ArrowRight' ? 5 : -5;
            const next = usToSeconds(currentUs) + delta;
            const clamped = Math.min(usToSeconds(durationUs), Math.max(0, next));
            onSeek(secondsToUs(clamped));
            e.preventDefault();
          }
        }}
      >
        {annotations.map((ann) => {
          const left = percent(ann.startUs, durationUs);
          const width = Math.max(0.6, percent(ann.endUs, durationUs) - left);
          return (
            <button
              key={ann.id}
              className={`ann-block ann-${ann.status} ${ann.id === selectedId ? 'ann-selected' : ''}`}
              style={{ left: `${left}%`, width: `${width}%` }}
              title={`${formatUs(ann.startUs)} → ${formatUs(ann.endUs)} · ${ann.author}`}
              onClick={(e) => {
                e.stopPropagation();
                onSelect(ann);
              }}
            />
          );
        })}
        <div className="playhead" style={{ left: `${playhead}%` }} />
      </div>
      <div className="timeline-footer muted">
        <span>当前 {formatUs(currentUs)}</span>
        <span>总时长 {formatUs(durationUs)}</span>
      </div>
    </div>
  );
}

function buildTicks(durationUs: Micros): { us: Micros; pct: number }[] {
  const totalSec = usToSeconds(durationUs);
  if (!(totalSec > 0)) return [];
  const target = 8;
  const stepSec = Math.max(1, Math.ceil(totalSec / target));
  const ticks: { us: Micros; pct: number }[] = [];
  for (let s = 0; s <= totalSec; s += stepSec) {
    const us = secondsToUs(s);
    if (cmpUs(us, durationUs) > 0) break;
    ticks.push({ us, pct: percent(us, durationUs) });
  }
  return ticks;
}
