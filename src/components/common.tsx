/** 通用小组件与各状态屏。 */

import type { AnnotationStatus } from '../lib/types';

export const STATUS_LABEL: Record<AnnotationStatus, string> = {
  open: '待处理',
  'in-review': '复核中',
  resolved: '已解决',
};

export function StatusBadge({ status }: { status: AnnotationStatus }) {
  return <span className={`badge badge-${status}`}>{STATUS_LABEL[status]}</span>;
}

export function LoadingScreen({ text }: { text: string }) {
  return (
    <div className="screen screen-center">
      <div className="spinner" aria-hidden />
      <p className="muted">{text}</p>
    </div>
  );
}

export function FatalScreen({ message, onBack }: { message: string; onBack?: () => void }) {
  return (
    <div className="screen screen-center">
      <h2>出现错误</h2>
      <p className="muted">{message}</p>
      {onBack && (
        <button className="btn" onClick={onBack}>
          返回项目列表
        </button>
      )}
    </div>
  );
}

export function StorageFullScreen({
  usage,
  quota,
  onBack,
}: {
  usage: number | null;
  quota: number | null;
  onBack: () => void;
}) {
  const fmt = (n: number) => (n / 1024 / 1024).toFixed(1) + ' MB';
  return (
    <div className="screen screen-center">
      <h2>本地存储空间不足</h2>
      <p className="muted">
        浏览器无法写入更多数据。请清理浏览器站点数据、删除不再需要的审阅项目，或改用更小的媒体文件。
      </p>
      {usage !== null && quota !== null && (
        <p className="muted">
          当前已用 {fmt(usage)} / 配额约 {fmt(quota)}
        </p>
      )}
      <button className="btn" onClick={onBack}>
        返回项目列表
      </button>
    </div>
  );
}
