import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  Annotation,
  AnnotationConflict,
  AnnotationStatus,
} from "../model/annotations";
import type { ProjectRepository } from "../services/ProjectRepository";
import type { ProjectRecord } from "../services/storage/StorageAdapter";
import {
  isQuotaError,
  MediaUnavailableError,
  StorageQuotaError,
} from "../services/errors";
import { resolveStoredMedia, type ResolvedMedia } from "../media/mediaService";
import { microsecondsFromSeconds, type MicrosecondString } from "../model/time";
import type { Operation } from "../model/operations";

export type LoadState = "loading" | "ready" | "empty";
export type MediaState =
  | "idle"
  | "loading"
  | "ready"
  | "permission"
  | "unavailable"
  | "external";

export interface ReviewStationApi {
  loadState: LoadState;
  projects: ProjectRecord[];
  activeProjectId: string | null;
  activeProjectName: string;
  operations: Operation[];
  visibleAnnotations: Annotation[];
  allAnnotations: Annotation[];
  conflicts: AnnotationConflict[];
  position: MicrosecondString;
  media: ResolvedMedia | null;
  mediaState: MediaState;
  mediaError: string | null;
  storageError: string | null;
  processing: boolean;
  statusFilter: AnnotationStatus | "all";
  tagFilter: string;
  selectedAnnotationId: string | null;
  refresh(): Promise<void>;
  createProject(
    name: string,
    file: File,
    handle?: FileSystemFileHandle,
  ): Promise<void>;
  openProject(projectId: string): Promise<void>;
  closeProject(): void;
  setStatusFilter(status: AnnotationStatus | "all"): void;
  setTagFilter(tag: string): void;
  setSelectedAnnotationId(id: string | null): void;
  reportPlaybackSeconds(seconds: number): void;
  persistPosition(position: string): Promise<void>;
  addAnnotation(input: {
    start: string;
    end: string;
    author: string;
    status: AnnotationStatus;
    tags: string[];
    body: string;
  }): Promise<void>;
  updateAnnotation(
    id: string,
    patch: Partial<Parameters<ProjectRepository["updateAnnotation"]>[1]>,
  ): Promise<void>;
  deleteAnnotation(id: string): Promise<void>;
  resolveConflict(annotationId: string, annotation: Annotation): Promise<void>;
}

