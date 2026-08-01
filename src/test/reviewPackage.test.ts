import { describe, expect, it } from "vitest";
import { ProjectRepository } from "../services/ProjectRepository";
import { MemoryStorageAdapter } from "../services/storage/MemoryStorageAdapter";
import { FaultyStorageAdapter } from "../services/storage/FaultyStorageAdapter";
import { reduceOperations } from "../state/projectReducer";
import {
  buildReviewPackage,
  computeOperationsChecksum,
  InvalidPackageError,
  parsePackage,
  serializePackage,
} from "../services/reviewPackageService";
import { ImportControllerImpl } from "../services/importController";
import { asMicrosecondString } from "../model/time";

function file(name: string): File {
  return new File([new Uint8Array([1, 2, 3])], name, {
    type: "video/mp4",
    lastModified: 1,
  });
}

async function createRepository(label = "窗口 A", clientId?: string) {
  const memory = new MemoryStorageAdapter();
  await memory.init();
  const actualClientId = clientId ?? (await memory.getClientId());
  await memory.setClientLabel(label);
  const clientLabel = await memory.getClientLabel();
  const repository = new ProjectRepository(memory, actualClientId, clientLabel);
  return { repository, storage: memory };
}

describe("审阅包导出与校验", () => {
  it("生成包含 manifest、操作记录和校验和的审阅包", async () => {
    const { repository, storage } = await createRepository();
    const projectId = await repository.createProject({
      name: "导出测试",
      file: file("a.mp4"),
    });
    await repository.addAnnotation({
      start: asMicrosecondString("0"),
      end: asMicrosecondString("1000000"),
      author: "A",
      status: "open",
      tags: ["test"],
      body: "hello",
    });
    const operations = await storage.getOperations(projectId);
    const reviewPackage = repository.exportPackage({
      algorithm: "sha-256",
      value: "abc123",
    });
    expect(reviewPackage.manifest.format).toBe(
      "application/vnd.local-media-review.package+json",
    );
    expect(reviewPackage.manifest.version).toBe(2);
    expect(reviewPackage.manifest.lineage).toHaveLength(operations.length);
    expect(reviewPackage.manifest.approvedSnapshotIds).toEqual([]);
    expect(reviewPackage.manifest.operationCount).toBe(operations.length);
    expect(reviewPackage.manifest.mediaFingerprint).toEqual({
      algorithm: "sha-256",
      value: "abc123",
    });
    expect(reviewPackage.operations).toHaveLength(operations.length);
    expect(reviewPackage.manifest.operationsChecksum).toBe(
      computeOperationsChecksum(reviewPackage.operations),
    );
  });

  it("序列化后可解析且幂等", async () => {
    const { repository, storage } = await createRepository();
    const projectId = await repository.createProject({
      name: "解析测试",
      file: file("b.mp4"),
    });
    await repository.setPosition("5000000");
    const reviewPackage = repository.exportPackage({
      algorithm: "sha-256",
      value: "def",
    });
    const blob = serializePackage(reviewPackage);
    const parsed = await parsePackage(blob);
    expect(parsed.package.manifest.packageId).toBe(
      reviewPackage.manifest.packageId,
    );
    expect(parsed.package.operations).toHaveLength(
      reviewPackage.operations.length,
    );

    const { storage: targetStorage } = await createRepository(
      "目标",
      "target-client",
    );
    const target = new ProjectRepository(
      targetStorage,
      "target-client",
      "目标",
    );
    const preview = await target.previewImport(parsed.package);
    expect(preview.canImport).toBe(true);
    expect(preview.newCount).toBe(reviewPackage.operations.length);
    expect(preview.existingCount).toBe(0);

    const controller = new ImportControllerImpl(
      targetStorage,
      parsed.package,
      projectId,
      new Set(),
    );
    const first = await controller.start();
    expect(first.result.imported).toBe(reviewPackage.operations.length);

    const second = new ImportControllerImpl(
      targetStorage,
      parsed.package,
      projectId,
      new Set(
        (await targetStorage.getOperations(projectId)).map((op) => op.id),
      ),
    );
    const repeat = await second.start();
    expect(repeat.result.imported).toBe(0);
    expect(repeat.result.skipped).toBe(reviewPackage.operations.length);
  });

  it("损坏的审阅包会被拒绝", async () => {
    const { repository } = await createRepository();
    await repository.createProject({ name: "损坏测试", file: file("c.mp4") });
    const reviewPackage = repository.exportPackage({
      algorithm: "sha-256",
      value: "xyz",
    });
    const tampered = JSON.parse(
      JSON.stringify(reviewPackage),
    ) as typeof reviewPackage;
    tampered.manifest.operationsChecksum = "00000000";
    const blob = new Blob([JSON.stringify(tampered)], {
      type: "application/json",
    });
    await expect(parsePackage(blob)).rejects.toBeInstanceOf(
      InvalidPackageError,
    );
  });
});

