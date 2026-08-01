/**
 * 版本比较：两个批注集合（如审批快照 vs 当前状态）的差异。
 * 所有定位输出沿用整数微秒字符串约定，不做任何浮点转换。
 */

import { cmpUs } from './time';
import type { Annotation } from './types';

export type DiffKind = 'added' | 'removed' | 'modified';

export interface FieldChange {
  field: 'range' | 'status' | 'tags' | 'note' | 'author';
  /** 展示用原值（时间区间保持微秒字符串）。 */
  from: string;
  to: string;
}

export interface DiffEntry {
  annotationId: string;
  kind: DiffKind;
  /** added/removed 时只有一侧有值。 */
  base?: Annotation;
  target?: Annotation;
  changes: FieldChange[];
}

export interface DiffSummary {
  added: number;
  removed: number;
  modified: number;
}

export function diffAnnotations(base: Annotation[], target: Annotation[]): DiffEntry[] {
  const baseById = new Map(base.filter((a) => !a.deleted).map((a) => [a.id, a]));
  const targetById = new Map(target.filter((a) => !a.deleted).map((a) => [a.id, a]));
  const entries: DiffEntry[] = [];

  for (const [id, t] of targetById) {
    const b = baseById.get(id);
    if (!b) {
      entries.push({ annotationId: id, kind: 'added', target: t, changes: [] });
      continue;
    }
    const changes = fieldChanges(b, t);
    if (changes.length > 0) {
      entries.push({ annotationId: id, kind: 'modified', base: b, target: t, changes });
    }
  }
  for (const [id, b] of baseById) {
    if (!targetById.has(id)) {
      entries.push({ annotationId: id, kind: 'removed', base: b, changes: [] });
    }
  }
  // 稳定排序：按比较目标（或原值）的开始时间微秒升序
  return entries.sort((x, y) => {
    const ax = (x.target ?? x.base)!.startUs;
    const ay = (y.target ?? y.base)!.startUs;
    return cmpUs(ax, ay);
  });
}

function fieldChanges(b: Annotation, t: Annotation): FieldChange[] {
  const out: FieldChange[] = [];
  if (b.startUs !== t.startUs || b.endUs !== t.endUs) {
    out.push({ field: 'range', from: `${b.startUs}→${b.endUs}`, to: `${t.startUs}→${t.endUs}` });
  }
  if (b.status !== t.status) out.push({ field: 'status', from: b.status, to: t.status });
  if (b.tags.join('') !== t.tags.join('')) {
    out.push({ field: 'tags', from: b.tags.join(', '), to: t.tags.join(', ') });
  }
  if (b.note !== t.note) out.push({ field: 'note', from: b.note, to: t.note });
  if (b.author !== t.author) out.push({ field: 'author', from: b.author, to: t.author });
  return out;
}

export function summarizeDiff(entries: DiffEntry[]): DiffSummary {
  return {
    added: entries.filter((e) => e.kind === 'added').length,
    removed: entries.filter((e) => e.kind === 'removed').length,
    modified: entries.filter((e) => e.kind === 'modified').length,
  };
}
