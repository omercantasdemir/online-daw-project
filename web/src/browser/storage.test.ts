import { afterEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/engine/protocol";
import {
  isOpfsSupported,
  isSafeMediaName,
  isSafeProjectId,
  OpfsStore,
  StorageError,
  wrapBrowserDir,
  type OpfsDir,
  type OpfsFile,
  type OpfsWritable,
  type StorageManagerLike,
} from "./storage";

function domError(name: string, message = name): DOMException {
  return new DOMException(message, name);
}

interface FaultHooks {
  onWrite?: (dir: string, name: string, bytes: Uint8Array) => void | Promise<void>;
  onClose?: (dir: string, name: string) => void | Promise<void>;
  onMove?: (dir: string, from: string, to: string) => void | Promise<void>;
  onRemove?: (dir: string, name: string) => void | Promise<void>;
}

interface MemoryOpfsConfig {
  now?: () => number;
  supportMove?: boolean;
  faults?: FaultHooks;
}

class MemoryOpfsFile implements OpfsFile {
  readonly kind = "file" as const;
  private bytes: Uint8Array;
  private lastModified: number;
  move?: (newName: string) => Promise<void>;

  constructor(
    public name: string,
    private readonly parent: MemoryOpfsDir,
    private readonly state: MemoryOpfsState,
    initialBytes: Uint8Array = new Uint8Array(0),
    lastModified?: number,
  ) {
    this.bytes = new Uint8Array(initialBytes);
    this.lastModified = lastModified ?? state.now();
    if (state.supportMove) {
      this.move = async (newName: string) => {
        const oldName = this.name;
        this.state.ops.push(`move:${this.parent.name}/${oldName}->${newName}`);
        await this.state.faults.onMove?.(this.parent.name, oldName, newName);
        this.parent.moveChild(oldName, newName, this);
        this.state.moveCount++;
      };
    }
  }

  async getFile() {
    const snapshot = new Uint8Array(this.bytes);
    const modified = this.lastModified;
    return {
      lastModified: modified,
      async text(): Promise<string> {
        return new TextDecoder().decode(snapshot);
      },
      async arrayBuffer(): Promise<ArrayBuffer> {
        return snapshot.buffer.slice(snapshot.byteOffset, snapshot.byteOffset + snapshot.byteLength);
      },
    };
  }

  async createWritable(): Promise<OpfsWritable> {
    const chunks: Uint8Array[] = [];
    let closed = false;
    let aborted = false;
    const file = this;
    return {
      async write(data: BufferSource): Promise<void> {
        if (closed || aborted) throw new Error("writable stream is already closed");
        const chunk =
          data instanceof ArrayBuffer
            ? new Uint8Array(data.slice(0))
            : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
        file.state.ops.push(`write:${file.parent.name}/${file.name}`);
        await file.state.faults.onWrite?.(file.parent.name, file.name, chunk);
        chunks.push(chunk);
        file.state.writeCount++;
      },
      async close(): Promise<void> {
        if (closed || aborted) return;
        file.state.ops.push(`close:${file.parent.name}/${file.name}`);
        await file.state.faults.onClose?.(file.parent.name, file.name);
        const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        file.bytes = merged;
        file.lastModified = file.state.now();
        closed = true;
      },
      async abort(): Promise<void> {
        aborted = true;
        chunks.length = 0;
        file.state.abortCount++;
        file.state.ops.push(`abort:${file.parent.name}/${file.name}`);
      },
    };
  }
}

interface MemoryOpfsState {
  now: () => number;
  supportMove: boolean;
  faults: FaultHooks;
  writeCount: number;
  moveCount: number;
  abortCount: number;
  ops: string[];
}

class MemoryOpfsDir implements OpfsDir {
  readonly kind = "directory" as const;
  private readonly children = new Map<string, MemoryOpfsDir | MemoryOpfsFile>();
  readonly state: MemoryOpfsState;

  constructor(
    public readonly name: string,
    configOrState?: MemoryOpfsConfig | MemoryOpfsState,
  ) {
    if (configOrState && "ops" in configOrState) {
      this.state = configOrState;
    } else {
      let tick = 1_700_000_000_000;
      this.state = {
        now: configOrState?.now ?? (() => (tick += 1000)),
        supportMove: configOrState?.supportMove ?? true,
        faults: configOrState?.faults ?? {},
        writeCount: 0,
        moveCount: 0,
        abortCount: 0,
        ops: [],
      };
    }
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDir> {
    const existing = this.children.get(name);
    if (existing) {
      if (existing.kind !== "directory") throw domError("TypeMismatchError", `${name} is not a directory`);
      return existing;
    }
    if (!options?.create) throw domError("NotFoundError", `directory ${name} not found`);
    const dir = new MemoryOpfsDir(name, this.state);
    this.children.set(name, dir);
    return dir;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFile> {
    const existing = this.children.get(name);
    if (existing) {
      if (existing.kind !== "file") throw domError("TypeMismatchError", `${name} is not a file`);
      return existing;
    }
    if (!options?.create) throw domError("NotFoundError", `file ${name} not found`);
    const file = new MemoryOpfsFile(name, this, this.state);
    this.children.set(name, file);
    return file;
  }

  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    await this.state.faults.onRemove?.(this.name, name);
    const existing = this.children.get(name);
    if (!existing) throw domError("NotFoundError", `${name} not found`);
    if (existing.kind === "directory" && existing.children.size > 0 && !options?.recursive) {
      throw domError("InvalidModificationError", `${name} is not empty`);
    }
    this.children.delete(name);
    this.state.ops.push(`remove:${this.name}/${name}`);
  }

  entries(): AsyncIterable<[string, OpfsDir | OpfsFile]> {
    const snapshot = Array.from(this.children.entries());
    return {
      async *[Symbol.asyncIterator]() {
        for (const entry of snapshot) {
          yield entry;
        }
      },
    };
  }

  moveChild(oldName: string, newName: string, file: MemoryOpfsFile): void {
    if (this.children.get(oldName) !== file) {
      throw domError("NotFoundError", `${oldName} not found`);
    }
    this.children.delete(oldName);
    file.name = newName;
    this.children.set(newName, file);
  }

  /** Test helper: inspect entry names directly without touching OPFS state. */
  listNames(subdir?: string): string[] {
    if (!subdir) return Array.from(this.children.keys()).sort();
    const child = this.children.get(subdir);
    if (!child || child.kind !== "directory") return [];
    return Array.from(child.children.keys()).sort();
  }

  /** Test helper: seed a raw file (e.g. orphan .tmp or corrupt JSON) inside a subdirectory. */
  seedFile(subdir: string, name: string, content: string | Uint8Array, lastModified?: number): void {
    let dir = this.children.get(subdir);
    if (!dir) {
      dir = new MemoryOpfsDir(subdir, this.state);
      this.children.set(subdir, dir);
    }
    if (dir.kind !== "directory") throw new Error(`${subdir} is not a directory`);
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    dir.children.set(name, new MemoryOpfsFile(name, dir, this.state, bytes, lastModified));
  }

  /** Test helper: seed an empty subdirectory inside another subdirectory. */
  seedSubdir(parentDir: string, name: string): void {
    let dir = this.children.get(parentDir);
    if (!dir) {
      dir = new MemoryOpfsDir(parentDir, this.state);
      this.children.set(parentDir, dir);
    }
    if (dir.kind !== "directory") throw new Error(`${parentDir} is not a directory`);
    dir.children.set(name, new MemoryOpfsDir(name, this.state));
  }
}

function makeSeqIds(prefix = "proj"): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

async function expectStorageError(promise: Promise<unknown>, code: StorageError["code"]): Promise<StorageError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(StorageError);
    const storageErr = err as StorageError;
    expect(storageErr.code).toBe(code);
    return storageErr;
  }
  throw new Error(`Expected StorageError("${code}"), but promise resolved`);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("validation helpers", () => {
  it("validates project IDs strictly", () => {
    expect(isSafeProjectId("a")).toBe(true);
    expect(isSafeProjectId("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isSafeProjectId("Song_1-take2")).toBe(true);
    expect(isSafeProjectId("a".repeat(128))).toBe(true);

    expect(isSafeProjectId("")).toBe(false);
    expect(isSafeProjectId("a".repeat(129))).toBe(false);
    expect(isSafeProjectId("-leading-dash")).toBe(false);
    expect(isSafeProjectId("_leading_under")).toBe(false);
    expect(isSafeProjectId(".hidden")).toBe(false);
    expect(isSafeProjectId("..")).toBe(false);
    expect(isSafeProjectId("../escape")).toBe(false);
    expect(isSafeProjectId("a/b")).toBe(false);
    expect(isSafeProjectId("a\\b")).toBe(false);
    expect(isSafeProjectId("song.json")).toBe(false);
    expect(isSafeProjectId("with space")).toBe(false);
    expect(isSafeProjectId("şarkı")).toBe(false);
  });

  it("validates media names matching engine rules and blocking .tmp", () => {
    expect(isSafeMediaName("471eda8a81add8ed.wav")).toBe(true);
    expect(isSafeMediaName("9f2c41aa0b7e3d55.nam")).toBe(true);
    expect(isSafeMediaName("take_01-mix.wav")).toBe(true);
    expect(isSafeMediaName("a".repeat(128))).toBe(true);

    expect(isSafeMediaName("")).toBe(false);
    expect(isSafeMediaName("a".repeat(129))).toBe(false);
    expect(isSafeMediaName(".hidden.wav")).toBe(false);
    expect(isSafeMediaName("..")).toBe(false);
    expect(isSafeMediaName("../a.wav")).toBe(false);
    expect(isSafeMediaName("a..b.wav")).toBe(false);
    expect(isSafeMediaName("dir/a.wav")).toBe(false);
    expect(isSafeMediaName("dir\\a.wav")).toBe(false);
    expect(isSafeMediaName("file.tmp")).toBe(false);
    expect(isSafeMediaName("file.TMP")).toBe(false);
    expect(isSafeMediaName("has space.wav")).toBe(false);
  });

  it("detects OPFS support safely across environments", () => {
    expect(isOpfsSupported({ getDirectory: async () => ({}) })).toBe(true);
    expect(isOpfsSupported({})).toBe(false);
    expect(isOpfsSupported(null)).toBe(false);

    vi.stubGlobal("navigator", undefined);
    expect(isOpfsSupported()).toBe(false);

    vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({}) } });
    expect(isOpfsSupported()).toBe(true);
  });
});

