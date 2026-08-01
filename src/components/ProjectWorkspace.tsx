import { useStore, useStoreState } from '../store/context';
import { MediaPlayer } from './MediaPlayer';
import { Timeline } from './Timeline';
import { AnnotationEditor } from './AnnotationEditor';
import { AnnotationList } from './AnnotationList';
import { VersionsPanel } from './VersionsPanel';
import { MediaMissingState, ProcessingOverlay } from './StatusStates';

export function ProjectWorkspace() {
  const store = useStore();
  const state = useStoreState();
  const project = state.project;

  if (!project) return null;

  if (state.mediaMissing) {
    return <MediaMissingState onRelink={(file) => store.relinkMedia(file)} />;
  }

  return (
    <div className="workspace">
      {state.processing && <ProcessingOverlay />}

      <div className="workspace-main">
        <div className="workspace-head card">
          <div>
            <h2>{project.meta.name}</h2>
            <p className="muted small">
              {project.meta.mediaName}
              {project.meta.mediaPersisted ? '' : ' · 媒体未持久化'}
            </p>
          </div>
          {state.currentSnapshot && (
            <div className="head-snapshot">
              <span className="badge badge-ok">已批准：{state.currentSnapshot.name}</span>
            </div>
          )}
        </div>

        <MediaPlayer />
        <Timeline />
        <AnnotationEditor />
        <VersionsPanel />
      </div>

      <aside className="workspace-side">
        <div className="card side-card">
          <h3>批注列表（{project.annotations.length}）</h3>
          <AnnotationList />
        </div>
      </aside>
    </div>
  );
}
