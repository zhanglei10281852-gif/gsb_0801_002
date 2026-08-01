import type { AnnotationConflict, ConflictVersion } from '../model/annotations';
import type {
  CreateProjectOperation,
  Operation,
  ProjectInfo
} from '../model/operations';
import type { MicrosecondString } from '../model/time';

export interface ReducedProjectState {
  project: ProjectInfo | null;
  position: MicrosecondString;
  annotations: Map<string, Operation>;
  conflicts: AnnotationConflict[];
  headIds: string[];
  maxLamport: number;
}

const EMPTY_STATE: ReducedProjectState = {
  project: null,
  position: '0' as MicrosecondString,
  annotations: new Map(),
  conflicts: [],
  headIds: [],
  maxLamport: 0
};

function compareOperations(a: Operation, b: Operation): number {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  if (a.clientId !== b.clientId) return a.clientId.localeCompare(b.clientId);
  return a.id.localeCompare(b.id);
}

function getAnnotationId(operation: Operation): string | null {
  if (operation.type === 'annotation.add' || operation.type === 'annotation.update') {
    return operation.annotation.id;
  }
  if (operation.type === 'annotation.delete' || operation.type === 'conflict.resolve') {
    return operation.annotationId;
  }
  return null;
}

function isAnnotationBranchOperation(operation: Operation): boolean {
  return getAnnotationId(operation) !== null;
}

function tombstoneFrom(base: Operation | undefined, operation: Operation): Operation {
  if (operation.type !== 'annotation.delete') return operation;
  if (
    base?.type === 'annotation.add' ||
    base?.type === 'annotation.update' ||
    base?.type === 'conflict.resolve'
  ) {
    return {
      ...operation,
      type: 'annotation.update',
      annotation: { ...base.annotation, deleted: true, updatedAt: operation.at }
    };
  }
  return operation;
}

function chooseProjectName(operations: Operation[]): string | undefined {
  const renames = operations
    .filter((item): item is Extract<Operation, { type: 'project.rename' }> => item.type === 'project.rename')
    .sort(compareOperations);
  if (renames.length > 0) return renames[renames.length - 1].name;
  return operations.find((item): item is CreateProjectOperation => item.type === 'project.create')?.project
    .name;
}

function chooseUpdatedAt(operations: Operation[]): string {
  return operations.map((item) => item.wallTime).sort()[operations.length - 1] ?? new Date(0).toISOString();
}

function toConflictVersion(operation: Operation): ConflictVersion | null {
  if (
    operation.type === 'annotation.add' ||
    operation.type === 'annotation.update' ||
    operation.type === 'conflict.resolve'
  ) {
    return {
      operationId: operation.id,
      clientId: operation.clientId,
      clientLabel: operation.clientLabel,
      wallTime: operation.wallTime,
      annotation: operation.annotation
    };
  }
  if (operation.type === 'annotation.delete') {
    return null;
  }
  return null;
}

function selectPrimary(candidates: Operation[]): Operation | undefined {
  return [...candidates]
    .filter((item) => item.type !== 'annotation.delete')
    .sort(compareOperations)
    .at(-1);
}

function reduceAnnotationGroup(
  annotationId: string,
  group: Operation[],
  ancestry: Map<string, Set<string>>
): { winner?: Operation; conflict?: AnnotationConflict } {
  const candidates = new Map<string, Operation>();
  for (const operation of group) {
    if (operation.type !== 'conflict.resolve') candidates.set(operation.id, operation);
  }
  for (const candidate of group) {
    for (const other of group) {
      if (candidate.id !== other.id && ancestry.get(other.id)?.has(candidate.id)) {
        candidates.delete(candidate.id);
      }
    }
  }
  const leaves = Array.from(candidates.values());
  const expanded = leaves.map((item) => {
    const base = group
      .filter((other) => other.id !== item.id && ancestry.get(item.id)?.has(other.id))
      .sort(compareOperations)
      .at(-1);
    return tombstoneFrom(base, item);
  });
  const resolve = group.find((item) => item.type === 'conflict.resolve');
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
    conflict: { annotationId, versions }
  };
}

export function reduceOperations(operations: Operation[]): ReducedProjectState {
  if (operations.length === 0) return { ...EMPTY_STATE, annotations: new Map() };
  const create = operations.find((item): item is CreateProjectOperation => item.type === 'project.create');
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
    .filter((operation) => !operations.some((other) => other.parents.includes(operation.id)))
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
  const project: ProjectInfo = {
    ...create.project,
    name: projectName,
    updatedAt: chooseUpdatedAt(operations)
  };
  return {
    project,
    position: choosePosition(operations),
    annotations,
    conflicts,
    headIds,
    maxLamport: operations.reduce((max, item) => Math.max(max, item.lamport), 0)
  };
}

function choosePosition(operations: Operation[]): MicrosecondString {
  const positions = operations
    .filter((item): item is Extract<Operation, { type: 'position.set' }> => item.type === 'position.set')
    .sort(compareOperations);
  if (positions.length > 0) return positions[positions.length - 1].position;
  const create = operations.find(
    (item): item is CreateProjectOperation => item.type === 'project.create' && Boolean(item.position)
  );
  return (create?.position ?? '0') as MicrosecondString;
}
