// Browser-mode project and shared media storage backed by the Origin Private File System (OPFS).
//
// Layout under the OPFS root:
//   projects/<id>.json  — one JSON file per project (replaced atomically, see writeFileAtomic)
//   media/<name>        — content-addressed media shared by all projects

import type { Project } from "@/engine/protocol";

const PROJECTS_DIR = "projects";
const MEDIA_DIR = "media";
const PROJECT_VERSION = 1;
const DEFAULT_SAMPLE_RATE = 48000;
const MIN_SAMPLE_RATE = 8000;
const MAX_SAMPLE_RATE = 384000;
const DEFAULT_PROJECT_NAME = "Untitled";

const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MEDIA_NAME_RE = /^[A-Za-z0-9._-]+$/;

const encoder = new TextEncoder();

export type StorageErrorCode =
  | "unsupported"
  | "not_found"
  | "invalid_name"
  | "invalid_json"
  | "quota_exceeded"
  | "io";

export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(code: StorageErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StorageError";
    this.code = code;
  }
}

export interface ProjectMeta {
  id: string;
  name: string;
  /** Last modified time in Unix epoch milliseconds. */
  updatedAt: number;
}

export interface StorageUsage {
  usage: number;
  quota: number;
}

/** Minimal writable stream surface required from OPFS file handles. */
export interface OpfsWritable {
  write(data: BufferSource): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

/** Minimal file handle surface required from OPFS. */
export interface OpfsFile {
  readonly kind: "file";
  readonly name: string;
  getFile(): Promise<{
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
    readonly lastModified: number;
  }>;
  createWritable(): Promise<OpfsWritable>;
  move?(newName: string): Promise<void>;
}

/** Minimal directory handle surface required from OPFS. */
export interface OpfsDir {
  readonly kind: "directory";
  readonly name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDir>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFile>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterable<[string, OpfsDir | OpfsFile]>;
}

/** Minimal `navigator.storage` surface used for opening OPFS, quota, and persistence. */
export interface StorageManagerLike {
  getDirectory?(): Promise<unknown>;
  estimate?(): Promise<{ usage?: number; quota?: number }>;
  persist?(): Promise<boolean>;
  persisted?(): Promise<boolean>;
}

export interface OpfsStoreOptions {
  /** Custom ID generator for `createProject`, primarily for deterministic tests. */
  makeId?: () => string;
}

type BrowserFileHandle = FileSystemFileHandle & {
  move?: (newName: string) => Promise<void>;
};

type BrowserDirHandle = FileSystemDirectoryHandle & {
  entries?: () => AsyncIterable<[string, FileSystemHandle]>;
  [Symbol.asyncIterator]?: () => AsyncIterator<[string, FileSystemHandle]>;
};

/** SSR-safe check for whether the browser exposes `navigator.storage.getDirectory()`. */
export function isOpfsSupported(storage?: StorageManagerLike | null): boolean {
  const resolved =
    storage !== undefined
      ? storage
      : typeof navigator !== "undefined"
        ? (navigator.storage as StorageManagerLike | undefined)
        : undefined;
  return Boolean(resolved && typeof resolved.getDirectory === "function");
}

/** Project IDs are plain ASCII identifiers: no slashes, dots, hidden names, or traversal. */
export function isSafeProjectId(id: string): boolean {
  return PROJECT_ID_RE.test(id);
}

/**
 * Media names match the engine's safe-name rule (`is_safe_media_name`): non-empty, <= 128 chars,
 * no leading dot, no `..`, ASCII `[A-Za-z0-9._-]`, and not ending in `.tmp`.
 */
export function isSafeMediaName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 128 &&
    !name.startsWith(".") &&
    !name.includes("..") &&
    MEDIA_NAME_RE.test(name) &&
    !name.toLowerCase().endsWith(".tmp")
  );
}

function wrapBrowserFile(file: FileSystemFileHandle): OpfsFile {
  const raw = file as BrowserFileHandle;
  const wrapped: OpfsFile = {
    kind: "file",
    name: raw.name,
    getFile: () => raw.getFile(),
    createWritable: () => raw.createWritable(),
  };
  if (typeof raw.move === "function") {
    const moveFn = raw.move.bind(raw);
    wrapped.move = (newName: string) => moveFn(newName);
  }
  return wrapped;
}

