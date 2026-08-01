/** 导入对话框：展示包来源、进度，支持暂停/继续/取消。 */

import { useEffect, useRef, useState } from 'react';
import { diffAnnotations, summarizeDiff, type DiffSummary } from '../lib/diff';
import { canonicalStringify, sha256HexOfText } from '../lib/hash';
import type { ImportRecord } from '../lib/types';
import type { ImportLineage, StorageAdapter } from '../storage/adapter';
import { PackageImporter, type ImportProgress } from '../transfer/importer';
import type { ReviewPackage } from '../transfer/package';

interface Provenance {
  ok: boolean;
  label?: string;
  reason?: string;
}

interface Props {
  adapter: StorageAdapter;
  file: File;
  onClose: (changed: boolean) => void;
  onOpenProject: (projectId: string) => void;
}

type Stage = 'validating' | 'invalid' | 'ready' | 'importing' | 'done' | 'error';

export function ImportDialog({ adapter, file, onClose, onOpenProject }: Props) {
  const importerRef = useRef<PackageImporter | null>(null);
  if (!importerRef.current) importerRef.current = new PackageImporter(adapter);
  const importer = importerRef.current;

  const [stage, setStage] = useState<Stage>('validating');
  const [pkg, setPkg] = useState<ReviewPackage | null>(null);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [resumeRecord, setResumeRecord] = useState<ImportRecord | null>(null);
  const [lineage, setLineage] = useState<ImportLineage | null>(null);
  const [provenance, setProvenance] = useState<Provenance | null>(null);
  const [approvalDiff, setApprovalDiff] = useState<{ label: string; summary: DiffSummary } | null>(
    null,
  );
  const [message, setMessage] = useState<string | null>(null);
  const changedRef = useRef(false);

  useEffect(() => {
    void (async () => {
      try {
        const text = await file.text();
        const parsed = await importer.inspect(text);
        setPkg(parsed);
        const [existing, lin] = await Promise.all([
          adapter.getImportRecord(parsed.packageId),
          adapter.analyzeImport(parsed),
        ]);
        setResumeRecord(existing);
        setLineage(lin);
        // 脱敏反馈包：验证其来源审批快照是否属于本机项目且内容未被掉包
        if (parsed.sanitized) {
          setProvenance(await verifyProvenance(adapter, parsed, lin.hasProject));
        }
        setStage('ready');
      } catch (err) {
        setMessage(err instanceof Error ? err.message : String(err));
        setStage('invalid');
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file]);

  const start = async () => {
    if (!pkg) return;
    setStage('importing');
    const final = await importer.run(pkg, {
      onProgress: (p) => setProgress(p),
    });
    if (final.stage === 'done') {
      changedRef.current = true;
      // 与已批准快照的差异（包含本机已有修改与本次合入的分支修改）
      try {
        const snap = await adapter.loadProject(pkg!.project.id);
        const active = snap.approvals
          .filter((a) => a.status === 'active')
          .sort((a, b) => (a.createdAtUs < b.createdAtUs ? 1 : -1))[0];
        if (active) {
          const summary = summarizeDiff(diffAnnotations(active.annotations, snap.annotations));
          setApprovalDiff({ label: active.label, summary });
        }
      } catch {
        /* 差异提示失败不影响导入结果 */
      }
      setStage('done');
    } else if (final.stage === 'error') {
      setMessage(final.error ?? '导入失败');
      setStage('error');
    } else {
      // 暂停：回到 ready，可继续或取消
      setResumeRecord(final.record);
      setStage('ready');
    }
  };

  const cancel = async () => {
    if (!pkg) return;
    await adapter.cancelImport(pkg.packageId);
    changedRef.current = true;
    onClose(true);
  };

  const pct =
    progress && progress.totalOps > 0
      ? Math.round((progress.doneOps / progress.totalOps) * 100)
      : progress?.stage === 'done'
        ? 100
        : 0;

  return (
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label="导入审阅包">
      <div className="dialog">
        <h2>导入审阅包</h2>

        {stage === 'validating' && <p className="muted">正在校验审阅包完整性与指纹…</p>}

        {stage === 'invalid' && (
          <>
            <p className="error-text">{message}</p>
            <p className="muted">未对本机数据做任何修改。</p>
            <div className="actions-row">
              <button className="btn" onClick={() => onClose(false)}>
                关闭
              </button>
            </div>
          </>
        )}

        {pkg && stage !== 'validating' && stage !== 'invalid' && (
          <div className="pkg-info">
            <p>
              <strong>{pkg.project.name}</strong>（{pkg.media.kind === 'video' ? '视频' : '音频'} ·{' '}
              {pkg.media.name}）
            </p>
            <p className="muted">
              来源机器 {pkg.origin.machineId} · 导出于{' '}
              {new Date(Number(BigInt(pkg.exportedAtUs) / 1000n)).toLocaleString()} · 操作记录{' '}
              {pkg.ops.length} 条 · 媒体指纹{' '}
              {pkg.media.sha256 ? `${pkg.media.sha256.slice(0, 12)}…` : '缺失（导入后需人工核对媒体）'}
            </p>
            {resumeRecord && (
              <p className="muted">
                检测到此包的未完成导入：已从 {resumeRecord.nextIndex}/{resumeRecord.totalOps} 处继续，
                不会重复写入。
              </p>
            )}
            {lineage && !lineage.hasProject && <p className="muted">谱系：本机首次导入该项目。</p>}
            {lineage?.hasProject && lineage.ancestorIndex < 0 && (
              <p className="muted">谱系：未发现共同历史，包内操作将逐条与本机现状比对。</p>
            )}
            {lineage?.hasProject && lineage.ancestorIndex >= 0 && (
              <p className="muted">
                谱系：共同祖先为第 {lineage.ancestorIndex + 1} 条操作 · 本机另有{' '}
                {lineage.localOnlyCount} 条 · 包带来 {lineage.incomingCount} 条新修改。
                {lineage.incomingCount > 0
                  ? '将作为分支合并：干净部分直接合入，与已批准快照或本机修改冲突的部分交由人工处理，不会覆盖当前项目。'
                  : '包内没有本机缺失的修改，导入为空操作（幂等）。'}
              </p>
            )}
            {pkg.sanitized && provenance && (
              <p className={provenance.ok ? 'muted' : 'error-text'}>
                {provenance.ok
                  ? `脱敏反馈包：来源已验证，确系审批快照「${provenance.label}」的派生物，反馈将接回原项目谱系，已批准快照保持不变。`
                  : `脱敏包来源验证失败：${provenance.reason}。请确认无误后再导入。`}
              </p>
            )}
          </div>
        )}

        {stage === 'ready' && (
          <div className="actions-row">
            <button className="btn btn-primary" onClick={() => void start()}>
              {resumeRecord ? '继续导入' : '开始导入'}
            </button>
            {resumeRecord?.createdProject && (
              <button className="btn btn-danger" onClick={() => void cancel()}>
                取消并清理已导入部分
              </button>
            )}
            <button className="btn" onClick={() => onClose(changedRef.current)}>
              关闭
            </button>
          </div>
        )}

        {stage === 'importing' && (
          <>
            <div className="progress-track" aria-label="导入进度">
              <div className="progress-fill" style={{ width: `${pct}%` }} />
            </div>
            <p className="muted">
              正在导入操作记录 {progress?.doneOps ?? 0}/{progress?.totalOps ?? 0}（{pct}%）
            </p>
            <div className="actions-row">
              <button className="btn" onClick={() => importer.pause()}>
                暂停（稍后重新选择同一文件可继续）
              </button>
            </div>
          </>
        )}

        {stage === 'done' && pkg && (
          <>
            <p>导入完成。</p>
            {progress && progress.conflicts > 0 ? (
              <p className="error-text">
                有 {progress.conflicts} 处并发冲突需要人工处理：双方版本都已完整保留，
                请在打开项目后到「冲突」面板选择保留哪一份。
              </p>
            ) : (
              <p className="muted">没有产生冲突。</p>
            )}
            {approvalDiff && (
              <p className={approvalDiff.summary.added + approvalDiff.summary.modified + approvalDiff.summary.removed > 0 ? 'error-text' : 'muted'}>
                与已批准快照「{approvalDiff.label}」的差异：新增 {approvalDiff.summary.added} · 修改{' '}
                {approvalDiff.summary.modified} · 删除 {approvalDiff.summary.removed}
                （打开项目后可在「审批」面板查看逐条对比并跳回时间线）。
              </p>
            )}
            <div className="actions-row">
              <button className="btn btn-primary" onClick={() => onOpenProject(pkg.project.id)}>
                打开项目
              </button>
              <button className="btn" onClick={() => onClose(true)}>
                关闭
              </button>
            </div>
          </>
        )}

        {stage === 'error' && (
          <>
            <p className="error-text">{message}</p>
            <p className="muted">
              失败的数据块已整体回滚；解决原因（如清理存储空间）后重新选择同一文件即可继续。
            </p>
            <div className="actions-row">
              <button className="btn" onClick={() => setStage('ready')}>
                返回
              </button>
              <button className="btn" onClick={() => onClose(changedRef.current)}>
                关闭
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** 验证脱敏反馈包：来源审批在本机存在且快照内容哈希一致。 */
async function verifyProvenance(
  adapter: StorageAdapter,
  pkg: ReviewPackage,
  hasProject: boolean,
): Promise<Provenance> {
  const origin = pkg.sanitized!;
  if (!hasProject) {
    return { ok: false, reason: '本机没有对应项目，无法核对来源审批快照' };
  }
  try {
    const snap = await adapter.loadProject(pkg.project.id);
    const approval = snap.approvals.find((a) => a.id === origin.approvalId);
    if (!approval) return { ok: false, reason: '本机找不到来源审批快照' };
    const hash = await sha256HexOfText(canonicalStringify(approval.annotations));
    if (hash !== origin.snapshotHash) {
      return { ok: false, reason: '快照哈希不匹配，包内容可能并非源自本机审批' };
    }
    return { ok: true, label: approval.label };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
