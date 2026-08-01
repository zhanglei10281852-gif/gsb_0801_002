import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ProjectStore } from './store/projectStore';
import { StoreProvider } from './store/context';
import { IndexedDbStorageAdapter } from './storage/idb';
import './styles.css';

const container = document.getElementById('root');
if (!container) throw new Error('找不到 #root 容器');

const store = new ProjectStore(new IndexedDbStorageAdapter());

createRoot(container).render(
  <StrictMode>
    <StoreProvider store={store}>
      <App />
    </StoreProvider>
  </StrictMode>,
);

window.addEventListener('beforeunload', () => {
  void store.dispose();
});