/** Adapts a browser `FileSystemDirectoryHandle` to the narrow `OpfsDir` interface. */
export function wrapBrowserDir(dir: FileSystemDirectoryHandle): OpfsDir {
  const raw = dir as BrowserDirHandle;
  return {
    kind: "directory",
    name: raw.name,
    async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDir> {
      const child = await raw.getDirectoryHandle(name, options);
      return wrapBrowserDir(child);
    },
    async getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFile> {
      const child = await raw.getFileHandle(name, options);
      return wrapBrowserFile(child);
    },
    removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
      return raw.removeEntry(name, options);
    },
    entries(): AsyncIterable<[string, OpfsDir | OpfsFile]> {
      const source: AsyncIterable<[string, FileSystemHandle]> =
        typeof raw.entries === "function"
          ? raw.entries()
          : typeof raw[Symbol.asyncIterator] === "function"
            ? { [Symbol.asyncIterator]: () => raw[Symbol.asyncIterator]!() }
            : {
                async *[Symbol.asyncIterator]() {
                  throw new StorageError("unsupported", "OPFS directory iteration is not supported");
                },
              };
      return {
        async *[Symbol.asyncIterator]() {
          for await (const [entryName, handle] of source) {
            if (handle.kind === "directory") {
              yield [entryName, wrapBrowserDir(handle as FileSystemDirectoryHandle)];
            } else if (handle.kind === "file") {
              yield [entryName, wrapBrowserFile(handle as FileSystemFileHandle)];
            }
          }
        },
      };
    },
  };
}

function defaultMakeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFoundError(err: unknown): boolean {
  if (err instanceof StorageError) return err.code === "not_found";
  return typeof err === "object" && err !== null && "name" in err && (err as { name: unknown }).name === "NotFoundError";
}

function errorName(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "name" in err && typeof (err as { name: unknown }).name === "string") {
    return (err as { name: string }).name;
  }
  return undefined;
}

