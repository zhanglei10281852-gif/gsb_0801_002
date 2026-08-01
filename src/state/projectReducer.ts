import type { AnnotationConflict, ConflictVersion } from "../model/annotations";
import type { Annotation } from "../model/annotations";
import type {
  ApprovalSnapshot,
  CreateProjectOperation,
  Operation,
  ProjectInfo,
} from "../model/operations";
import type { MicrosecondString } from "../model/time";

export interface SnapshotRecord {
  snapshot: ApprovalSnapshot;
  state: ReducedProjectState;
  withdrawn: boolean;
  withdrawReason?: string;
}

export type AnnotationDiffKind = "added" | "removed" | "modified" | "unchanged";

export interface AnnotationDiff {
  annotationId: string;
  before?: Annotation;
  after?: Annotation;
  kind: AnnotationDiffKind;
  fields?: string[];
}

export interface VersionComparison {
  baselineSnapshotId: string | null;
  targetHeadIds: string[];
  diffs: AnnotationDiff[];
}

export interface ReducedProjectState {
  project: ProjectInfo | null;
  position: MicrosecondString;
  annotations: Map<string, Operation>;
  conflicts: AnnotationConflict[];
  snapshots: SnapshotRecord[];
  approvedSnapshotIds: string[];
  headIds: string[];
  maxLamport: number;
}

const EMPTY_STATE: ReducedProjectState = {
  project: null,
  position: "0" as MicrosecondString,
  annotations: new Map(),
  conflicts: [],
  snapshots: [],
  approvedSnapshotIds: [],
  headIds: [],
  maxLamport: 0,
};

function compareOperations(a: Operation, b: Operation): number {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  if (a.clientId !== b.clientId) return a.clientId.localeCompare(b.clientId);
  return a.id.localeCompare(b.id);
}

function getAnnotationId(operation: Operation): string | null {
  if (
    operation.type === "annotation.add" ||
    operation.type === "annotation.update"
  ) {
    return operation.annotation.id;
  }
  if (
    operation.type === "annotation.delete" ||
    operation.type === "conflict.resolve"
  ) {
    return operation.annotationId;
  }
  return null;
}

function isAnnotationBranchOperation(operation: Operation): boolean {
  return getAnnotationId(operation) !== null;
}

function tombstoneFrom(
  base: Operation | undefined,
  operation: Operation,
): Operation {
  if (operation.type !== "annotation.delete") return operation;
  if (
    base?.type === "annotation.add" ||
    base?.type === "annotation.update" ||
    base?.type === "conflict.resolve"
  ) {
    return {
      ...operation,
      type: "annotation.update",
      annotation: {
        ...base.annotation,
        deleted: true,
        updatedAt: operation.at,
      },
    };
  }
  return operation;
}

function chooseProjectName(operations: Operation[]): string | undefined {
  const renames = operations
    .filter(
      (item): item is Extract<Operation, { type: "project.rename" }> =>
        item.type === "project.rename",
    )
    .sort(compareOperations);
  if (renames.length > 0) return renames[renames.length - 1].name;
  return operations.find(
    (item): item is CreateProjectOperation => item.type === "project.create",
  )?.project.name;
}

function chooseUpdatedAt(operations: Operation[]): string {
  return (
    operations.map((item) => item.wallTime).sort()[operations.length - 1] ??
    new Date(0).toISOString()
  );
}

function toConflictVersion(operation: Operation): ConflictVersion | null {
  if (
    operation.type === "annotation.add" ||
    operation.type === "annotation.update" ||
    operation.type === "conflict.resolve"
  ) {
    return {
      operationId: operation.id,
      clientId: operation.clientId,
      clientLabel: operation.clientLabel,
      wallTime: operation.wallTime,
      annotation: operation.annotation,
    };
  }
  if (operation.type === "annotation.delete") {
    return null;
  }
  return null;
}

function selectPrimary(candidates: Operation[]): Operation | undefined {
  return [...candidates]
    .filter((item) => item.type !== "annotation.delete")
    .sort(compareOperations)
    .at(-1);
}

