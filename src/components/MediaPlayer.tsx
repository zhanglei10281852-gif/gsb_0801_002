import { useEffect, useRef } from 'react';
import { useStore, useStoreState } from '../store/context';
import {
  formatTimecode,
  secondsToUs,
  usToBigInt,
  usToSeconds,
} from '../lib/time';
import type { Microseconds } from '../types';

/**
 * 媒体播放器。
 *
 * 播放位置的唯一可信来源是 store（微秒字符串）。HTMLMediaElement 的
 * currentTime（秒，浮点）仅作为渲染/播放的投影：
 *  - timeupdate 时转换为微秒并写回 store；
 *  - 外部 seek 时把微秒转回秒设置给媒体元素。
 */
export function MediaPlayer() {
  const store = useStore();
  const state = useStoreState();
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const lastSeekedUs = useRef<Microseconds | null>(null);
  const hasRestored = useRef(false);

  const project = state.project!;
  const isAudio = project.meta.mediaKind === 'audio';

  // 媒体元数据加载后：记录时长，并恢复上次播放位置
  function handleLoadedMetadata() {
    const el = mediaRef.current;
    if (!el) return;
    if (Number.isFinite(el.duration) && el.duration > 0) {
      void store.setDuration(secondsToUs(el.duration));
    }
    if (!hasRestored.current) {
      hasRestored.current = true;
      const restoreUs = project.playbackPositionUs;
      if (usToBigInt(restoreUs) > 0n) {
        try {
          el.currentTime = usToSeconds(restoreUs);
        } catch {
          /* 某些媒体在未完全加载时 seek 可能失败，忽略 */
        }
      }
    }
  }

  function handleTimeUpdate() {
    const el = mediaRef.current;
    if (!el) return;
    if (!Number.isFinite(el.currentTime)) return;
    const us = secondsToUs(el.currentTime);
    // 避免 seek 回写造成的回声
    if (lastSeekedUs.current !== null && lastSeekedUs.current === us) {
      lastSeekedUs.current = null;
      return;
    }
    void store.setPlaybackPosition(us);
  }

  // 响应外部跳转（点击批注/时间线）
  useEffect(() => {
    const el = mediaRef.current;
    if (!el || !el.src) return;
    const target = project.playbackPositionUs;
    if (!Number.isFinite(el.duration)) return;
    const targetSec = usToSeconds(target);
    if (Math.abs(el.currentTime - targetSec) > 0.05) {
      lastSeekedUs.current = target;
      try {
        el.currentTime = targetSec;
      } catch {
        /* ignore */
      }
    }
  }, [project.playbackPositionUs]);

  const elapsed = project.playbackPositionUs;
  const total = project.meta.durationUs ?? '0';

  return (
    <div className="media-player">
      {isAudio ? (
        <div className="audio-shell">
          <div className="audio-art" aria-hidden="true">
            🎵
          </div>
          <audio
            ref={mediaRef as React.RefObject<HTMLAudioElement>}
            src={state.mediaUrl ?? undefined}
            controls
            onLoadedMetadata={handleLoadedMetadata}
            onTimeUpdate={handleTimeUpdate}
            className="audio-element"
          />
        </div>
      ) : (
        <video
          ref={mediaRef as React.RefObject<HTMLVideoElement>}
          src={state.mediaUrl ?? undefined}
          controls
          onLoadedMetadata={handleLoadedMetadata}
          onTimeUpdate={handleTimeUpdate}
          className="video-element"
          playsInline
        />
      )}
      <div className="media-time-readout" aria-live="off">
        <span>{formatTimecode(elapsed)}</span>
        <span className="muted"> / {formatTimecode(total)}</span>
      </div>
    </div>
  );
}