function mapError(err: unknown, context: string): StorageError {
  if (err instanceof StorageError) return err;
  const name = errorName(err);
  if (name === "NotFoundError") {
    return new StorageError("not_found", `${context}: not found`, { cause: err });
  }
  if (name === "QuotaExceededError") {
    return new StorageError("quota_exceeded", `${context}: storage quota exceeded`, { cause: err });
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new StorageError("io", `${context}: ${detail}`, { cause: err });
}

function assertSafeProjectId(id: string): void {
  if (!isSafeProjectId(id)) {
    throw new StorageError("invalid_name", `Invalid project id: "${id}"`);
  }
}

function assertSafeMediaName(name: string): void {
  if (!isSafeMediaName(name)) {
    throw new StorageError("invalid_name", `Invalid media name: "${name}"`);
  }
}

function toBufferSource(bytes: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (bytes instanceof ArrayBuffer) {
    return new Uint8Array(bytes.slice(0));
  }
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function projectFileName(id: string): string {
  return `${id}.json`;
}

export class OpfsStore {
  private readonly makeId: () => string;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(
    private readonly root: OpfsDir,
    private readonly storage: StorageManagerLike | null = null,
    options?: OpfsStoreOptions,
  ) {
    this.makeId = options?.makeId ?? defaultMakeId;
  }

  /** Opens the origin's OPFS root via `navigator.storage.getDirectory()`. */
  static async open(options?: OpfsStoreOptions): Promise<OpfsStore> {
    const storage =
      typeof navigator !== "undefined" ? (navigator.storage as StorageManagerLike | undefined) : undefined;
    if (!isOpfsSupported(storage)) {
      throw new StorageError("unsupported", "Origin Private File System is not supported in this context");
    }
    try {
      const root = await storage!.getDirectory!();
      return new OpfsStore(wrapBrowserDir(root as FileSystemDirectoryHandle), storage!, options);
    } catch (err) {
      if (err instanceof StorageError) throw err;
      if (errorName(err) === "SecurityError") {
        throw new StorageError("unsupported", "Origin Private File System access was denied", { cause: err });
      }
      throw mapError(err, "open OPFS root");
    }
  }

  /** Lists saved projects sorted by `updatedAt` descending (tie-break by `id` ascending). */
  async listProjects(): Promise<ProjectMeta[]> {
    let dir: OpfsDir;
    try {
      dir = await this.root.getDirectoryHandle(PROJECTS_DIR, { create: false });
    } catch (err) {
      if (isNotFoundError(err)) return [];
      throw mapError(err, "list projects");
    }

    const projects: ProjectMeta[] = [];
    try {
      for await (const [entryName, handle] of dir.entries()) {
        if (handle.kind !== "file") continue;
        if (entryName.startsWith(".") || entryName.endsWith(".tmp") || !entryName.endsWith(".json")) continue;

        const id = entryName.slice(0, -".json".length);
        if (!isSafeProjectId(id)) continue;

        try {
          const file = await handle.getFile();
          const text = await file.text();
          const parsed: unknown = JSON.parse(text);
          if (!isJsonObject(parsed)) continue;
          const rawName = parsed.name;
          const name = typeof rawName === "string" && rawName.length > 0 ? rawName : id;
          projects.push({ id, name, updatedAt: file.lastModified });
        } catch {
          // Skip corrupt or concurrently removed project files so healthy projects remain accessible.
          continue;
        }
      }
    } catch (err) {
      throw mapError(err, "list projects");
    }

    projects.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return projects;
  }

  /** Creates a new empty v1 project, writes it atomically, and returns its metadata. */
  async createProject(name: string, sampleRate = DEFAULT_SAMPLE_RATE): Promise<ProjectMeta> {
    if (!Number.isInteger(sampleRate) || sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
      throw new StorageError(
        "invalid_json",
        `Invalid sample rate ${sampleRate} (expected integer in ${MIN_SAMPLE_RATE}..${MAX_SAMPLE_RATE})`,
      );
    }
    const cleanName = name.trim() || DEFAULT_PROJECT_NAME;
    const id = this.makeId();
    assertSafeProjectId(id);

    const project: Project = {
      version: PROJECT_VERSION,
      name: cleanName,
      sample_rate: sampleRate,
      tempo_bpm: 120,
      time_signature: [4, 4],
      master: { volume_db: 0 },
      tracks: [],
      loop_range: null,
      loop_enabled: false,
      metronome: false,
      record_offset_frames: 0,
      next_id: 1,
    };
    const data = toBufferSource(encoder.encode(JSON.stringify(project, null, 2)));

    return this.enqueue(`project:${id}`, async () => {
      const dir = await this.getSubdir(PROJECTS_DIR, true, `create project "${id}"`);
      const fileName = projectFileName(id);
      await this.writeFileAtomic(dir, fileName, data, `create project "${id}"`);
      try {
        const handle = await dir.getFileHandle(fileName, { create: false });
        const file = await handle.getFile();
        return { id, name: cleanName, updatedAt: file.lastModified };
      } catch (err) {
        throw mapError(err, `create project "${id}"`);
      }
    });
  }

  /** Reads raw project JSON text for `id`. Throws `StorageError("not_found")` if missing. */
  async readProject(id: string): Promise<string> {
    assertSafeProjectId(id);
    const context = `read project "${id}"`;
    const dir = await this.getSubdir(PROJECTS_DIR, false, context);
    try {
      const handle = await dir.getFileHandle(projectFileName(id), { create: false });
      const file = await handle.getFile();
      return await file.text();
    } catch (err) {
      throw mapError(err, context);
    }
  }

  /** Validates and atomically writes project JSON for `id` (upserts if missing). */
  async writeProject(id: string, json: string | Project): Promise<void> {
    assertSafeProjectId(id);
    const text = serializeAndValidateProjectJson(json);
    const data = toBufferSource(encoder.encode(text));

    await this.enqueue(`project:${id}`, async () => {
      const context = `write project "${id}"`;
      const dir = await this.getSubdir(PROJECTS_DIR, true, context);
      await this.writeFileAtomic(dir, projectFileName(id), data, context);
    });
  }

  /** Deletes `projects/<id>.json` without touching shared media. Throws `not_found` if missing. */
  async deleteProject(id: string): Promise<void> {
    assertSafeProjectId(id);
    await this.enqueue(`project:${id}`, async () => {
      const context = `delete project "${id}"`;
      const dir = await this.getSubdir(PROJECTS_DIR, false, context);
      try {
        await dir.removeEntry(projectFileName(id));
      } catch (err) {
        throw mapError(err, context);
      }
    });
  }

  /** Returns true if content-addressed media `name` exists in `media/`. */
  async hasMedia(name: string): Promise<boolean> {
    assertSafeMediaName(name);
    try {
      const dir = await this.root.getDirectoryHandle(MEDIA_DIR, { create: false });
      await dir.getFileHandle(name, { create: false });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) return false;
      throw mapError(err, `check media "${name}"`);
    }
  }

  /**
   * Atomically writes content-addressed media `name` into `media/`.
   * Skips the write if `media/<name>` already exists.
   */
  async writeMedia(name: string, bytes: Uint8Array | ArrayBuffer): Promise<void> {
    assertSafeMediaName(name);
    const data = toBufferSource(bytes);

    await this.enqueue(`media:${name}`, async () => {
      if (await this.hasMedia(name)) return;
      const context = `write media "${name}"`;
      const dir = await this.getSubdir(MEDIA_DIR, true, context);
      await this.writeFileAtomic(dir, name, data, context);
    });
  }

  /** Reads media `name` as raw bytes. Throws `StorageError("not_found")` if missing. */
  async readMedia(name: string): Promise<Uint8Array> {
    assertSafeMediaName(name);
    const context = `read media "${name}"`;
    const dir = await this.getSubdir(MEDIA_DIR, false, context);
    try {
      const handle = await dir.getFileHandle(name, { create: false });
      const file = await handle.getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch (err) {
      throw mapError(err, context);
    }
  }

  /** Deletes media files not in `keep` (after a project is deleted). Returns how many went. */
  async removeMediaExcept(keep: ReadonlySet<string>): Promise<number> {
    const context = "clean up media";
    let dir: OpfsDir;
    try {
      dir = await this.root.getDirectoryHandle(MEDIA_DIR, { create: false });
    } catch (err) {
      if (isNotFoundError(err)) return 0;
      throw mapError(err, context);
    }
    try {
      const names: string[] = [];
      for await (const [name, handle] of dir.entries()) if (handle.kind === "file" && !keep.has(name)) names.push(name);
      for (const n of names) await dir.removeEntry(n);
      return names.length;
    } catch (err) {
      throw mapError(err, context);
    }
  }

  /** Returns browser storage usage and quota estimates, defaulting missing values to 0. */
  async usage(): Promise<StorageUsage> {
    if (!this.storage || typeof this.storage.estimate !== "function") {
      return { usage: 0, quota: 0 };
    }
    try {
      const est = await this.storage.estimate();
      const usage = typeof est?.usage === "number" && Number.isFinite(est.usage) ? est.usage : 0;
      const quota = typeof est?.quota === "number" && Number.isFinite(est.quota) ? est.quota : 0;
      return { usage, quota };
    } catch (err) {
      throw mapError(err, "estimate storage usage");
    }
  }

  /** Requests persistent storage (best-effort: returns false if denied or unsupported). */
  async persist(): Promise<boolean> {
    if (!this.storage) return false;
    try {
      if (typeof this.storage.persisted === "function" && (await this.storage.persisted())) {
        return true;
      }
      if (typeof this.storage.persist === "function") {
        return Boolean(await this.storage.persist());
      }
      return false;
    } catch {
      return false;
    }
  }

  private async getSubdir(name: string, create: boolean, context: string): Promise<OpfsDir> {
    try {
      return await this.root.getDirectoryHandle(name, { create });
    } catch (err) {
      throw mapError(err, context);
    }
  }

  private enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, tail);
    void tail.finally(() => {
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    });
    return run;
  }

  /**
   * Writes `targetName` so readers see either the old or the new content, never a mix:
   * a `FileSystemWritableFileStream` writes to the browser's own swap file and only replaces the
   * target on `close()` (abort / a crash leaves the old file). A file that didn't exist before
   * is removed again when the write fails, so no empty file is left behind.
   */
  private async writeFileAtomic(
    dir: OpfsDir,
    targetName: string,
    data: Uint8Array<ArrayBuffer>,
    context: string,
  ): Promise<void> {
    let existed = true;
    try {
      await dir.getFileHandle(targetName, { create: false });
    } catch (err) {
      if (!isNotFoundError(err)) throw mapError(err, context);
      existed = false;
    }

    let writable: OpfsWritable | undefined;
    let closed = false;
    try {
      const handle = await dir.getFileHandle(targetName, { create: true });
      writable = await handle.createWritable();
      await writable.write(data);
      await writable.close();
      closed = true;
    } catch (err) {
      if (writable && !closed && typeof writable.abort === "function") {
        await writable.abort().catch(() => {});
      }
      if (!existed) {
        await dir.removeEntry(targetName).catch(() => {});
      }
      throw mapError(err, context);
    }
  }
}

function serializeAndValidateProjectJson(json: string | Project): string {
  if (typeof json === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (err) {
      throw new StorageError("invalid_json", "Project payload is not valid JSON", { cause: err });
    }
    if (!isJsonObject(parsed)) {
      throw new StorageError("invalid_json", "Project JSON must be an object");
    }
    return json;
  }
  if (!isJsonObject(json)) {
    throw new StorageError("invalid_json", "Project payload must be an object");
  }
  try {
    return JSON.stringify(json, null, 2);
  } catch (err) {
    throw new StorageError("invalid_json", "Project object could not be serialized to JSON", { cause: err });
  }
}