describe("OpfsStore project CRUD", () => {
  it("returns an empty list on a fresh OPFS root without creating directories", async () => {
    const root = new MemoryOpfsDir("");
    const store = new OpfsStore(root);

    await expect(store.listProjects()).resolves.toEqual([]);
    expect(root.listNames()).toEqual([]);
  });

  it("creates, reads, lists, updates, and deletes projects", async () => {
    let clock = 1_700_000_001_000;
    const root = new MemoryOpfsDir("", { now: () => clock });
    const store = new OpfsStore(root, null, { makeId: makeSeqIds() });

    const created = await store.createProject("  Yeni şarkı  ");
    expect(created).toEqual({
      id: "proj-1",
      name: "Yeni şarkı",
      updatedAt: 1_700_000_001_000,
    });

    const raw = await store.readProject("proj-1");
    const parsed = JSON.parse(raw) as Project;
    expect(parsed).toEqual({
      version: 1,
      name: "Yeni şarkı",
      sample_rate: 48000,
      tempo_bpm: 120,
      time_signature: [4, 4],
      master: { volume_db: 0 },
      tracks: [],
      loop_range: null,
      loop_enabled: false,
      metronome: false,
      record_offset_frames: 0,
      next_id: 1,
    });

    // Update via Project object (including rename).
    clock = 1_700_000_002_000;
    parsed.name = "Renamed Riff";
    parsed.tempo_bpm = 142;
    await store.writeProject("proj-1", parsed);

    const afterObjWrite = JSON.parse(await store.readProject("proj-1")) as Project;
    expect(afterObjWrite.name).toBe("Renamed Riff");
    expect(afterObjWrite.tempo_bpm).toBe(142);

    // Update via raw JSON string (preserves exact text).
    clock = 1_700_000_003_000;
    const compactJson = JSON.stringify({ ...afterObjWrite, name: "Final Mix", tempo_bpm: 128 });
    await store.writeProject("proj-1", compactJson);
    await expect(store.readProject("proj-1")).resolves.toBe(compactJson);

    const list = await store.listProjects();
    expect(list).toEqual([{ id: "proj-1", name: "Final Mix", updatedAt: 1_700_000_003_000 }]);

    await store.deleteProject("proj-1");
    await expect(store.listProjects()).resolves.toEqual([]);
    await expectStorageError(store.readProject("proj-1"), "not_found");
  });

  it("normalizes blank project names, supports custom sample rates, and allows duplicate display names", async () => {
    const root = new MemoryOpfsDir("");
    const store = new OpfsStore(root, null, { makeId: makeSeqIds("song") });

    const a = await store.createProject("   ", 44100);
    const b = await store.createProject("Untitled", 8000);
    const c = await store.createProject("Untitled", 384000);

    expect(a.name).toBe("Untitled");
    expect(b.name).toBe("Untitled");
    expect(c.name).toBe("Untitled");
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);

    expect((JSON.parse(await store.readProject(a.id)) as Project).sample_rate).toBe(44100);
    expect((JSON.parse(await store.readProject(b.id)) as Project).sample_rate).toBe(8000);
    expect((JSON.parse(await store.readProject(c.id)) as Project).sample_rate).toBe(384000);

    await expectStorageError(store.createProject("Bad", 7999), "invalid_json");
    await expectStorageError(store.createProject("Bad", 384001), "invalid_json");
    await expectStorageError(store.createProject("Bad", 48000.5), "invalid_json");
    await expectStorageError(store.createProject("Bad", Number.NaN), "invalid_json");
  });

  it("sorts listProjects descending by updatedAt with ascending id tie-break", async () => {
    let clock = 10_000;
    const root = new MemoryOpfsDir("", { now: () => clock });
    const store = new OpfsStore(root);

    clock = 20_000;
    await store.writeProject("beta", JSON.stringify({ version: 1, name: "Beta" }));
    clock = 20_000;
    await store.writeProject("alpha", JSON.stringify({ version: 1, name: "Alpha" }));
    clock = 30_000;
    await store.writeProject("gamma", JSON.stringify({ version: 1, name: "Gamma" }));
    clock = 10_000;
    await store.writeProject("delta", JSON.stringify({ version: 1, name: "Delta" }));

    const listed = await store.listProjects();
    expect(listed.map((p) => p.id)).toEqual(["gamma", "alpha", "beta", "delta"]);
  });

  it("supports upsert on writeProject and throws not_found on missing deleteProject", async () => {
    const root = new MemoryOpfsDir("");
    const store = new OpfsStore(root);

    await expectStorageError(store.deleteProject("missing"), "not_found");

    await store.writeProject("restored-1", JSON.stringify({ version: 1, name: "Restored" }));
    expect(await store.listProjects()).toMatchObject([{ id: "restored-1", name: "Restored" }]);

    await store.deleteProject("restored-1");
    await expectStorageError(store.deleteProject("restored-1"), "not_found");
  });
});