export function useReviewStation(
  repository: ProjectRepository,
): ReviewStationApi {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [operations, setOperations] = useState<Operation[]>([]);
  const [position, setPosition] = useState<MicrosecondString>(
    "0" as MicrosecondString,
  );
  const [media, setMedia] = useState<ResolvedMedia | null>(null);
  const [mediaState, setMediaState] = useState<MediaState>("idle");
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [processing, setProcessing] = useState(false);
  const [statusFilter, setStatusFilter] = useState<AnnotationStatus | "all">(
    "all",
  );
  const [tagFilter, setTagFilter] = useState("");
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<
    string | null
  >(null);
  const lastSavedPosition = useRef<MicrosecondString>("0" as MicrosecondString);
  const lastPersistAt = useRef(0);

  useSyncExternalStore(
    useCallback(
      (listener: () => void) => repository.subscribe(listener),
      [repository],
    ),
    () => repository.getRevision(),
    () => 0,
  );
  const current = repository.current;

  const allAnnotations = useMemo(() => {
    return Array.from(current.annotations.values())
      .filter(
        (
          operation,
        ): operation is Extract<Operation, { annotation: Annotation }> =>
          "annotation" in operation,
      )
      .map((operation) => operation.annotation)
      .filter((annotation) => !annotation.deleted)
      .sort((a, b) => {
        const left = BigInt(a.start);
        const right = BigInt(b.start);
        return left < right ? -1 : left > right ? 1 : 0;
      });
  }, [current]);

  const visibleAnnotations = useMemo(() => {
    const query = tagFilter.trim().toLowerCase();
    return allAnnotations.filter((annotation) => {
      const statusMatches =
        statusFilter === "all" || annotation.status === statusFilter;
      const tagMatches =
        !query ||
        annotation.tags.some((tag) => tag.toLowerCase().includes(query));
      return statusMatches && tagMatches;
    });
  }, [allAnnotations, statusFilter, tagFilter]);

  const refresh = useCallback(async () => {
    setStorageError(null);
    try {
      const list = await repository.listProjects();
      setProjects(list);
      setOperations(repository.allOperations);
      setPosition(repository.current.position);
      setLoadState(
        list.length === 0 && !repository.current.project ? "empty" : "ready",
      );
    } catch (error) {
      setStorageError(toErrorMessage(error));
      setLoadState("ready");
    }
  }, [repository]);

  const loadMedia = useCallback(async () => {
    media?.revoke();
    setMedia(null);
    setMediaError(null);
    if (!repository.current.project) {
      setMediaState("idle");
      return;
    }
    if (repository.current.project?.media.kind === "redacted") {
      setMediaState("external");
      return;
    }
    setMediaState("loading");
    try {
      const stored = await repository.getMedia();
      const resolved = await resolveStoredMedia(stored);
      if (resolved.permissionState === "permission") {
        setMediaState("permission");
        return;
      }
      if (resolved.permissionState === "unavailable") {
        setMediaState("unavailable");
        return;
      }
      setMedia(resolved);
      setMediaState("ready");
    } catch (error) {
      if (error instanceof MediaUnavailableError) {
        setMediaState("unavailable");
        setMediaError(error.message);
      } else {
        setMediaState("unavailable");
        setMediaError(toErrorMessage(error));
      }
    }
  }, [media, repository]);

  useEffect(() => {
    repository.start();
    void refresh();
    return () => {
      repository.stop();
    };
  }, [refresh, repository]);

  useEffect(() => {
    return () => {
      media?.revoke();
    };
  }, [media]);

  useEffect(() => {
    if (activeProjectId) void loadMedia();
  }, [activeProjectId, loadMedia]);

  const withProcessing = useCallback(
    async <T>(work: () => Promise<T>): Promise<T> => {
      setProcessing(true);
      setStorageError(null);
      try {
        const result = await work();
        await refresh();
        return result;
      } catch (error) {
        if (error instanceof StorageQuotaError || isQuotaError(error)) {
          setStorageError(
            "本地存储空间不足。Chromium 可改用文件句柄模式，或删除旧项目/媒体后重试。",
          );
        } else {
          setStorageError(toErrorMessage(error));
        }
        throw error;
      } finally {
        setProcessing(false);
      }
    },
    [refresh],
  );

  const createProject = useCallback(
    async (name: string, file: File, handle?: FileSystemFileHandle) => {
      await withProcessing(async () => {
        const id = await repository.createProject({ name, file, handle });
        setActiveProjectId(id);
      });
    },
    [repository, withProcessing],
  );

  const openProject = useCallback(
    async (projectId: string) => {
      setSelectedAnnotationId(null);
      await withProcessing(() => repository.openProject(projectId));
      setActiveProjectId(projectId);
      lastSavedPosition.current = repository.current.position;
    },
    [repository, withProcessing],
  );

  const closeProject = useCallback(() => {
    media?.revoke();
    repository.closeProject();
    setActiveProjectId(null);
    setMedia(null);
    setMediaState("idle");
    setSelectedAnnotationId(null);
    void refresh();
  }, [media, refresh, repository]);

  const reportPlaybackSeconds = useCallback(
    (seconds: number) => {
      const next = microsecondsFromSeconds(seconds);
      setPosition(next);
      const now = Date.now();
      if (
        next !== lastSavedPosition.current &&
        now - lastPersistAt.current > 5000
      ) {
        lastPersistAt.current = now;
        lastSavedPosition.current = next;
        void repository
          .setPosition(next)
          .catch((error) => setStorageError(toErrorMessage(error)));
      }
    },
    [repository],
  );

  const persistPosition = useCallback(
    async (value: string) => {
      lastSavedPosition.current = value as MicrosecondString;
      lastPersistAt.current = Date.now();
      setPosition(value as MicrosecondString);
      try {
        await repository.setPosition(value);
        await refresh();
      } catch (error) {
        setStorageError(toErrorMessage(error));
      }
    },
    [refresh, repository],
  );

  const addAnnotation = useCallback<ReviewStationApi["addAnnotation"]>(
    async (input) => {
      await withProcessing(() =>
        repository.addAnnotation({
          start: input.start as MicrosecondString,
          end: input.end as MicrosecondString,
          author: input.author,
          status: input.status,
          tags: input.tags,
          body: input.body,
        }),
      );
    },
    [repository, withProcessing],
  );

  const updateAnnotation = useCallback<ReviewStationApi["updateAnnotation"]>(
    async (id, patch) => {
      await withProcessing(() => repository.updateAnnotation(id, patch));
    },
    [repository, withProcessing],
  );

  const deleteAnnotation = useCallback(
    async (id: string) => {
      await withProcessing(() => repository.deleteAnnotation(id));
    },
    [repository, withProcessing],
  );

  const resolveConflict = useCallback(
    async (annotationId: string, annotation: Annotation) => {
      await withProcessing(() =>
        repository.resolveConflict(annotationId, annotation),
      );
    },
    [repository, withProcessing],
  );

  return {
    loadState,
    projects,
    activeProjectId,
    activeProjectName: current.project?.name ?? "",
    operations: repository.allOperations,
    visibleAnnotations,
    allAnnotations,
    conflicts: current.conflicts,
    position,
    media,
    mediaState,
    mediaError,
    storageError,
    processing,
    statusFilter,
    tagFilter,
    selectedAnnotationId,
    refresh,
    createProject,
    openProject,
    closeProject,
    setStatusFilter,
    setTagFilter,
    setSelectedAnnotationId,
    reportPlaybackSeconds,
    persistPosition,
    addAnnotation,
    updateAnnotation,
    deleteAnnotation,
    resolveConflict,
  };
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