describe("审阅包导入与合并", () => {
  it("两个外勤小组的操作合并后检测到冲突，且不会静默覆盖", async () => {
    const { storage: baseStorage } = await createRepository();
    const base = new ProjectRepository(baseStorage, "base", "基线");
    const projectId = await base.createProject({
      name: "外勤交接",
      file: file("d.mp4"),
    });
    const annotationId = await base.addAnnotation({
      start: asMicrosecondString("0"),
      end: asMicrosecondString("2000000"),
      author: "A",
      status: "draft",
      tags: [],
      body: "初始批注",
    });
    const baseOperations = await baseStorage.getOperations(projectId);

    const storageA = new MemoryStorageAdapter();
    await storageA.init();
    for (const op of baseOperations) await storageA.appendOperation(op, []);
    const repoA = new ProjectRepository(storageA, "group-a", "小组 A");
    await repoA.openProject(projectId);
    await repoA.updateAnnotation(annotationId, {
      status: "resolved",
      body: "A 已解决",
    });

    const storageB = new MemoryStorageAdapter();
    await storageB.init();
    for (const op of baseOperations) await storageB.appendOperation(op, []);
    const repoB = new ProjectRepository(storageB, "group-b", "小组 B");
    await repoB.openProject(projectId);
    await repoB.updateAnnotation(annotationId, {
      status: "rejected",
      body: "B 驳回",
    });

    const pkgFromB = buildReviewPackage({
      clientId: "group-b",
      clientLabel: "小组 B",
      project: {
        id: projectId,
        name: "外勤交接",
        createdAt: new Date().toISOString(),
        media: base.current.project!.media,
      },
      mediaFingerprint: { algorithm: "sha-256", value: "fp-b" },
      operations: await storageB.getOperations(projectId),
    });

    const aOperations = await storageA.getOperations(projectId);
    const controller = new ImportControllerImpl(
      storageA,
      pkgFromB,
      projectId,
      new Set(aOperations.map((op) => op.id)),
    );
    const result = await controller.start();
    expect(result.result.imported).toBeGreaterThan(0);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0].annotationId).toBe(annotationId);
    expect(result.conflicts[0].versions.map((v) => v.clientId).sort()).toEqual([
      "group-a",
      "group-b",
    ]);
  });

  it("存储故障时不会留下半成品（内存适配器在事务提交前抛出则整体回滚）", async () => {
    const { repository, storage } = await createRepository();
    const projectId = await repository.createProject({
      name: "回滚测试",
      file: file("e.mp4"),
    });
    const reviewPackage = repository.exportPackage({
      algorithm: "sha-256",
      value: "fp",
    });

    const targetMemory = new MemoryStorageAdapter();
    await targetMemory.init();
    const faulty = new FaultyStorageAdapter(targetMemory);
    await faulty.init();
    faulty.fail("importOperations", "模拟磁盘空间不足");

    const before = await targetMemory.getOperations(projectId);
    const controller = new ImportControllerImpl(
      faulty,
      reviewPackage,
      projectId,
      new Set(before.map((op) => op.id)),
    );
    await expect(controller.start()).rejects.toThrow("模拟磁盘空间不足");
    const after = await targetMemory.getOperations(projectId);
    expect(after).toHaveLength(before.length);
  });

  it("同一审阅包重复导入保持幂等", async () => {
    const { repository, storage } = await createRepository();
    const projectId = await repository.createProject({
      name: "幂等测试",
      file: file("f.mp4"),
    });
    await repository.addAnnotation({
      start: asMicrosecondString("1000"),
      end: asMicrosecondString("2000"),
      author: "A",
      status: "open",
      tags: [],
      body: "x",
    });
    const pkg = repository.exportPackage({ algorithm: "sha-256", value: "fp" });

    const target = new MemoryStorageAdapter();
    await target.init();
    const ops = await storage.getOperations(projectId);

    const controller1 = new ImportControllerImpl(
      target,
      pkg,
      projectId,
      new Set(),
    );
    const r1 = await controller1.start();
    expect(r1.result.imported).toBe(ops.length);

    const existing = await target.getOperations(projectId);
    const controller2 = new ImportControllerImpl(
      target,
      pkg,
      projectId,
      new Set(existing.map((op) => op.id)),
    );
    const r2 = await controller2.start();
    expect(r2.result.imported).toBe(0);
    const finalOps = await target.getOperations(projectId);
    expect(finalOps).toHaveLength(ops.length);

    const state = reduceOperations(finalOps);
    expect(state.conflicts).toHaveLength(0);
  });
});
