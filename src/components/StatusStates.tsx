export function BootScreen() {
  return (
    <div className="state-screen">
      <div className="state-card">
        <div className="spinner" aria-hidden="true" />
        <h2>正在启动本地审阅台</h2>
        <p>正在打开浏览器本地数据库，所有数据仅保存在你的设备上。</p>
      </div>
    </div>
  );
}

export function ProcessingOverlay({ label = '处理中…' }: { label?: string }) {
  return (
    <div className="overlay" role="status" aria-live="polite">
      <div className="overlay-card">
        <div className="spinner" aria-hidden="true" />
        <span>{label}</span>
      </div>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="state-screen">
      <div className="state-card state-empty">
        <div className="state-icon" aria-hidden="true">
          ◌
        </div>
        <h2>{title}</h2>
        <p>{description}</p>
        {children}
      </div>
    </div>
  );
}

export function MediaMissingState({ onRelink }: { onRelink: (file: File) => void }) {
  return (
    <div className="state-screen">
      <div className="state-card state-warning">
        <div className="state-icon" aria-hidden="true">
          ⚠
        </div>
        <h2>媒体文件已失效</h2>
        <p>
          原媒体文件未被持久化（可能因为存储空间不足或以无持久化方式创建）。
          批注与播放位置仍然保留，请重新选择同一本地媒体文件以继续审阅。
        </p>
        <label className="btn btn-primary">
          重新选择媒体文件
          <input
            type="file"
            accept="video/*,audio/*"
            className="hidden-file-input"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onRelink(f);
              e.currentTarget.value = '';
            }}
          />
        </label>
      </div>
    </div>
  );
}

export function QuotaState({ message }: { message: string }) {
  return (
    <div className="state-screen">
      <div className="state-card state-error">
        <div className="state-icon" aria-hidden="true">
          ▣
        </div>
        <h2>本地存储空间不足</h2>
        <p>{message}</p>
        <p className="muted">
          你可以删除不再需要的项目，或在浏览器设置中清理本站数据后重试。
          已保存的批注不会丢失。
        </p>
      </div>
    </div>
  );
}

export function FatalState({ message }: { message: string }) {
  return (
    <div className="state-screen">
      <div className="state-card state-error">
        <div className="state-icon" aria-hidden="true">
          ✕
        </div>
        <h2>发生错误</h2>
        <p>{message}</p>
      </div>
    </div>
  );
}

export function WarningBanner({ message }: { message: string }) {
  return <div className="banner banner-warning">⚠ {message}</div>;
}

export function ErrorBanner({ message }: { message: string }) {
  return <div className="banner banner-error">✕ {message}</div>;
}