function reduceAnnotationGroup(
  annotationId: string,
  group: Operation[],
  ancestry: Map<string, Set<string>>,
): { winner?: Operation; conflict?: AnnotationConflict } {
  const candidates = new Map<string, Operation>();
  for (const operation of group) {
    if (operation.type !== "conflict.resolve")
      candidates.set(operation.id, operation);
  }
  for (const candidate of group) {
    for (const other of group) {
      if (
        candidate.id !== other.id &&
        ancestry.get(other.id)?.has(candidate.id)
      ) {
        candidates.delete(candidate.id);
      }
    }
  }
  const leaves = Array.from(candidates.values());
  const expanded = leaves.map((item) => {
    const base = group
      .filter(
        (other) => other.id !== item.id && ancestry.get(item.id)?.has(other.id),
      )
      .sort(compareOperations)
      .at(-1);
    return tombstoneFrom(base, item);
  });
  const resolve = group.find((item) => item.type === "conflict.resolve");
  if (resolve) return { winner: resolve };
  if (expanded.length <= 1) {
    return { winner: expanded[0] };
  }
  const versions = expanded
    .map(toConflictVersion)
    .filter((version): version is ConflictVersion => Boolean(version));
  if (versions.length <= 1) {
    return { winner: selectPrimary(expanded) };
  }
  return {
    winner: selectPrimary(expanded),
    conflict: { annotationId, versions },
  };
}

export function reduceOperations(operations: Operation[]): ReducedProjectState {
  if (operations.length === 0)
    return { ...EMPTY_STATE, annotations: new Map() };
  const create = operations.find(
    (item): item is CreateProjectOperation => item.type === "project.create",
  );
  if (!create) return { ...EMPTY_STATE, annotations: new Map() };
  const sorted = [...operations].sort(compareOperations);
  const ancestry = new Map<string, Set<string>>();
  for (const operation of sorted) {
    const ancestors = new Set<string>();
    for (const parentId of operation.parents) {
      ancestors.add(parentId);
      ancestry.get(parentId)?.forEach((id) => ancestors.add(id));
    }
    ancestry.set(operation.id, ancestors);
  }
  const headIds = sorted
    .filter(
      (operation) =>
        !operations.some((other) => other.parents.includes(operation.id)),
    )
    .map((operation) => operation.id)
    .sort();
  const groups = new Map<string, Operation[]>();
  for (const operation of operations.filter(isAnnotationBranchOperation)) {
    const id = getAnnotationId(operation)!;
    const list = groups.get(id) ?? [];
    list.push(operation);
    groups.set(id, list);
  }
  const annotations = new Map<string, Operation>();
  const conflicts: AnnotationConflict[] = [];
  for (const [annotationId, group] of groups) {
    const result = reduceAnnotationGroup(annotationId, group, ancestry);
    if (result.winner) annotations.set(annotationId, result.winner);
    if (result.conflict) conflicts.push(result.conflict);
  }
  const projectName = chooseProjectName(operations) ?? create.project.name;
  const timelineDuration = create.timelineDuration ?? create.project.timelineDuration;
  const project: ProjectInfo = {
    ...create.project,
    name: projectName,
    updatedAt: chooseUpdatedAt(operations),
    ...(timelineDuration ? { timelineDuration } : {}),
  };
  const snapshotOps = sorted.filter(
    (item): item is Extract<Operation, { type: "snapshot.approve" }> =>
      item.type === "snapshot.approve",
  );
  const withdrawOps = sorted.filter(
    (item): item is Extract<Operation, { type: "snapshot.withdraw" }> =>
      item.type === "snapshot.withdraw",
  );
  const snapshots: SnapshotRecord[] = snapshotOps.map((op) => {
    const withdrawal = withdrawOps
      .filter((w) => w.snapshotId === op.snapshot.snapshotId)
      .sort(compareOperations)
      .at(-1);
    const ancestorOperations = operations.filter((candidate) =>
      ancestry.get(op.id)?.has(candidate.id),
    );
    const stateAtSnapshot = reduceOperations(ancestorOperations);
    return {
      snapshot: op.snapshot,
      state: stateAtSnapshot,
      withdrawn: Boolean(withdrawal),
      withdrawReason: withdrawal?.reason,
    };
  });
  const approvedSnapshotIds = snapshots
    .filter((s) => !s.withdrawn)
    .map((s) => s.snapshot.snapshotId);
  return {
    project,
    position: choosePosition(operations),
    annotations,
    conflicts,
    snapshots,
    approvedSnapshotIds,
    headIds,
    maxLamport: operations.reduce(
      (max, item) => Math.max(max, item.lamport),
      0,
    ),
  };
}

