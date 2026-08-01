import { useEffect } from 'react';
import { useStore, useStoreState } from './store/context';
import { ProjectLibrary } from './components/ProjectLibrary';
import { ProjectWorkspace } from './components/ProjectWorkspace';
import { ConflictResolver } from './components/ConflictResolver';
import { BootScreen, ErrorBanner, WarningBanner } from './components/StatusStates';

export function App() {
  const store = useStore();
  const state = useStoreState();

  useEffect(() => {
    void store.init();
  }, [store]);

  if (state.loading && !state.project && state.projectList.length === 0) {
    return <BootScreen />;
  }

  return (
    <div className="app">
      <header className="app-header">
        <h1>本地媒体审阅台</h1>
        <div className="app-header-meta">
          {state.project && (
            <button className="btn btn-ghost" onClick={() => store.closeProject()}>
              ← 返回项目列表
            </button>
          )}
          <span className="instance-tag" title={`窗口实例：${store.getInstanceId()}`}>
            窗口 {store.getInstanceId().slice(-6)}
          </span>
        </div>
      </header>

      {state.warning && <WarningBanner message={state.warning} />}
      {state.error && state.error.kind !== 'not-found' && (
        <ErrorBanner message={state.error.message} />
      )}

      <main className="app-main">
        {state.project ? <ProjectWorkspace /> : <ProjectLibrary />}
      </main>

      {state.conflicts.length > 0 && <ConflictResolver conflicts={state.conflicts} />}
    </div>
  );
}
