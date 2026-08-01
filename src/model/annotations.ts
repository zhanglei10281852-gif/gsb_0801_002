import type { MicrosecondString } from "./time";

export type AnnotationStatus = "draft" | "open" | "resolved" | "rejected";

export interface Annotation {
  id: string;
  start: MicrosecondString;
  end: MicrosecondString;
  author: string;
  status: AnnotationStatus;
  tags: string[];
  body: string;
  createdAt: string;
  updatedAt: string;
  deleted?: boolean;
  external?: boolean;
  redactedReference?: boolean;
  sourceAnnotationId?: string;
  sourceSnapshotId?: string;
}

export interface ConflictVersion {
  operationId: string;
  clientId: string;
  clientLabel: string;
  wallTime: string;
  annotation: Annotation;
}

export interface AnnotationConflict {
  annotationId: string;
  versions: ConflictVersion[];
}

export function normalizeTags(tags: string[]): string[] {
  return Array.from(
    new Set(tags.map((tag) => tag.trim()).filter(Boolean)),
  ).sort();
}

export function validateInterval(
  start: MicrosecondString,
  end: MicrosecondString,
) {
  if (BigInt(end) < BigInt(start)) {
    throw new Error("批注结束时间不能早于开始时间");
  }
}