describe("OpfsStore crash-safe atomic writes", () => {
  it("writes the target through one writable stream (committed on close), no temp files", async () => {
    const root = new MemoryOpfsDir("");
    const store = new OpfsStore(root);

    await store.writeProject("p1", JSON.stringify({ version: 1, name: "Safe" }));

    expect(root.listNames("projects")).toEqual(["p1.json"]);
    expect(root.state.moveCount).toBe(0);
    expect(root.state.ops).toEqual(["write:projects/p1.json", "close:projects/p1.json"]);
  });

  it("preserves the previous file and cleans up temp file when write fails", async () => {
    let failWrites = false;
    const root = new MemoryOpfsDir("", {
      faults: {
        onWrite: () => {
          if (failWrites) throw domError("UnknownError", "disk hiccup");
        },
      },
    });
    const store = new OpfsStore(root);

    const v1 = JSON.stringify({ version: 1, name: "Good V1" });
    await store.writeProject("p1", v1);

    failWrites = true;
    await expectStorageError(store.writeProject("p1", JSON.stringify({ version: 1, name: "Corrupt V2" })), "io");

    expect(await store.readProject("p1")).toBe(v1);
    expect(root.listNames("projects")).toEqual(["p1.json"]);
    expect(root.state.abortCount).toBe(1);
  });

  it("preserves the previous file and cleans up temp file when close fails", async () => {
    let failClose = false;
    const root = new MemoryOpfsDir("", {
      faults: {
        onClose: () => {
          if (failClose) throw domError("QuotaExceededError", "out of space");
        },
      },
    });
    const store = new OpfsStore(root);

    const v1 = JSON.stringify({ version: 1, name: "Before Full Disk" });
    await store.writeProject("p1", v1);

    failClose = true;
    await expectStorageError(
      store.writeProject("p1", JSON.stringify({ version: 1, name: "Too Big" })),
      "quota_exceeded",
    );

    expect(await store.readProject("p1")).toBe(v1);
    expect(root.listNames("projects")).toEqual(["p1.json"]);
  });

  it("ignores orphan .tmp, hidden, non-json, directory, and corrupt files in listProjects", async () => {
    const root = new MemoryOpfsDir("");
    const store = new OpfsStore(root);

    root.seedFile("projects", "healthy.json", JSON.stringify({ version: 1, name: "Healthy" }), 5000);
    root.seedFile("projects", "nameless.json", JSON.stringify({ version: 1 }), 4000);
    root.seedFile("projects", "healthy.json.99.tmp", '{"version":1,"name":"Half', 9000);
    root.seedFile("projects", ".hidden.json", JSON.stringify({ version: 1, name: "Hidden" }), 9000);
    root.seedFile("projects", "notes.txt", "not a project", 9000);
    root.seedFile("projects", "corrupt.json", "{not valid json", 9000);
    root.seedFile("projects", "array.json", "[1, 2, 3]", 9000);
    root.seedFile("projects", "-bad-id.json", JSON.stringify({ version: 1, name: "Bad ID" }), 9000);
    root.seedSubdir("projects", "nested.json");

    const listed = await store.listProjects();
    expect(listed).toEqual([
      { id: "healthy", name: "Healthy", updatedAt: 5000 },
      { id: "nameless", name: "nameless", updatedAt: 4000 },
    ]);
  });

  it("works the same when FileSystemFileHandle.move is unavailable", async () => {
    let failWrite = false;
    const root = new MemoryOpfsDir("", {
      supportMove: false,
      faults: {
        onWrite: () => {
          if (failWrite) throw domError("QuotaExceededError", "disk full");
        },
      },
    });
    const store = new OpfsStore(root);

    // Failed first write must not leave a 0-byte target or orphan temp file.
    failWrite = true;
    await expectStorageError(
      store.writeProject("new-proj", JSON.stringify({ version: 1, name: "Never Saved" })),
      "quota_exceeded",
    );
    expect(root.listNames("projects")).toEqual([]);

    // Successful write and overwrite without .move().
    failWrite = false;
    const v1 = JSON.stringify({ version: 1, name: "Fallback V1" });
    await store.writeProject("p1", v1);
    expect(await store.readProject("p1")).toBe(v1);
    expect(root.listNames("projects")).toEqual(["p1.json"]);
    expect(root.state.moveCount).toBe(0);

    // Failed overwrite keeps previous target intact and cleans up temp file.
    failWrite = true;
    await expectStorageError(
      store.writeProject("p1", JSON.stringify({ version: 1, name: "Fallback V2" })),
      "quota_exceeded",
    );
    expect(await store.readProject("p1")).toBe(v1);
    expect(root.listNames("projects")).toEqual(["p1.json"]);
  });
});

