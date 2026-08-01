import { IdAllocator, newId } from './ids';
import {
  type AnnotationPatch,
  type Operation,
} from './oplog';
import { reduce, type Conflict } from './reducer';
import type { Annotation, Project, AnnotationStatus } from './model';
import type { Micros } from './micros';
import type { StorageAdapter } from '../storage/StorageAdapter';
import type { CrossWindowChannel } from './channel';

/**
 * ProjectSession
 * -----------------------------------------------------------------------------
 * The single orchestration point between the UI and everything durable. It:
 *   1. assigns each new op a seq = max(seen)+1 (Lamport clock), so ops authored
 *      in different windows still merge into a deterministic total order;
 *   2. appends the op atomically via the storage adapter (one op = one commit);
 *   3. re-reads + re-reduces the log to a fresh Project + Conflict list;
 *   4. broadcasts a notification so peer windows re-sync.
 *
 * The UI never constructs ops or touches storage itself — it calls the intent
 * methods here (createAnnotation, updateAnnotation, …). This keeps the write
 * model, conflict detection and id allocation in one auditable place.
 */

export interface SessionState {
  project: Project | null;
  conflicts: Conflict[];
}

export type SessionListener = (state: SessionState) => void;

export class ProjectSession {
  private ops: Operation[] = [];
  private maxSeq = 0;
  private ids: IdAllocator;
  private listeners = new Set<SessionListener>();
  private unsub: (() => void) | null = null;
  private state: SessionState = { project: null, conflicts: [] };

  constructor(
    public readonly projectId: string,
    /** This window's stable session id — used as op origin + id namespace. */
    public readonly origin: string,
    public readonly author: string,
    private readonly storage: StorageAdapter,
    private readonly channel: CrossWindowChannel,
  ) {
    this.ids = new IdAllocator(origin);
  }

  /** Load the persisted log, reduce it, and start listening for peer updates. */
  async load(): Promise<SessionState> {
    this.ops = await this.storage.readLog(this.projectId);
    this.recompute();
    this.unsub = this.channel.subscribe((msg) => {
      if (msg.projectId === this.projectId && msg.origin !== this.origin) {
        // A peer window appended; pull the log and re-reduce. Fire and forget;
        // errors just mean we retry on the next event.
        void this.resync();
      }
    });
    return this.state;
  }

  /** Re-read the durable log (used after peer edits) and re-reduce. */
  async resync(): Promise<SessionState> {
    this.ops = await this.storage.readLog(this.projectId);
    this.recompute();
    return this.state;
  }

  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  getState(): SessionState {
    return this.state;
  }

  /** The raw ordered op log — used to build an export package. */
  getOps(): Operation[] {
    return [...this.ops];
  }

  get project(): Project | null {
    return this.state.project;
  }

  get conflicts(): Conflict[] {
    return this.state.conflicts;
  }

  // --- Intent methods (the only write API the UI uses) ---------------------

  async createProject(name: string): Promise<void> {
    await this.append({
      kind: 'project.create',
      projectId: this.projectId,
      projectName: name,
      ...this.envelope(),
    });
  }

  async attachMedia(media: {
    name: string;
    mime: string;
    size: number;
    lastModified: number;
    kind: 'video' | 'audio';
  }): Promise<string> {
    const mediaId = newId();
    await this.append({
      kind: 'media.attach',
      media: { id: mediaId, ...media },
      ...this.envelope(),
    });
    return mediaId;
  }

  async setMediaDuration(mediaId: string, durationMicros: Micros): Promise<void> {
    await this.append({
      kind: 'media.duration',
      mediaId,
      durationMicros,
      ...this.envelope(),
    });
  }

  async setPlayhead(position: Micros): Promise<void> {
    await this.append({ kind: 'playhead.set', position, ...this.envelope() });
  }

  async createAnnotation(input: {
    start: Micros;
    end: Micros;
    status: AnnotationStatus;
    tags: string[];
    body: string;
  }): Promise<string> {
    const annotationId = this.ids.next();
    await this.append({
      kind: 'annotation.create',
      annotationId,
      start: input.start,
      end: input.end,
      status: input.status,
      tags: input.tags,
      body: input.body,
      ...this.envelope(),
    });
    return annotationId;
  }

  async updateAnnotation(annotationId: string, patch: AnnotationPatch): Promise<void> {
    const ann = this.requireAnnotation(annotationId);
    await this.append({
      kind: 'annotation.update',
      annotationId,
      baseRev: ann.rev,
      patch,
      ...this.envelope(),
    });
  }

