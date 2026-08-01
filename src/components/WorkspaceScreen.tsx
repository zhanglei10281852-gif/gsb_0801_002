/** 工作区：播放器 + 时间线 + 批注/冲突面板。 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ReviewSession } from '../state/session';
import { secondsToUs, usToSeconds, ZERO_US, type Micros } from '../lib/time';
import type { Annotation, Project } from '../lib/types';
import type { StorageAdapter } from '../storage/adapter';
import { AnnotationPanel } from './AnnotationPanel';
import { ApprovalsPanel } from './ApprovalsPanel';
import { ConflictPanel } from './ConflictPanel';
import { Timeline } from './Timeline';
import { FatalScreen, LoadingScreen, StorageFullScreen } from './common';

interface Props {
  adapter: StorageAdapter;
  project: Project;
  onExit: () => void;
}

export function WorkspaceScreen({ adapter, project, onExit }: Props) {
  const session = useMemo(() => new ReviewSession(adapter, project.id), [adapter, project.id]);
  const state = useSyncExternalStore(session.subscribe, session.getState);

  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const restoredRef = useRef(false);
  const [currentUs, setCurrentUs] = useState<Micros>(ZERO_US);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [panelTab, setPanelTab] = useState<'annotations' | 'conflicts' | 'approvals'>('annotations');
  const replaceInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void session.open();
    return () => session.destroy();
  }, [session]);

  // 窗口重新聚焦时补齐错过的跨窗口修改。
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void session.catchUp();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [session]);

  const seekTo = (us: Micros) => {
    const el = mediaRef.current;
    if (!el) return;
    el.currentTime = usToSeconds(us);
    setCurrentUs(us);
    session.savePlayback(us);
  };

  const handleLoadedMetadata = () => {
    const el = mediaRef.current;
    if (!el || restoredRef.current) return;
    restoredRef.current = true;
    if (state.restoredPositionUs && state.restoredPositionUs !== ZERO_US) {
      el.currentTime = usToSeconds(state.restoredPositionUs);
    }
  };

  const handleTimeUpdate = () => {
    const el = mediaRef.current;
    if (!el) return;
    const us = secondsToUs(el.currentTime);
    setCurrentUs(us);
    session.savePlayback(us);
  };

  const jumpToAnnotation = (ann: Annotation) => {
    setSelectedId(ann.id);
    seekTo(ann.startUs);
  };

  if (state.status === 'loading') {
    return <LoadingScreen text="正在恢复项目（重放操作日志、校验媒体）…" />;
  }
  if (state.status === 'storage-full') {
    return (
      <StorageFullScreen
        usage={null}
        quota={null}
        onBack={onExit}
      />
    );
  }
  if (state.status === 'error') {
    return <FatalScreen message={state.error ?? '未知错误'} onBack={onExit} />;
  }

  const duration = project.durationUs;

  return (
    <div className="screen workspace">
      <header className="workspace-header">
        <button className="btn" onClick={onExit}>
          ← 项目列表
        </button>
        <div className="workspace-title">
          <strong>{state.project?.name ?? project.name}</strong>
          <span className="muted">
            {project.mediaKind === 'video' ? '视频' : '音频'} · {project.mediaName}
          </span>
        </div>
        {state.conflicts.length > 0 && (
          <button className="btn btn-warn" onClick={() => setPanelTab('conflicts')}>
            {state.conflicts.length} 个冲突待处理
          </button>
        )}
      </header>

      {state.status === 'media-invalid' && (
        <div className="banner banner-error">
          <span>
            {state.error ??
              `媒体数据缺失或已损坏（${project.mediaName}）。批注仍然安全；请重新选择同一文件以继续审阅。`}
          </span>
          <button className="btn btn-primary" onClick={() => replaceInput.current?.click()}>
            重新选择媒体文件
          </button>
          <input
            ref={replaceInput}
            type="file"
            accept="video/*,audio/*"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void session.replaceMedia(f);
            }}
          />
        </div>
      )}

      <div className="workspace-body">
        <section className="player-column">
          {state.mediaUrl &&
            (project.mediaKind === 'video' ? (
              <video
                ref={(el) => {
                  mediaRef.current = el;
                }}
                className="media-player"
                src={state.mediaUrl}
                controls
                onLoadedMetadata={handleLoadedMetadata}
                onTimeUpdate={handleTimeUpdate}
                onError={() => session.markMediaInvalid()}
              />
            ) : (
              <audio
                ref={(el) => {
                  mediaRef.current = el;
                }}
                className="media-player media-audio"
                src={state.mediaUrl}
                controls
                onLoadedMetadata={handleLoadedMetadata}
                onTimeUpdate={handleTimeUpdate}
                onError={() => session.markMediaInvalid()}
              />
            ))}

          <Timeline
            durationUs={duration}
            currentUs={currentUs}
            annotations={state.annotations}
            selectedId={selectedId}
            onSeek={seekTo}
            onSelect={jumpToAnnotation}
          />
        </section>

        <aside className="side-panel">
          <div className="tabs">
            <button
              className={panelTab === 'annotations' ? 'tab tab-active' : 'tab'}
              onClick={() => setPanelTab('annotations')}
            >
              批注（{state.annotations.length}）
            </button>
            <button
              className={panelTab === 'conflicts' ? 'tab tab-active' : 'tab'}
              onClick={() => setPanelTab('conflicts')}
            >
              冲突（{state.conflicts.length}）
            </button>
            <button
              className={panelTab === 'approvals' ? 'tab tab-active' : 'tab'}
              onClick={() => setPanelTab('approvals')}
            >
              审批（{state.approvals.filter((a) => a.status === 'active').length}）
            </button>
          </div>
          {panelTab === 'annotations' ? (
            <AnnotationPanel
              session={session}
              annotations={state.annotations}
              currentUs={currentUs}
              durationUs={duration}
              selectedId={selectedId}
              onJump={jumpToAnnotation}
            />
          ) : panelTab === 'conflicts' ? (
            <ConflictPanel session={session} conflicts={state.conflicts} />
          ) : (
            <ApprovalsPanel
              session={session}
              approvals={state.approvals}
              current={state.annotations}
              onJump={jumpToAnnotation}
            />
          )}
        </aside>
      </div>
    </div>
  );
}
