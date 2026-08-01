import { useState } from 'react';
import { useStore, useStoreState } from '../store/context';
import { formatTimecode } from '../lib/time';
import type { Microseconds } from '../types';

/**
 * 批注编辑器：以当前播放位置为默认起点/终点创建区间批注。
 * 支持从当前播放头"打标"设置起止点，保证时间始终是微秒字符串。
 */
export function AnnotationEditor() {
  const store = useStore();
  const state = useStoreState();
  const project = state.project!;

  const [startUs, setStartUs] = useState<Microseconds | null>(null);
  const [endUs, setEndUs] = useState<Microseconds | null>(null);
  const [author, setAuthor] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const currentPos = project.playbackPositionUs;
  const resolvedStart = startUs ?? currentPos;

  function captureStart() {
    setStartUs(currentPos);
    setError(null);
  }
  function captureEnd() {
    setEndUs(currentPos);
    setError(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const finalEnd = endUs ?? currentPos;
    try {
      await store.addAnnotation({
        startUs: resolvedStart,
        endUs: finalEnd,
        author: author.trim() || '匿名',
        tags: tagsInput.split(/[,，\s]+/).filter(Boolean),
        note: note.trim(),
      });
      setStartUs(null);
      setEndUs(null);
      setTagsInput('');
      setNote('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <form className="card annotation-editor" onSubmit={handleSubmit}>
      <h3>新建区间批注</h3>
      <div className="range-row">
        <button type="button" className="btn btn-secondary" onClick={captureStart}>
          设为起点
        </button>
        <div className="range-value">
          <span className="range-label">起</span>
          <code>{formatTimecode(resolvedStart)}</code>
        </div>
        <div className="range-value">
          <span className="range-label">止</span>
          <code>{formatTimecode(endUs ?? currentPos)}</code>
        </div>
        <button type="button" className="btn btn-secondary" onClick={captureEnd}>
          设为终点
        </button>
      </div>
      <div className="form-grid">
        <label>
          作者
          <input
            className="text-input"
            value={author}
            onChange={(e) => setAuthor(e.target.value)}
            placeholder="你的名字"
          />
        </label>
        <label>
          标签（逗号分隔）
          <input
            className="text-input"
            value={tagsInput}
            onChange={(e) => setTagsInput(e.target.value)}
            placeholder="如：穿帮, 音效, 字幕"
          />
        </label>
      </div>
      <label>
        备注
        <textarea
          className="text-input"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
          placeholder="描述问题…"
        />
      </label>
      {error && <p className="form-error">{error}</p>}
      <button type="submit" className="btn btn-primary btn-block">
        添加批注
      </button>
    </form>
  );
}