describe("OpfsStore concurrency", () => {
  it("serializes overlapping writeProject calls for the same id in FIFO order", async () => {
    let releaseFirstWrite: (() => void) | null = null;
    let firstWriteBlocked = false;
    const root = new MemoryOpfsDir("", {
      faults: {
        onWrite: async (_dir, name) => {
          if (name === "p1.json" && !firstWriteBlocked) {
            firstWriteBlocked = true;
            await new Promise<void>((resolve) => {
              releaseFirstWrite = resolve;
            });
          }
        },
      },
    });
    const store = new OpfsStore(root);

    const v1 = JSON.stringify({ version: 1, name: "First (slow)" });
    const v2 = JSON.stringify({ version: 1, name: "Second (fast)" });

    const p1 = store.writeProject("p1", v1);
    const p2 = store.writeProject("p1", v2);

    // Wait until the first write is inside onWrite, then release it.
    await new Promise((r) => setTimeout(r, 10));
    expect(releaseFirstWrite).not.toBeNull();
    releaseFirstWrite!();

    await Promise.all([p1, p2]);
    expect(await store.readProject("p1")).toBe(v2);
    expect(root.listNames("projects")).toEqual(["p1.json"]);
  });

  it("continues processing queued writes after an earlier failure on the same key", async () => {
    let shouldFail = true;
    const root = new MemoryOpfsDir("", {
      faults: {
        onWrite: () => {
          if (shouldFail) {
            shouldFail = false;
            throw domError("UnknownError", "transient");
          }
        },
      },
    });
    const store = new OpfsStore(root);

    const p1 = store.writeProject("p1", JSON.stringify({ version: 1, name: "Fails" }));
    const p2 = store.writeProject("p1", JSON.stringify({ version: 1, name: "Succeeds" }));

    await expectStorageError(p1, "io");
    await expect(p2).resolves.toBeUndefined();
    expect(JSON.parse(await store.readProject("p1")).name).toBe("Succeeds");
  });

  it("deduplicates concurrent writeMedia calls for the same content name", async () => {
    let releaseFirst: (() => void) | null = null;
    let blocked = false;
    const root = new MemoryOpfsDir("", {
      faults: {
        onWrite: async () => {
          if (!blocked) {
            blocked = true;
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
        },
      },
    });
    const store = new OpfsStore(root);

    const payload = new Uint8Array([1, 2, 3, 4]);
    const w1 = store.writeMedia("471eda8a81add8ed.wav", payload);
    const w2 = store.writeMedia("471eda8a81add8ed.wav", payload);

    await new Promise((r) => setTimeout(r, 10));
    releaseFirst!();

    await Promise.all([w1, w2]);
    expect(root.state.writeCount).toBe(1);
    expect(root.listNames("media")).toEqual(["471eda8a81add8ed.wav"]);
  });
});

describe("OpfsStore shared media", () => {
  it("writes, checks, reads, and deduplicates binary WAV and UTF-8 NAM media", async () => {
    const root = new MemoryOpfsDir("");
    const store = new OpfsStore(root);

    expect(await store.hasMedia("471eda8a81add8ed.wav")).toBe(false);
    expect(root.listNames()).toEqual([]);

    const wavBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0xff, 0x7f, 0x80]);
    await store.writeMedia("471eda8a81add8ed.wav", wavBytes);
    expect(await store.hasMedia("471eda8a81add8ed.wav")).toBe(true);
    expect(Array.from(await store.readMedia("471eda8a81add8ed.wav"))).toEqual(Array.from(wavBytes));

    // Second write with the same content-addressed name is skipped.
    const writesBefore = root.state.writeCount;
    await store.writeMedia("471eda8a81add8ed.wav", new Uint8Array([9, 9, 9]));
    expect(root.state.writeCount).toBe(writesBefore);
    expect(Array.from(await store.readMedia("471eda8a81add8ed.wav"))).toEqual(Array.from(wavBytes));

    // UTF-8 .nam model via ArrayBuffer.
    const namText = JSON.stringify({ version: "0.5.4", architecture: "WaveNet", weights: [0.1, -0.2] });
    const namEncoded = new TextEncoder().encode(namText);
    const namBuffer = namEncoded.buffer.slice(namEncoded.byteOffset, namEncoded.byteOffset + namEncoded.byteLength);
    await store.writeMedia("9f2c41aa0b7e3d55.nam", namBuffer);
    expect(new TextDecoder().decode(await store.readMedia("9f2c41aa0b7e3d55.nam"))).toBe(namText);
  });

  it("writes only the requested slice when given a Uint8Array subview and isolates from caller mutation", async () => {
    const root = new MemoryOpfsDir("");
    const store = new OpfsStore(root);

    const backing = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const subview = backing.subarray(2, 5); // [30, 40, 50]
    const writePromise = store.writeMedia("slice.wav", subview);
    backing.fill(99); // Mutate immediately after calling writeMedia.
    await writePromise;

    expect(Array.from(await store.readMedia("slice.wav"))).toEqual([30, 40, 50]);
  });

  it("keeps shared media intact when a project is deleted", async () => {
    const root = new MemoryOpfsDir("");
    const store = new OpfsStore(root, null, { makeId: makeSeqIds() });

    const p1 = await store.createProject("Song A");
    await store.createProject("Song B");
    const media = new Uint8Array([1, 2, 3, 4, 5]);
    await store.writeMedia("shared1234567890.wav", media);

    await store.deleteProject(p1.id);

    expect(await store.hasMedia("shared1234567890.wav")).toBe(true);
    expect(Array.from(await store.readMedia("shared1234567890.wav"))).toEqual([1, 2, 3, 4, 5]);
  });

  it("leaves hasMedia false and cleans up temp file if writeMedia fails mid-write", async () => {
    const root = new MemoryOpfsDir("", {
      faults: {
        onWrite: () => {
          throw domError("QuotaExceededError", "quota full");
        },
      },
    });
    const store = new OpfsStore(root);

    await expectStorageError(store.writeMedia("deadbeef12345678.wav", new Uint8Array([1, 2, 3])), "quota_exceeded");
    expect(await store.hasMedia("deadbeef12345678.wav")).toBe(false);
    expect(root.listNames("media")).toEqual([]);
  });
});

