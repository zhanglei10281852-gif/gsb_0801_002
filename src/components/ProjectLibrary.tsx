import { useRef, useState } from "react";
import { useStore, useStoreState } from "../store/context";
import { EmptyState, ProcessingOverlay } from "./StatusStates";
import { formatTimecode } from "../lib/time";
import type { StoreKind } from "../store/projectStore";

export function ProjectLibrary({ onImport }: { onImport: () => void }) {
  const store = useStore();
  const state = useStoreState();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [pendingKind, setPendingKind] = useState<StoreKind>("video");
  const [error, setError] = useState<string | null>(null);

  const projects = state.projectList;

  function handleFile(file: File) {
    setPendingFile(file);
    setPendingKind(file.type.startsWith("audio/") ? "audio" : "video");
    if (!name) setName(file.name.replace(/\.[^.]+$/, ""));
  }

  async function handleCreate() {
    if (!pendingFile) {
      setError("请先选择一个视频或音频文件");
      return;
    }
    setError(null);
    try {
      await store.createProject({
        name,
        mediaKind: pendingKind,
        file: pendingFile,
      });
      setName("");
      setPendingFile(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDelete(id: string, projectName: string) {
    if (!window.confirm(`确定删除项目「${projectName}」吗？此操作不可恢复。`))
      return;
    await store.deleteProject(id);
  }

  if (projects.length === 0 && !pendingFile) {
    return (
      <EmptyState
        title="还没有审阅项目"
        description="选择本机的视频或音频文件即可建立项目。媒体内容只会保存在本机，不会上传。"
      >
        <label className="btn btn-primary">
          选择媒体文件
          <input
            ref={fileInputRef}
            type="file"
            accept="video/*,audio/*"
            className="hidden-file-input"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleFile(f);
              e.currentTarget.value = "";
            }}
          />
        </label>
        <button className="btn btn-secondary" onClick={onImport}>
          导入审阅包
        </button>
      </EmptyState>
    );
  }

  return (
    <div className="library">
      {state.processing && (
        <ProcessingOverlay label="正在建立项目并写入本地存储…" />
      )}

      <section className="library-create card">
        <div className="section-head">
          <h2>新建审阅项目</h2>
          <button className="btn btn-secondary btn-sm" onClick={onImport}>
            导入审阅包
          </button>
        </div>
        <div className="form-row">
          <label className="btn btn-secondary">
            {pendingFile ? "更换媒体文件" : "选择媒体文件"}
            <input
              type="file"
              accept="video/*,audio/*"
              className="hidden-file-input"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleFile(f);
                e.currentTarget.value = "";
              }}
            />
          </label>
          {pendingFile && (
            <span className="file-hint">
              {pendingKind === "audio" ? "🎵" : "🎬"} {pendingFile.name}（
              {(pendingFile.size / (1024 * 1024)).toFixed(1)} MB）
            </span>
          )}
        </div>
        <div className="form-row">
          <input
            className="text-input"
            placeholder="项目名称（可留空，使用文件名）"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button
            className="btn btn-primary"
            onClick={handleCreate}
            disabled={!pendingFile || state.processing}
          >
            创建项目
          </button>
        </div>
        {error && <p className="form-error">{error}</p>}
        <p className="muted small">
          提示：大体积视频可能受浏览器本地存储配额限制；若空间不足，将以不持久化媒体的方式创建，并在刷新后提示重新链接文件。
        </p>
      </section>

      <section className="library-list">
        <h2>已有项目（{projects.length}）</h2>
        {projects.length === 0 ? (
          <p className="muted">尚未创建任何项目。</p>
        ) : (
          <ul className="project-grid">
            {projects.map((p) => (
              <li key={p.id} className="card project-card">
                <div className="project-card-icon" aria-hidden="true">
                  {p.mediaKind === "audio" ? "🎵" : "🎬"}
                </div>
                <div className="project-card-body">
                  <h3>{p.name}</h3>
                  <p className="muted small">{p.mediaName}</p>
                  <p className="muted small">
                    {p.durationUs ? formatTimecode(p.durationUs) : "时长未知"}
                    {!p.mediaPersisted && " · 媒体未持久化"}
                  </p>
                </div>
                <div className="project-card-actions">
                  <button
                    className="btn btn-primary"
                    onClick={() => store.openProject(p.id)}
                  >
                    打开
                  </button>
                  <button
                    className="btn btn-ghost btn-danger"
                    onClick={() => handleDelete(p.id, p.name)}
                  >
                    删除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
