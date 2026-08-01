import type { Annotation } from "./annotations";
import type { MicrosecondString } from "./time";

export type MediaStorageKind = "handle" | "blob" | "redacted";

export interface ProjectMediaReference {
  kind: MediaStorageKind;
  name: string;
  type: string;
  size: number;
  lastModified?: number;
}

export interface ProjectInfo {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  media: ProjectMediaReference;
  timelineDuration?: MicrosecondString;
  redactedFrom?: {
    projectId: string;
    snapshotId: string;
    sourcePackageId?: string;
  };
}

export interface ClientMeta {
  clientId: string;
  clientLabel: string;
}

export interface OperationBase extends ClientMeta {
  id: string;
  projectId: string;
  lamport: number;
  wallTime: string;
  parents: string[];
}

export interface CreateProjectOperation extends OperationBase {
  type: "project.create";
  project: ProjectInfo;
  position?: MicrosecondString;
  timelineDuration?: MicrosecondString;
}

export interface RenameProjectOperation extends OperationBase {
  type: "project.rename";
  name: string;
}

export interface SetPositionOperation extends OperationBase {
  type: "position.set";
  position: MicrosecondString;
}

export interface AddAnnotationOperation extends OperationBase {
  type: "annotation.add";
  annotation: Annotation;
}

export interface UpdateAnnotationOperation extends OperationBase {
  type: "annotation.update";
  annotation: Annotation;
}

export interface DeleteAnnotationOperation extends OperationBase {
  type: "annotation.delete";
  annotationId: string;
  at: string;
}

export interface ResolveConflictOperation extends OperationBase {
  type: "conflict.resolve";
  annotationId: string;
  annotation: Annotation;
}

export interface ApprovalSnapshot {
  snapshotId: string;
  label: string;
  approvedAt: string;
  approvedBy: string;
  position: MicrosecondString;
  timelineDuration?: MicrosecondString;
  headIds: string[];
  annotationStates: Record<string, Annotation>;
}

export interface ApproveSnapshotOperation extends OperationBase {
  type: "snapshot.approve";
  snapshot: ApprovalSnapshot;
}

export interface WithdrawApprovalOperation extends OperationBase {
  type: "snapshot.withdraw";
  snapshotId: string;
  reason: string;
  at: string;
}

export type Operation =
  | CreateProjectOperation
  | RenameProjectOperation
  | SetPositionOperation
  | AddAnnotationOperation
  | UpdateAnnotationOperation
  | DeleteAnnotationOperation
  | ResolveConflictOperation
  | ApproveSnapshotOperation
  | WithdrawApprovalOperation;

export function isAnnotationMutation(operation: Operation): boolean {
  return (
    operation.type === "annotation.add" ||
    operation.type === "annotation.update" ||
    operation.type === "annotation.delete" ||
    operation.type === "conflict.resolve"
  );
}

export function isSnapshotOperation(operation: Operation): boolean {
  return (
    operation.type === "snapshot.approve" ||
    operation.type === "snapshot.withdraw"
  );
}

export type OperationPayload =
  | Omit<CreateProjectOperation, keyof OperationBase>
  | Omit<RenameProjectOperation, keyof OperationBase>
  | Omit<SetPositionOperation, keyof OperationBase>
  | Omit<AddAnnotationOperation, keyof OperationBase>
  | Omit<UpdateAnnotationOperation, keyof OperationBase>
  | Omit<DeleteAnnotationOperation, keyof OperationBase>
  | Omit<ResolveConflictOperation, keyof OperationBase>
  | Omit<ApproveSnapshotOperation, keyof OperationBase>
  | Omit<WithdrawApprovalOperation, keyof OperationBase>;