describe("OpfsStore quota, persistence, and browser open()", () => {
  it("reports usage() and normalizes missing fields or missing API", async () => {
    const root = new MemoryOpfsDir("");

    const storeFull = new OpfsStore(root, {
      estimate: async () => ({ usage: 12345, quota: 999999 }),
    });
    expect(await storeFull.usage()).toEqual({ usage: 12345, quota: 999999 });

    const storePartial = new OpfsStore(root, {
      estimate: async () => ({}),
    });
    expect(await storePartial.usage()).toEqual({ usage: 0, quota: 0 });

    const storeNoApi = new OpfsStore(root, null);
    expect(await storeNoApi.usage()).toEqual({ usage: 0, quota: 0 });
  });

  it("handles persist() across already-persisted, granted, denied, error, and missing API cases", async () => {
    const root = new MemoryOpfsDir("");

    const persistSpy = vi.fn(async () => false);
    const alreadyPersisted = new OpfsStore(root, {
      persisted: async () => true,
      persist: persistSpy,
    });
    expect(await alreadyPersisted.persist()).toBe(true);
    expect(persistSpy).not.toHaveBeenCalled();

    const granted = new OpfsStore(root, {
      persisted: async () => false,
      persist: async () => true,
    });
    expect(await granted.persist()).toBe(true);

    const denied = new OpfsStore(root, {
      persisted: async () => false,
      persist: async () => false,
    });
    expect(await denied.persist()).toBe(false);

    const rejecting = new OpfsStore(root, {
      persisted: async () => {
        throw new Error("blocked");
      },
    });
    expect(await rejecting.persist()).toBe(false);

    const missingApi = new OpfsStore(root, null);
    expect(await missingApi.persist()).toBe(false);
  });

  it("opens via navigator.storage.getDirectory() and wraps browser handles", async () => {
    const root = new MemoryOpfsDir("");
    const storage: StorageManagerLike = {
      getDirectory: async () => root,
      estimate: async () => ({ usage: 512, quota: 4096 }),
      persisted: async () => true,
    };
    vi.stubGlobal("navigator", { storage });

    const store = await OpfsStore.open({ makeId: makeSeqIds("open") });
    const meta = await store.createProject("Browser Song");
    expect(meta.id).toBe("open-1");
    expect(await store.listProjects()).toEqual([meta]);
    expect(await store.usage()).toEqual({ usage: 512, quota: 4096 });
    expect(await store.persist()).toBe(true);
  });

  it("wraps directory handles that expose Symbol.asyncIterator instead of entries()", async () => {
    const inner = new MemoryOpfsDir("");
    inner.seedFile("projects", "iter-1.json", JSON.stringify({ version: 1, name: "AsyncIter" }), 1234);

    // Strip `.entries` on a proxy handle to exercise the Symbol.asyncIterator fallback.
    const makeAsyncIterOnlyDir = (dir: OpfsDir): FileSystemDirectoryHandle => {
      const fake = {
        kind: "directory" as const,
        name: dir.name,
        getDirectoryHandle: async (n: string, opts?: { create?: boolean }) =>
          makeAsyncIterOnlyDir(await dir.getDirectoryHandle(n, opts)),
        getFileHandle: (n: string, opts?: { create?: boolean }) => dir.getFileHandle(n, opts),
        removeEntry: (n: string, opts?: { recursive?: boolean }) => dir.removeEntry(n, opts),
        [Symbol.asyncIterator]: () => dir.entries()[Symbol.asyncIterator](),
      };
      return fake as unknown as FileSystemDirectoryHandle;
    };

    const store = new OpfsStore(wrapBrowserDir(makeAsyncIterOnlyDir(inner)));
    expect(await store.listProjects()).toEqual([{ id: "iter-1", name: "AsyncIter", updatedAt: 1234 }]);
  });

  it("throws StorageError('unsupported') when OPFS is absent or blocked by SecurityError", async () => {
    vi.stubGlobal("navigator", undefined);
    await expectStorageError(OpfsStore.open(), "unsupported");

    vi.stubGlobal("navigator", { storage: {} });
    await expectStorageError(OpfsStore.open(), "unsupported");

    vi.stubGlobal("navigator", {
      storage: {
        getDirectory: async () => {
          throw domError("SecurityError", "opaque origin");
        },
      },
    });
    await expectStorageError(OpfsStore.open(), "unsupported");
  });
});

