import { useCallback, useEffect, useRef, useState } from 'react';
import { ProjectListScreen } from './components/ProjectListScreen';
import { WorkspaceScreen } from './components/WorkspaceScreen';
import { FatalScreen, LoadingScreen, StorageFullScreen } from './components/common';
import type { Project } from './lib/types';
import { PersistError } from './lib/types';
import { createIdbAdapter } from './storage/idbAdapter';
import type { StorageAdapter, StorageEstimate } from './storage/adapter';

type Screen = { kind: 'loading' } | { kind: 'list' } | { kind: 'workspace'; project: Project };

export function App() {
  const adapterRef = useRef<StorageAdapter | null>(null);
  if (!adapterRef.current) adapterRef.current = createIdbAdapter();
  const adapter = adapterRef.current;

  const [screen, setScreen] = useState<Screen>({ kind: 'loading' });
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [storageFull, setStorageFull] = useState<StorageEstimate | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);

  const refreshProjects = useCallback(async () => {
    try {
      setProjects(await adapter.listProjects());
    } catch (err) {
      setFatal(err instanceof Error ? err.message : String(err));
    }
  }, [adapter]);

  useEffect(() => {
    void (async () => {
      await refreshProjects();
      setScreen({ kind: 'list' });
    })();
  }, [refreshProjects]);

  const handleError = useCallback(
    async (err: unknown) => {
      if (err instanceof PersistError && err.code === 'quota-exceeded') {
        setStorageFull(await adapter.estimate());
      } else {
        setFatal(err instanceof Error ? err.message : String(err));
      }
    },
    [adapter],
  );

  if (fatal) {
    return (
      <FatalScreen
        message={fatal}
        onBack={() => {
          setFatal(null);
          setScreen({ kind: 'list' });
        }}
      />
    );
  }

  if (storageFull) {
    return (
      <StorageFullScreen
        usage={storageFull.usage}
        quota={storageFull.quota}
        onBack={() => {
          setStorageFull(null);
          setScreen({ kind: 'list' });
          void refreshProjects();
        }}
      />
    );
  }

  if (screen.kind === 'loading' || projects === null) {
    return <LoadingScreen text="正在打开本地审阅库…" />;
  }

  if (screen.kind === 'workspace') {
    return (
      <WorkspaceScreen
        key={screen.project.id}
        adapter={adapter}
        project={screen.project}
        onExit={() => {
          setScreen({ kind: 'list' });
          void refreshProjects();
        }}
      />
    );
  }

  return (
    <ProjectListScreen
      adapter={adapter}
      projects={projects}
      onRefresh={() => void refreshProjects()}
      onOpen={(project) => setScreen({ kind: 'workspace', project })}
      onError={(err) => void handleError(err)}
    />
  );
}