export function annotationFromOperation(
  operation: Operation | undefined,
): Annotation | null {
  if (!operation) return null;
  if (
    operation.type === "annotation.add" ||
    operation.type === "annotation.update" ||
    operation.type === "conflict.resolve"
  ) {
    return operation.annotation;
  }
  return null;
}

export function compareAnnotationStates(
  before: Map<string, Annotation>,
  after: Map<string, Annotation>,
): AnnotationDiff[] {
  const ids = new Set<string>([...before.keys(), ...after.keys()]);
  const diffs: AnnotationDiff[] = [];
  for (const id of ids) {
    const a = before.get(id);
    const b = after.get(id);
    if (a && !b) {
      diffs.push({ annotationId: id, before: a, kind: "removed" });
    } else if (!a && b) {
      diffs.push({ annotationId: id, after: b, kind: "added" });
    } else if (a && b) {
      const fields: string[] = [];
      const keys: Array<keyof Annotation> = [
        "start",
        "end",
        "author",
        "status",
        "tags",
        "body",
        "deleted",
      ];
      for (const key of keys) {
        const left = JSON.stringify(a[key]);
        const right = JSON.stringify(b[key]);
        if (left !== right) fields.push(String(key));
      }
      if (fields.length > 0) {
        diffs.push({
          annotationId: id,
          before: a,
          after: b,
          kind: "modified",
          fields,
        });
      }
    }
  }
  return diffs.sort((x, y) => x.annotationId.localeCompare(y.annotationId));
}

export function getApprovedSnapshotAnnotations(
  snapshot: SnapshotRecord,
): Map<string, Annotation> {
  const result = new Map<string, Annotation>();
  for (const [id, op] of snapshot.state.annotations) {
    const annotation = annotationFromOperation(op);
    if (annotation && !annotation.deleted) result.set(id, annotation);
  }
  return result;
}

export function getCurrentAnnotations(
  state: ReducedProjectState,
): Map<string, Annotation> {
  const result = new Map<string, Annotation>();
  for (const [id, op] of state.annotations) {
    const annotation = annotationFromOperation(op);
    if (annotation && !annotation.deleted) result.set(id, annotation);
  }
  return result;
}

export function compareWithApprovedSnapshot(
  state: ReducedProjectState,
  snapshotId: string,
): VersionComparison | null {
  const snapshot = state.snapshots.find(
    (s) => s.snapshot.snapshotId === snapshotId,
  );
  if (!snapshot) return null;
  const before = getApprovedSnapshotAnnotations(snapshot);
  const after = getCurrentAnnotations(state);
  return {
    baselineSnapshotId: snapshotId,
    targetHeadIds: state.headIds,
    diffs: compareAnnotationStates(before, after),
  };
}

export function findCommonAncestorOperations(
  local: Operation[],
  incoming: Operation[],
): {
  common: Operation[];
  localOnly: Operation[];
  incomingOnly: Operation[];
  merged: Operation[];
} {
  const byId = new Map<string, Operation>();
  for (const op of local) byId.set(op.id, op);
  const common: Operation[] = [];
  const localOnly: Operation[] = [];
  const incomingOnly: Operation[] = [];
  for (const op of local) {
    if (incoming.some((other) => other.id === op.id)) common.push(op);
    else localOnly.push(op);
  }
  for (const op of incoming) {
    if (!byId.has(op.id)) incomingOnly.push(op);
  }
  return {
    common,
    localOnly,
    incomingOnly,
    merged: [...common, ...localOnly, ...incomingOnly].sort(compareOperations),
  };
}

export function computeLineage(operations: Operation[]): string[] {
  const ids = new Set(operations.map((op) => op.id));
  return Array.from(ids).sort();
}

function choosePosition(operations: Operation[]): MicrosecondString {
  const positions = operations
    .filter(
      (item): item is Extract<Operation, { type: "position.set" }> =>
        item.type === "position.set",
    )
    .sort(compareOperations);
  if (positions.length > 0) return positions[positions.length - 1].position;
  const create = operations.find(
    (item): item is CreateProjectOperation =>
      item.type === "project.create" && Boolean(item.position),
  );
  return (create?.position ?? "0") as MicrosecondString;
}
