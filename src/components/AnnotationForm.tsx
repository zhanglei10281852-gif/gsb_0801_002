import { useState } from 'react';
import type { AnnotationStatus } from '../model/annotations';
import type { MicrosecondString } from '../model/time';

interface AnnotationFormProps {
  currentPosition: MicrosecondString;
  onSubmit(input: {
    start: string;
    end: string;
    author: string;
    status: AnnotationStatus;
    tags: string[];
    body: string;
  }): Promise<void>;
}

const STATUSES: AnnotationStatus[] = ['draft', 'open', 'resolved', 'rejected'];

export function AnnotationForm({ currentPosition, onSubmit }: AnnotationFormProps) {
  const [start, setStart] = useState<string>(currentPosition);
  const [end, setEnd] = useState<string>(currentPosition);
  const [author, setAuthor] = useState('');
  const [status, setStatus] = useState<AnnotationStatus>('open');
  const [tags, setTags] = useState('');
  const [body, setBody] = useState('');
  const [saving, setSaving] = useState(false);

  const useCurrentForStart = () => setStart(currentPosition);
  const useCurrentForEnd = () => setEnd(currentPosition);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await onSubmit({
        start,
        end,
        author,
        status,
        tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean),
        body
      });
      setBody('');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="form-grid" onSubmit={submit}>
      <h3>新增区间批注</h3>
      <div className="inline-time">
        <div className="field">
          <label>开始（微秒）</label>
          <input value={start} inputMode="numeric" onChange={(event) => setStart(event.target.value)} required />
        </div>
        <button type="button" onClick={useCurrentForStart}>设为当前</button>
        <div className="field">
          <label>结束（微秒）</label>
          <input value={end} inputMode="numeric" onChange={(event) => setEnd(event.target.value)} required />
        </div>
      </div>
      <button type="button" onClick={useCurrentForEnd}>把结束设为当前位置</button>
      <div className="field">
        <label>作者</label>
        <input value={author} onChange={(event) => setAuthor(event.target.value)} placeholder="留空则使用当前窗口名称" />
      </div>
      <div className="field">
        <label>状态</label>
        <select value={status} onChange={(event) => setStatus(event.target.value as AnnotationStatus)}>
          {STATUSES.map((item) => (
            <option key={item} value={item}>{item}</option>
          ))}
        </select>
      </div>
      <div className="field">
        <label>标签（逗号分隔）</label>
        <input value={tags} onChange={(event) => setTags(event.target.value)} placeholder="现场音,颜色,字幕" />
      </div>
      <div className="field">
        <label>批注内容</label>
        <textarea value={body} onChange={(event) => setBody(event.target.value)} placeholder="记录问题、修改意见或复核说明" />
      </div>
      <button className="primary" disabled={saving}>{saving ? '保存中…' : '添加批注'}</button>
    </form>
  );
}
