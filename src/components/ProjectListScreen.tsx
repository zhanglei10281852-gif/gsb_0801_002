/** 项目列表与新建项目（选择本地媒体 → 探测时长 → 入库）。 */

import { useEffect, useRef, useState } from 'react';
import { formatUs, secondsToUs } from '../lib/time';
import type { ImportRecord, MediaKind, Project } from '../lib/types';
import type { StorageAdapter } from '../storage/adapter';
import { getTabId } from '../lib/ids';
import { exportProjectPackage } from '../transfer/importer';
import { serializePackage } from '../transfer/package';
import { ImportDialog } from './ImportDialog';
import { LoadingScreen } from './common';

interface Props {
  adapter: StorageAdapter;
  projects: Project[];
  onRefresh: () => void;
  onOpen: (project: Project) => void;
  onError: (err: unknown) => void;
}

function detectKind(file: File): MediaKind | null {
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('audio/')) return 'audio';
  return null;
}

/** 用临时媒体元素探测时长；失败说明文件无法解码。 */
function probeDuration(file: File, kind: MediaKind): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const el = document.createElement(kind);
    el.preload = 'metadata';
    el.onloadedmetadata = () => {
      URL.revokeObjectURL(url);
      if (Number.isFinite(el.duration) && el.duration > 0) resolve(el.duration);
      else reject(new Error('无法读取媒体时长'));
    };
    el.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('媒体文件无法解码，可能已损坏或格式不受支持'));
    };
    el.src = url;
  });
}

export function ProjectListScreen({ adapter, projects, onRefresh, onOpen, onError }: Props) {
  const fileInput = useRef<HTMLInputElement>(null);
  const pkgInput = useRef<HTMLInputElement>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [activeImports, setActiveImports] = useState<ImportRecord[]>([]);

  useEffect(() => {
    void adapter.listActiveImports().then(setActiveImports).catch(() => setActiveImports([]));
  }, [adapter, projects]);

  const handleFile = async (file: File) => {
    const kind = detectKind(file);
    if (!kind) {
      setCreateError('请选择视频或音频文件');
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const duration = await probeDuration(file, kind);
      const name = file.name.replace(/\.[^.]+$/, '') || file.name;
      const project = await adapter.createProject(
        {
          name,
          mediaKind: kind,
          mediaName: file.name,
          mediaSize: file.size,
          durationUs: secondsToUs(duration),
        },
        file,
        getTabId(),
      );
      onRefresh();
      onOpen(project);
    } catch (err) {
      if (err instanceof Error && err.message.includes('解码')) setCreateError(err.message);
      else onError(err);
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (project: Project) => {
    if (!window.confirm(`删除项目「${project.name}」及其全部批注？此操作不可撤销。`)) return;
    try {
      await adapter.deleteProject(project.id);
      onRefresh();
    } catch (err) {
      onError(err);
    }
  };

  const handleExport = async (project: Project) => {
    setExportingId(project.id);
    try {
      const pkg = await exportProjectPackage(project.id, adapter);
      const blob = new Blob([serializePackage(pkg)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${project.name}.reviewpack.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      onError(err);
    } finally {
      setExportingId(null);
    }
  };

  const importOf = (projectId: string) => activeImports.find((r) => r.projectId === projectId);

  if (creating) {
    return <LoadingScreen text="正在导入媒体并建立项目…" />;
  }

  return (
    <div className="screen">
      <header className="app-header">
        <h1>现场媒体审阅台</h1>
        <p className="muted">完全本地运行 · 媒体不上传 · 断网可用</p>
      </header>

      <div className="actions-row">
        <button className="btn btn-primary" onClick={() => fileInput.current?.click()}>
          选择本地媒体，新建审阅项目
        </button>
        <button className="btn" onClick={() => pkgInput.current?.click()}>
          导入审阅包
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="video/*,audio/*"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void handleFile(f);
          }}
        />
        <input
          ref={pkgInput}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) setImportFile(f);
          }}
        />
      </div>
      {createError && <p className="error-text">{createError}</p>}

      {importFile && (
        <ImportDialog
          adapter={adapter}
          file={importFile}
          onClose={() => {
            setImportFile(null);
            onRefresh();
          }}
          onOpenProject={(projectId) => {
            setImportFile(null);
            const target = projects.find((p) => p.id === projectId);
            if (target) onOpen(target);
            else
              void adapter.loadProject(projectId).then((snap) => {
                onRefresh();
                onOpen(snap.project);
              });
          }}
        />
      )}

      {projects.length === 0 ? (
        <div className="empty-state">
          <h2>还没有审阅项目</h2>
          <p className="muted">
            选择本机的视频或音频文件即可开始。项目、批注和播放位置都只保存在本机浏览器中。
          </p>
        </div>
      ) : (
        <ul className="project-list">
          {projects.map((p) => {
            const importing = importOf(p.id);
            return (
              <li key={p.id} className="project-card">
                <button className="project-main" onClick={() => onOpen(p)}>
                  <span className="project-name">{p.name}</span>
                  <span className="muted">
                    {p.mediaKind === 'video' ? '视频' : '音频'} · {p.mediaName} · 时长{' '}
                    {formatUs(p.durationUs)}
                    {p.originMachineId ? ` · 来自 ${p.originMachineId}` : ''}
                  </span>
                  {importing && (
                    <span className="import-badge">
                      导入中 {importing.nextIndex}/{importing.totalOps} · 来源{' '}
                      {importing.originMachineId} · 重新选择同一包文件可继续
                    </span>
                  )}
                </button>
                <div className="card-actions">
                  <button
                    className="btn"
                    disabled={exportingId === p.id}
                    onClick={() => void handleExport(p)}
                  >
                    {exportingId === p.id ? '导出中…' : '导出'}
                  </button>
                  <button className="btn btn-danger" onClick={() => void handleDelete(p)}>
                    删除
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
