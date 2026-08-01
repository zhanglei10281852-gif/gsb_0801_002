import type { ProjectMediaReference } from "./operations";
import type { Operation } from "./operations";

export const REVIEW_PACKAGE_FORMAT =
  "application/vnd.local-media-review.package+json";
export const REVIEW_PACKAGE_VERSION = 2;

export interface MediaFingerprint {
  algorithm: "sha-256";
  value: string;
}

export interface ReviewPackageManifest {
  format: typeof REVIEW_PACKAGE_FORMAT;
  version: typeof REVIEW_PACKAGE_VERSION;
  packageId: string;
  exportedAt: string;
  exporter: {
    clientId: string;
    clientLabel: string;
  };
  project: {
    id: string;
    name: string;
    createdAt: string;
    media: ProjectMediaReference;
  };
  mediaFingerprint: MediaFingerprint;
  operationCount: number;
  headIds: string[];
  operationsChecksum: string;
  lineage: string[];
  approvedSnapshotIds: string[];
}

export interface ReviewPackage {
  manifest: ReviewPackageManifest;
  operations: Operation[];
}

export interface ParsedReviewPackage {
  package: ReviewPackage;
  warnings: string[];
}