describe("OpfsStore error handling", () => {
  it("rejects invalid project IDs and invalid media names with invalid_name", async () => {
    const root = new MemoryOpfsDir("");
    const store = new OpfsStore(root);

    for (const badId of ["", "../a", "a/b", ".hidden", "foo.json", "a".repeat(129)]) {
      await expectStorageError(store.readProject(badId), "invalid_name");
      await expectStorageError(store.writeProject(badId, '{"version":1}'), "invalid_name");
      await expectStorageError(store.deleteProject(badId), "invalid_name");
    }

    for (const badMedia of ["", "../x.wav", "dir/x.wav", ".dot", "x.tmp", "x.TMP", "a..b.wav"]) {
      await expectStorageError(store.hasMedia(badMedia), "invalid_name");
      await expectStorageError(store.writeMedia(badMedia, new Uint8Array([1])), "invalid_name");
      await expectStorageError(store.readMedia(badMedia), "invalid_name");
    }

    expect(root.listNames()).toEqual([]);
  });

  it("rejects invalid JSON payloads in writeProject without touching OPFS", async () => {
    const root = new MemoryOpfsDir("");
    const store = new OpfsStore(root);

    for (const bad of ["", "{bad", "[]", "123", "null", '"hello"', "true"]) {
      await expectStorageError(store.writeProject("p1", bad), "invalid_json");
    }

    expect(root.listNames()).toEqual([]);
    expect(root.state.writeCount).toBe(0);
  });

  it("maps missing files to not_found and preserves cause on io errors", async () => {
    const root = new MemoryOpfsDir("");
    const store = new OpfsStore(root);

    await expectStorageError(store.readProject("missing"), "not_found");
    await expectStorageError(store.readMedia("missing.wav"), "not_found");

    const cause = new Error("hardware read error");
    const brokenRoot: OpfsDir = {
      kind: "directory",
      name: "",
      async getDirectoryHandle() {
        throw cause;
      },
      async getFileHandle() {
        throw cause;
      },
      async removeEntry() {
        throw cause;
      },
      entries() {
        return {
          async *[Symbol.asyncIterator]() {
            throw cause;
          },
        };
      },
    };
    const brokenStore = new OpfsStore(brokenRoot);
    const err = await expectStorageError(brokenStore.readProject("p1"), "io");
    expect(err.cause).toBe(cause);
  });
});
