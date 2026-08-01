import { useEffect, useMemo, useRef, useState } from "react";
import { ApprovalPanel } from "./components/ApprovalPanel";
import { AnnotationForm } from "./components/AnnotationForm";
import { AnnotationList } from "./components/AnnotationList";
import { ConflictPanel } from "./components/ConflictPanel";
import { MediaPlayer } from "./components/MediaPlayer";
import { PackagePanel } from "./components/PackagePanel";
import { Timeline } from "./components/Timeline";
import { useReviewStation } from "./hooks/useReviewStation";
import { pickMediaFile } from "./media/mediaService";
import { ProjectRepository } from "./services/ProjectRepository";
import { IndexedDbStorageAdapter } from "./services/storage/IndexedDbStorageAdapter";
import { StorageQuotaError } from "./services/errors";
import {
  microsecondsToSeconds,
  formatMicroseconds,
  type MicrosecondString,
} from "./model/time";

export default function App() {
  const [repository, setRepository] = useState<ProjectRepository | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const [projectName, setProjectName] = useState("");
  const [pickedFile, setPickedFile] = useState<{
    file: File;
    handle?: FileSystemFileHandle;
  } | null>(null);

  useEffect(() => {
    const storage = new IndexedDbStorageAdapter();
    storage
      .init()
      .then(async () => {
        const clientId = await storage.getClientId();
        const clientLabel = await storage.getClientLabel();
        setRepository(new ProjectRepository(storage, clientId, clientLabel));
      })
      .catch((error) => {
        setInitError(error instanceof Error ? error.message : String(error));
      });
  }, []);

  if (initError) {
    return (
      <Shell error={initError}>
        <div className="error-banner">无法初始化本地存储：{initError}</div>
      </Shell>
    );
  }
  if (!repository) {
    return (
      <Shell>
        <div className="loading-card">
          <span className="spinner" /> 正在加载本地审阅台…
        </div>
      </Shell>
    );
  }
  return (
    <ReviewStation
      repository={repository}
      projectName={projectName}
      setProjectName={setProjectName}
      pickedFile={pickedFile}
      setPickedFile={setPickedFile}
    />
  );
}

function Shell({
  children,
  error,
}: {
  children: React.ReactNode;
  error?: string | null;
}) {
  return (
    <main className="app-shell">
      <header className="app-header">
        <div>
          <h1>本地媒体审阅台</h1>
          <p className="subtitle">
            媒体文件只保留在本机；项目、批注和播放位置通过浏览器本地存储恢复。
          </p>
        </div>
        {!error && (
          <div className="client-pill">
            <strong>离线运行</strong>
            <span>无远程后端 / 无 CDN</span>
          </div>
        )}
      </header>
      {children}
    </main>
  );
}

interface ReviewStationProps {
  repository: ProjectRepository;
  projectName: string;
  setProjectName(value: string): void;
  pickedFile: { file: File; handle?: FileSystemFileHandle } | null;
  setPickedFile: React.Dispatch<
    React.SetStateAction<{ file: File; handle?: FileSystemFileHandle } | null>
  >;
}

