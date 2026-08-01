import { useEffect, useRef, useState } from "react";
import type { ProjectRepository } from "../services/ProjectRepository";
import {
  InvalidPackageError,
  downloadPackage,
  parsePackage,
} from "../services/reviewPackageService";
import { computeSha256 } from "../media/fingerprint";
import { resolveStoredMedia } from "../media/mediaService";
import { getPackageKind } from "../services/externalPackageService";
import type {
  ImportController,
  ImportProgress,
} from "../services/importController";
import type { ReviewPackage } from "../model/reviewPackage";

interface PackagePanelProps {
  repository: ProjectRepository;
  projectOpen: boolean;
  onImportComplete(): void;
}

type ImportWizardState =
  | { phase: "idle" }
  | { phase: "parsing" }
  | {
      phase: "preview";
      reviewPackage: ReviewPackage;
      newCount: number;
      existingCount: number;
      reason?: string;
      canImport: boolean;
      lineage: {
        common: number;
        localOnly: number;
        incomingOnly: number;
        approvedSnapshotId: string | null;
        diffCount: number;
      };
    }
  | {
      phase: "importing";
      controller: ImportController;
      progress: ImportProgress;
    }
  | { phase: "done"; message: string; conflicts: number }
  | { phase: "error"; message: string };

export function PackagePanel({
  repository,
  projectOpen,
  onImportComplete,
}: PackagePanelProps) {
  const [exporting, setExporting] = useState(false);
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [wizard, setWizard] = useState<ImportWizardState>({ phase: "idle" });
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (wizard.phase !== "importing") return;
    const controller = wizard.controller;
    const unsubscribe = controller.subscribe((progress) => {
      setWizard((current) =>
        current.phase === "importing" ? { ...current, progress } : current,
      );
    });
    return unsubscribe;
  }, [wizard]);

  const isExternal = repository.isExternalRedactedProject();

  const handleExport = async () => {
    setExporting(true);
    setExportMessage(null);
    try {
      let reviewPackage: ReviewPackage;
      if (isExternal) {
        const fingerprint = `external-${Date.now()}`;
        reviewPackage = repository.exportPackage({
          algorithm: "sha-256",
          value: fingerprint,
        });
        downloadPackage(reviewPackage);
        setExportMessage(
          `已导出外部反馈包，包含 ${reviewPackage.operations.length} 条操作记录。该包将作为分支接回原项目谱系。`,
        );
        return;
      }
      const stored = await repository.getMedia();
      if (!stored) throw new Error("没有可用的媒体引用，无法计算指纹");
      const blob = stored.blob;
      let fingerprintValue: string;
      if (blob) {
        fingerprintValue = await computeSha256(blob);
      } else if (stored.handle) {
        const resolved = await resolveStoredMedia(stored);
        if (resolved.permissionState !== "ready" || !resolved.url) {
          throw new Error("无法读取原文件以计算指纹，请重新授权或选择文件");
        }
        const response = await fetch(resolved.url);
        const mediaBlob = await response.blob();
        fingerprintValue = await computeSha256(mediaBlob);
        resolved.revoke();
      } else {
        throw new Error("没有可计算指纹的媒体内容");
      }
      reviewPackage = repository.exportPackage({
        algorithm: "sha-256",
        value: fingerprintValue,
      });
      downloadPackage(reviewPackage);
      setExportMessage(
        `已导出审阅包，包含 ${reviewPackage.operations.length} 条操作记录，媒体指纹 SHA-256:${fingerprintValue.slice(0, 12)}…`,
      );
    } catch (error) {
      setExportMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setExporting(false);
    }
  };

  const handlePickImportFile = () => {
    fileInputRef.current?.click();
  };

  const handleFileSelected = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setWizard({ phase: "parsing" });
    try {
      const parsed = await parsePackage(file);
      const preview = await repository.previewImport(parsed.package);
      const lineage = projectOpen
        ? repository.analyzeIncomingPackage(parsed.package)
        : null;
      setWizard({
        phase: "preview",
        reviewPackage: parsed.package,
        newCount: preview.newCount,
        existingCount: preview.existingCount,
        reason: preview.reason,
        canImport: preview.canImport,
        lineage: {
          common: lineage?.commonAncestorCount ?? 0,
          localOnly: lineage?.localOnlyCount ?? 0,
          incomingOnly: lineage?.incomingOnlyCount ?? 0,
          approvedSnapshotId: lineage?.latestApprovedSnapshotId ?? null,
          diffCount: lineage?.diffsAgainstApproved?.diffs.length ?? 0,
        },
      });
    } catch (error) {
      const message =
        error instanceof InvalidPackageError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      setWizard({ phase: "error", message });
    } finally {
      event.target.value = "";
    }
  };

  const startImport = async () => {
    if (wizard.phase !== "preview") return;
    try {
      const controller = await repository.createImportController(
        wizard.reviewPackage,
      );
      setWizard({
        phase: "importing",
        controller,
        progress: {
          phase: "running",
          applied: 0,
          total: wizard.reviewPackage.operations.length,
          skipped: 0,
        },
      });
      const result = await controller.start();
      setWizard({
        phase: "done",
        message: `导入完成：新增 ${result.result.imported} 条，跳过 ${result.result.skipped} 条已存在记录`,
        conflicts: result.conflicts.length,
      });
      onImportComplete();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setWizard((current) =>
        current.phase === "importing"
          ? { phase: "error", message: current.progress.error ?? message }
          : { phase: "error", message },
      );
    }
  };

  const resumeImport = async () => {
    if (wizard.phase !== "importing") return;
    try {
      const result = await wizard.controller.resume();
      setWizard({
        phase: "done",
        message: `导入完成：新增 ${result.result.imported} 条，跳过 ${result.result.skipped} 条`,
        conflicts: result.conflicts.length,
      });
      onImportComplete();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setWizard((current) =>
        current.phase === "importing"
          ? { phase: "error", message: current.progress.error ?? message }
          : { phase: "error", message },
      );
    }
  };

  const pauseImport = () => {
    if (wizard.phase === "importing") wizard.controller.pause();
  };

  const abortImport = () => {
    if (wizard.phase === "importing") wizard.controller.abort();
    setWizard({ phase: "idle" });
  };

  return (
    <section className="panel">
      <h3>审阅包交接</h3>
      <p className="project-meta">
        导出的审阅包仅包含项目元数据、媒体指纹和完整操作记录，不含媒体本体。
      </p>
      <div className="controls">
        <button
          type="button"
          onClick={handleExport}
          disabled={!projectOpen || exporting}
        >
          {exporting ? "计算指纹并导出…" : "导出审阅包"}
        </button>
        <button type="button" onClick={handlePickImportFile}>
          导入审阅包
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          style={{ display: "none" }}
          onChange={handleFileSelected}
        />
      </div>
      {exportMessage && <p className="project-meta">{exportMessage}</p>}

      {wizard.phase === "parsing" && (
        <div className="media-state">
          <span className="spinner" /> 正在校验审阅包…
        </div>
      )}

      {wizard.phase === "preview" && (
        <div className="conflict-card">
          <strong>
            来源：{wizard.reviewPackage.manifest.exporter.clientLabel}
          </strong>
          <span>
            导出时间：
            {new Date(
              wizard.reviewPackage.manifest.exportedAt,
            ).toLocaleString()}
          </span>
          <span>项目：{wizard.reviewPackage.manifest.project.name}</span>
          <span>媒体：{wizard.reviewPackage.manifest.project.media.name}</span>
          <span>
            指纹：SHA-256{" "}
            {wizard.reviewPackage.manifest.mediaFingerprint.value.slice(0, 16)}…
          </span>
          <span>
            包类型：
            {getPackageKind(wizard.reviewPackage) === "redacted"
              ? "脱敏外部审阅包"
              : getPackageKind(wizard.reviewPackage) === "redacted-feedback"
                ? "外部反馈回流包"
                : "完整审阅包"}
          </span>
          <span>
            操作记录：{wizard.reviewPackage.operations.length} 条（新增{" "}
            {wizard.newCount}，已存在 {wizard.existingCount}）
          </span>
          <span>
            谱系：共同祖先 {wizard.lineage.common} 条，本地独有{" "}
            {wizard.lineage.localOnly} 条， 传入独有{" "}
            {wizard.lineage.incomingOnly} 条
          </span>
          {wizard.lineage.approvedSnapshotId && (
            <span>
              已批准快照：
              {wizard.lineage.approvedSnapshotId.split("_").slice(-1)[0]}，
              与该快照差异 {wizard.lineage.diffCount} 项
            </span>
          )}
          {wizard.reason && <p className="project-meta">{wizard.reason}</p>}
          {wizard.lineage.diffCount > 0 && (
            <p className="project-meta">
              该审阅包基于旧版本制作，将作为分支合并；合并后会标出与已批准快照的差异，不会覆盖当前项目。
            </p>
          )}
          <div className="controls">
            <button
              className="primary"
              type="button"
              onClick={startImport}
              disabled={!wizard.canImport}
            >
              开始导入
            </button>
            <button type="button" onClick={() => setWizard({ phase: "idle" })}>
              取消
            </button>
          </div>
        </div>
      )}

      {wizard.phase === "importing" && (
        <div className="conflict-card">
          <strong>正在导入…</strong>
          <progress
            max={wizard.progress.total || 1}
            value={wizard.progress.applied}
            style={{ width: "100%" }}
          />
          <span>{wizard.progress.message}</span>
          <span>
            已应用 {wizard.progress.applied} / {wizard.progress.total}
          </span>
          <div className="controls">
            <button
              type="button"
              onClick={pauseImport}
              disabled={wizard.progress.phase !== "running"}
            >
              暂停
            </button>
            <button
              type="button"
              onClick={resumeImport}
              disabled={wizard.progress.phase !== "paused"}
            >
              继续
            </button>
            <button className="danger" type="button" onClick={abortImport}>
              取消
            </button>
          </div>
        </div>
      )}

      {wizard.phase === "done" && (
        <div className="conflict-card">
          <strong>{wizard.message}</strong>
          {wizard.conflicts > 0 && (
            <p className="project-meta">
              导入后检测到 {wizard.conflicts}{" "}
              个需要人工处理的冲突，请在冲突面板中处理。
            </p>
          )}
          <button type="button" onClick={() => setWizard({ phase: "idle" })}>
            完成
          </button>
        </div>
      )}

      {wizard.phase === "error" && (
        <div className="error-banner">
          <strong>导入失败：</strong>
          {wizard.message}
          <div className="controls">
            <button type="button" onClick={() => setWizard({ phase: "idle" })}>
              关闭
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
