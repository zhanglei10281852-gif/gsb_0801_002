import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import { ProjectStore, type StoreState } from './projectStore';

const StoreContext = createContext<ProjectStore | null>(null);

export function StoreProvider({ store, children }: { store: ProjectStore; children: ReactNode }) {
  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

export function useStore(): ProjectStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error('useStore 必须在 StoreProvider 内使用');
  return store;
}

export function useStoreState(): StoreState {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
