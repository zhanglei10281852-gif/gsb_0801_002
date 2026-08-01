/** IndexedDB 适配器集成测试（fake-indexeddb）：验证真实后端上的持久化与恢复。 */

import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import type { Annotation } from '../src/lib/types';
import { StorageCore } from '../src/storage/core';
import { IdbBackend } from '../src/storage/idbBackend';

const newAdapter = () => new StorageCore(new IdbBackend());

function ann(projectId: string, id: string): Annotation {
  return {
    id,
    projectId,
    startUs: '500000',
    endUs: '1500000',
    author: '王五',
    status: 'open',
    tags: ['质检'],
    note: 'idb 集成',
    rev: 0,
    updatedAtUs: '0',
    deleted: false,
  };
}

describe('IndexedDB 适配器', () => {
  it('项目/批注/媒体/播放位置跨连接持久化', async () => {
    const a1 = newAdapter();
    const media = new Blob(['fake-video-bytes'], { type: 'video/mp4' });
    const project = await a1.createProject(
      {
        name: 'idb 项目',
        mediaKind: 'video',
        mediaName: 'm.mp4',
        mediaSize: media.size,
        durationUs: '120000000',
      },
      media,
      'tab-A',
    );
    const annId = await a1.allocateAnnotationId(project.id);
    await a1.localMutate(project.id, 'tab-A', 'annotation.put', ann(project.id, annId), null);
    await a1.savePlayback({ projectId: project.id, positionUs: '3000003', updatedAtUs: '0' });
    a1.close();

    // 模拟关闭浏览器后重新打开：全新连接。
    const a2 = newAdapter();
    const projects = await a2.listProjects();
    expect(projects.map((p) => p.id)).toContain(project.id);

    const snap = await a2.loadProject(project.id);
    expect(snap.annotations).toHaveLength(1);
    expect(snap.annotations[0]).toMatchObject({ id: annId, note: 'idb 集成' });
    expect(snap.playback?.positionUs).toBe('3000003');

    const blob = await a2.getMediaBlob(project.id);
    expect(blob.size).toBe(media.size);
    a2.close();
  });

  it('pending op 在真实 IDB 上崩溃后由新连接重放', async () => {
    const a1 = newAdapter();
    const project = await a1.createProject(
      { name: 'crash', mediaKind: 'audio', mediaName: 'a.wav', mediaSize: 1, durationUs: '10000000' },
      new Blob(['x']),
      'tab-A',
    );
    const annId = await a1.allocateAnnotationId(project.id);
    // 只写 WAL，不应用 —— 模拟浏览器此时被系统结束。
    await a1.appendOp(project.id, 'tab-A', 'annotation.put', ann(project.id, annId), null);
    a1.close();

    const a2 = newAdapter();
    const snap = await a2.loadProject(project.id); // loadProject 内部先 recover
    expect(snap.annotations).toHaveLength(1);
    expect(snap.annotations[0].id).toBe(annId);
    a2.close();
  });
});