function ReviewStation({
  repository,
  projectName,
  setProjectName,
  pickedFile,
  setPickedFile,
}: ReviewStationProps) {
  const station = useReviewStation(repository);
  const seekRef = useRef<(seconds: number) => void>(() => {});
  const conflictIds = useMemo(
    () =>
      new Set<string>(
        station.conflicts.map((conflict) => conflict.annotationId),
      ),
    [station.conflicts],
  );
  const activeSnapshots = repository.current.snapshots
    .filter((snapshot) => !snapshot.withdrawn)
    .map((snapshot) => snapshot.snapshot);
  const [selectedSnapshotId, setSelectedSnapshotId] = useState<string | null>(
    null,
  );
  const clientIdShort = repository.clientId.split("-").slice(-1)[0];

  const pickFile = async () => {
    const picked = await pickMediaFile();
    if (picked) {
      setPickedFile(picked);
      if (!projectName) setProjectName(picked.file.name);
    }
  };

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!pickedFile) return;
    try {
      await station.createProject(
        projectName || pickedFile.file.name,
        pickedFile.file,
        pickedFile.handle,
      );
      setPickedFile(null);
      setProjectName("");
    } catch (error) {
      if (error instanceof StorageQuotaError) {
        setPickedFile((current) =>
          current ? { file: current.file } : current,
        );
      }
    }
  };

  const seekTo = (position: MicrosecondString) => {
    seekRef.current(microsecondsToSeconds(position));
    void station.persistPosition(position);
  };

  return (
    <Shell>
      {station.storageError && (
        <div className="error-banner">{station.storageError}</div>
      )}
      <ConflictPanel
        conflicts={station.conflicts}
        onResolve={station.resolveConflict}
      />
      {!station.activeProjectId ? (
        <div className="home-grid">
          <section className="panel">
            <h2>建立审阅项目</h2>
            <form className="create-form" onSubmit={create}>
              <div className="field">
                <label>项目名称</label>
                <input
                  value={projectName}
                  onChange={(event) => setProjectName(event.target.value)}
                  placeholder="例如：场记 0801 A 机"
                />
              </div>
              <div className="file-drop">
                <strong>选择本机视频或音频</strong>
                <span>{pickedFile ? pickedFile.file.name : "未选择文件"}</span>
                {pickedFile && (
                  <small>
                    {formatBytes(pickedFile.file.size)} ·{" "}
                    {pickedFile.handle
                      ? "文件句柄模式（不复制媒体）"
                      : "Blob 模式（浏览器本地保存）"}
                  </small>
                )}
                <button type="button" onClick={pickFile}>
                  选择文件
                </button>
              </div>
              <button
                className="primary"
                disabled={!pickedFile || station.processing}
              >
                {station.processing ? "处理中…" : "创建项目"}
              </button>
              <p className="project-meta">
                Chromium 浏览器会优先使用文件句柄，避免把大视频写入
                IndexedDB；其他浏览器使用本地 Blob 副本。
              </p>
            </form>
          </section>
          <section className="panel">
            <h2>已有项目</h2>
            {station.loadState === "loading" ? (
              <div className="loading-card">
                <span className="spinner" />
              </div>
            ) : station.projects.length === 0 ? (
              <div className="empty-card">
                空项目：选择媒体后即可建立第一个审阅项目。
              </div>
            ) : (
              <div className="project-list">
                {station.projects.map((record) => (
                  <button
                    className="project-card"
                    key={record.info.id}
                    type="button"
                    onClick={() => station.openProject(record.info.id)}
                  >
                    <strong>{record.info.name}</strong>
                    <span className="project-meta">
                      {record.info.media.name}
                    </span>
                    <span className="project-meta">
                      {record.operationCount} 条操作记录 ·{" "}
                      {new Date(record.updatedAt).toLocaleString()}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>
          <PackagePanel
            repository={repository}
            projectOpen={false}
            onImportComplete={() => station.refresh()}
          />
        </div>
      ) : (
        <div className="review-layout">
          <div className="review-main">
            <section className="panel">
              <div className="controls">
                <strong>{station.activeProjectName}</strong>
                <span className="spacer" />
                <span className="position-readout">
                  {formatMicroseconds(station.position)}
                </span>
                <button type="button" onClick={station.closeProject}>
                  返回项目列表
                </button>
              </div>
            </section>
            <div className="media-wrap">
              {station.mediaState === "loading" && (
                <div className="media-placeholder">
                  <span className="spinner" /> 正在恢复媒体引用…
                </div>
              )}
              {station.mediaState === "external" && (
                <div className="media-placeholder">
                  这是从审批快照派生的脱敏外部审阅包，不包含原始媒体。
                  <br />
                  请直接使用下方时间线定位微秒区间并添加外部反馈；导出反馈包后交回内部项目。
                </div>
              )}
              {station.mediaState === "permission" && (
                <div className="media-placeholder">
                  需要重新授权访问原文件。浏览器会弹出文件权限提示；若未弹出，请重新选择文件。
                </div>
              )}
              {station.mediaState === "unavailable" && (
                <div className="media-placeholder">
                  媒体失效：原文件可能被移动、权限被拒绝，或本地 Blob
                  已被浏览器清除。
                  <br />
                  {station.mediaError}
                </div>
              )}
              {station.media && (
                <MediaPlayer
                  media={station.media}
                  startPosition={station.position}
                  onTimeUpdate={station.reportPlaybackSeconds}
                  onSeek={station.persistPosition}
                  registerSeek={(seek) => {
                    seekRef.current = seek;
                  }}
                />
              )}
            </div>
            <Timeline
              annotations={station.visibleAnnotations}
              snapshots={activeSnapshots}
              position={station.position}
              timelineDuration={repository.current.project?.timelineDuration}
              onSeek={seekTo}
              onSelect={station.setSelectedAnnotationId}
              onSelectSnapshot={setSelectedSnapshotId}
              selectedAnnotationId={station.selectedAnnotationId}
            />
            <ConflictPanel
              conflicts={station.conflicts}
              onResolve={station.resolveConflict}
            />
          </div>
          <aside className="review-sidebar">
            <div className="client-pill">
              <strong>当前窗口：{clientIdShort}</strong>
              <span>客户端 ID：{repository.clientId}</span>
              <span>双窗口冲突会显示来源窗口与时间。</span>
            </div>
            {!repository.isExternalRedactedProject() && (
              <ApprovalPanel
                repository={repository}
                snapshots={repository.current.snapshots}
                selectedId={selectedSnapshotId}
                onSelect={setSelectedSnapshotId}
                onChanged={() => station.refresh()}
              />
            )}
            {repository.isExternalRedactedProject() && (
              <section className="panel">
                <h3>外部反馈说明</h3>
                <p className="project-meta">
                  该项目从审批快照派生，已隐藏原始作者和说明。请围绕时间线新增批注，完成后通过审阅包面板导出反馈包。
                </p>
              </section>
            )}
            <AnnotationList
              annotations={station.visibleAnnotations}
              conflictIds={conflictIds}
              selectedId={station.selectedAnnotationId}
              statusFilter={station.statusFilter}
              tagFilter={station.tagFilter}
              onStatusFilterChange={station.setStatusFilter}
              onTagFilterChange={station.setTagFilter}
              onSelect={station.setSelectedAnnotationId}
              onSeek={(seconds) => seekRef.current(seconds)}
              onDelete={station.deleteAnnotation}
            />
            <section className="panel">
              <AnnotationForm
                currentPosition={station.position}
                onSubmit={station.addAnnotation}
              />
            </section>
            <PackagePanel
              repository={repository}
              projectOpen
              onImportComplete={() => station.refresh()}
            />
            <section className="panel">
              <h3>恢复操作记录</h3>
              <p className="project-meta">
                最近 12 条操作。每条修改在界面更新前先作为完整操作写入本地事务。
              </p>
              <div className="operation-log">
                {station.operations
                  .slice(-12)
                  .reverse()
                  .map((operation) => (
                    <span key={operation.id}>
                      {new Date(operation.wallTime).toLocaleTimeString()} ·{" "}
                      {operation.clientLabel} · {operation.type}
                    </span>
                  ))}
              </div>
            </section>
          </aside>
        </div>
      )}
    </Shell>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}