  async deleteAnnotation(annotationId: string): Promise<void> {
    const ann = this.requireAnnotation(annotationId);
    await this.append({
      kind: 'annotation.delete',
      annotationId,
      baseRev: ann.rev,
      ...this.envelope(),
    });
  }

  /** Resolve a surfaced conflict, either keeping current or applying a patch. */
  async resolveConflict(
    conflict: Conflict,
    resolution: 'keep-current' | 'apply',
    patch?: AnnotationPatch,
  ): Promise<void> {
    await this.append({
      kind: 'conflict.resolve',
      conflictOpId: conflict.opId,
      annotationId: conflict.annotationId,
      resolution,
      patch,
      ...this.envelope(),
    });
  }

  /**
   * Freeze the current state into an immutable approval snapshot. Returns the
   * new approvalId. Anchored to the current appliedSeq so it points to an exact
   * log frontier. The CONTENT approved (annotations + media) is captured here,
   * at approval time on the approver's machine, and carried inside the op — so
   * the reducer stores exactly what was seen rather than re-deriving it from
   * replay position. This keeps the snapshot immutable even if a package built
   * from an older version is merged in later with lower-seq ops.
   */
  async approve(label: string, note: string): Promise<string> {
    const approvalId = `apr-${newId()}`;
    const project = this.state.project;
    const basedOnSeq = project?.appliedSeq ?? 0;
    // Deep copy the live annotations + media so nothing shared with the live
    // state can later mutate the frozen payload. Time points stay canonical
    // integer micros (plain string clone).
    const annotations: Record<string, Annotation> = {};
    for (const [id, a] of Object.entries(project?.annotations ?? {})) {
      annotations[id] = { ...a, tags: [...a.tags] };
    }
    const media = project?.media ? { ...project.media } : null;
    await this.append({
      kind: 'approval.create',
      approvalId,
      label,
      note,
      basedOnSeq,
      annotations,
      media,
      ...this.envelope(),
    });
    return approvalId;
  }

  /** Withdraw a previously-created approval (kept for traceability). */
  async withdrawApproval(approvalId: string, note: string): Promise<void> {
    await this.append({
      kind: 'approval.withdraw',
      approvalId,
      note,
      ...this.envelope(),
    });
  }

  /** Record a lineage marker (e.g. after producing an export package). */
  async markLineage(
    packageId: string,
    parents: string[],
    frontierOpIds: string[],
    role: 'export' | 'merge',
  ): Promise<void> {
    await this.append({
      kind: 'lineage.mark',
      packageId,
      parents,
      frontierOpIds,
      role,
      ...this.envelope(),
    });
  }

  close(): void {
    this.unsub?.();
    this.unsub = null;
    this.listeners.clear();
  }

  // --- internals -----------------------------------------------------------

  private requireAnnotation(id: string): Annotation {
    const ann = this.state.project?.annotations[id];
    if (!ann) throw new Error(`Annotation not found: ${id}`);
    return ann;
  }

  private envelope() {
    this.maxSeq += 1;
    return {
      opId: newId(),
      seq: this.maxSeq,
      origin: this.origin,
      author: this.author,
      ts: Date.now(),
    };
  }

  /**
   * Append one op durably, then re-reduce and notify. If the durable write
   * fails (e.g. quota), we roll the local seq back and re-throw so the UI can
   * surface the storage error WITHOUT leaving a phantom op in memory.
   */
  private async append(op: Operation): Promise<void> {
    try {
      await this.storage.appendOp(this.projectId, op);
    } catch (err) {
      // The op was never committed; undo the optimistic seq bump.
      this.maxSeq = Math.max(0, this.maxSeq - 1);
      throw err;
    }
    this.ops = [...this.ops, op];
    this.recompute();
    this.channel.post({
      type: 'op-appended',
      projectId: this.projectId,
      seq: op.seq,
      origin: this.origin,
    });
  }

  private recompute(): void {
    const result = reduce(this.ops);
    // Keep our Lamport clock ahead of anything we just observed from peers.
    this.maxSeq = Math.max(this.maxSeq, result.maxSeq);
    // Restore the id allocator high-water mark so we never reuse an id minted
    // by our own earlier session run after a reload.
    if (result.project) {
      for (const id of Object.keys(result.project.annotations)) this.ids.observe(id);
    }
    this.state = { project: result.project, conflicts: result.conflicts };
    for (const l of this.listeners) l(this.state);
  }
}
