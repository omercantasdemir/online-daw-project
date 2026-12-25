import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { GoogleDrive } from "@/browser/drive";
import { Links, versionOf } from "@/browser/links";
import type { PlayerOptions } from "@/browser/player";
import type { StudioFactory, StudioLike } from "@/browser/studio";
import { type OpfsDir, type OpfsFile, OpfsStore } from "@/browser/storage";
import { type BrowserDeps, BrowserEngine, readFloatWav } from "./browser";
import type { EngineEvent, Project, Status } from "./protocol";
import { fromBase64, sendToEngine, takeFromEngine, toBase64 } from "./transfer";

// The real audio core, built by `npm run build:wasm` (CI builds it before the tests).
const wasmDir = fileURLToPath(new URL("../../public/wasm/", import.meta.url));
const built = existsSync(`${wasmDir}daw.js`);

let studio: StudioFactory;
beforeAll(async () => {
  if (!built) return;
  const m = (await import(/* @vite-ignore */ pathToFileURL(`${wasmDir}daw.js`).href)) as {
    initSync(o: { module: BufferSource }): void;
    Studio: { new (j: string): StudioLike; create(n: string, r: number): StudioLike };
  };
  m.initSync({ module: readFileSync(`${wasmDir}daw_bg.wasm`) });
  studio = { open: (j) => new m.Studio(j), create: (n, r) => m.Studio.create(n, r) };
});

const missing = () => Object.assign(new Error("not found"), { name: "NotFoundError" });
function memDir(name = ""): OpfsDir & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  const dirs = new Map<string, OpfsDir>();
  let clock = 1;
  const file = (n: string): OpfsFile => ({
    kind: "file",
    name: n,
    getFile: async () => ({
      text: async () => new TextDecoder().decode(files.get(n)),
      arrayBuffer: async () => files.get(n)!.slice().buffer as ArrayBuffer,
      lastModified: clock,
    }),
    createWritable: async () => ({
      write: async (d) => void files.set(n, new Uint8Array(d as unknown as Uint8Array).slice()),
      close: async () => void clock++,
    }),
  });
  return {
    kind: "directory",
    name,
    files,
    async getDirectoryHandle(n, o) {
      if (!dirs.has(n)) {
        if (!o?.create) throw missing();
        dirs.set(n, memDir(n));
      }
      return dirs.get(n)!;
    },
    async getFileHandle(n, o) {
      if (!files.has(n)) {
        if (!o?.create) throw missing();
        files.set(n, new Uint8Array(0));
      }
      return file(n);
    },
    async removeEntry(n) {
      if (!files.delete(n)) throw missing();
    },
    async *entries() {
      for (const n of [...files.keys()]) yield [n, file(n)] as [string, OpfsFile];
      for (const [n, d] of dirs) yield [n, d] as [string, OpfsDir];
    },
  };
}

function memStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

const wavFile = (name: string, value: number) => Object.assign(new Blob([String(value)]), { name }) as unknown as File;

function setup(over: Partial<BrowserDeps> = {}) {
  const store = over.store ?? new OpfsStore(memDir());
  const links = over.links ?? new Links(memStorage());
  let player: PlayerOptions | null = null;
  const latency = { s: 0 };
  const engine = new BrowserEngine({
    studio,
    store,
    links,
    decode: async (f, rate) => ({ sampleRate: rate, channels: [new Float32Array(rate).fill(Number(await f.text()))] }),
    makePlayer: (o) => {
      player = o;
      return {
        start: async () => {},
        stop: () => {},
        seek: () => {},
        close: async () => {},
        get latencySeconds() {
          return latency.s;
        },
      };
    },
    saveMs: 0,
    lock: async () => () => {},
    ...over,
  });
  const events: EngineEvent[] = [];
  engine.onEvent((e) => events.push(e));
  const last = <K extends EngineEvent["event"]>(k: K) => events.filter((e) => e.event === k).at(-1) as Extract<EngineEvent, { event: K }>;
  return { engine, store, links, events, last, latency, project: () => last("project").project, render: (n: number) => player!.render(n) };
}

describe("base64 for transfers", () => {
  it("round-trips bytes of any length", () => {
    for (const n of [0, 1, 2, 3, 40_000]) {
      const b = Uint8Array.from({ length: n }, (_, i) => (i * 7) & 255);
      expect(fromBase64(toBase64(b))).toEqual(b);
    }
  });
});

describe("versionOf", () => {
  it("ignores spacing and key order, notices content", async () => {
    expect(await versionOf('{"a":1,"b":[1,2]}')).toBe(await versionOf('{ "b": [1, 2], "a": 1 }'));
    expect(await versionOf('{"a":1}')).not.toBe(await versionOf('{"a":2}'));
  });
});

describe.skipIf(!built)("BrowserEngine with the real audio core", () => {
  it("keeps an imported song across a reopen and brings media back on undo", async () => {
    const a = setup();
    await a.engine.start();
    await a.engine.onAudioFiles([wavFile("riff.wav", 0.5), wavFile("bass.wav", 0.25)], null, 24_000);
    expect(a.project().tracks.map((t) => t.name)).toEqual(["riff", "bass"]);
    expect(a.project().tracks[1].clips[0].start).toBe(24_000);
    const clip = a.project().tracks[0].clips[0];
    await a.engine.request("clip.delete", { clip_id: clip.id });
    await a.engine.request("edit.undo");
    expect(a.last("status").can_redo).toBe(true);
    await a.engine.request("transport.locate", { frame: 24_000 });
    await a.engine.request("transport.play");
    expect(Math.abs(a.render(1024)[0][500])).toBeGreaterThan(0.1);
    await a.engine.request("transport.stop");
    await a.engine.flush();

    const b = setup({ store: a.store });
    await b.engine.start(a.engine.projectId!);
    expect(b.project()).toEqual(a.project());
    expect(b.events.filter((e) => e.event === "notice")).toEqual([]);
  });

  it("shows and stops at what is heard, not at what was rendered ahead", async () => {
    const t = setup();
    await t.engine.start();
    await t.engine.onAudioFiles([wavFile("a.wav", 0.5)], null, 0);
    await t.engine.request("transport.play");
    for (let i = 0; i < 10; i++) t.render(1000);
    t.latency.s = 2500 / 48_000;
    await t.engine.request("transport.stop");
    expect(t.last("status")).toMatchObject({ playing: false, position: 7500 });

    // inside a loop the heard position wraps back with it
    await t.engine.request("transport.loop", { start: 0, end: 8000 });
    await t.engine.request("transport.locate", { frame: 7000 });
    await t.engine.request("transport.play");
    for (let i = 0; i < 2; i++) t.render(1000);
    t.latency.s = 1500 / 48_000;
    await t.engine.request("transport.stop");
    expect((t.last("status") as Status).position).toBe(7500);
    expect(t.project()).toMatchObject({ loop_enabled: true, loop_range: { start: 0, end: 8000 } });
  });

  it("refuses a project that's open in another tab and carries on with the next", async () => {
    const held = new Set<string>();
    const lock = async (id: string) => (held.has(id) ? null : (held.add(id), () => void held.delete(id)));
    const a = setup({ lock });
    await a.engine.start();
    const b = setup({ store: a.store, lock });
    await expect(b.engine.start(a.engine.projectId!)).rejects.toThrow();
    await b.engine.start();
    expect(b.engine.projectId).not.toBe(a.engine.projectId);
  });

  it("deleting a project keeps media another one uses", async () => {
    const t = setup();
    await t.engine.start();
    await t.engine.onAudioFiles([wavFile("shared.wav", 0.5), wavFile("own.wav", 0.3)], null, 0);
    const [shared, own] = t.project().tracks.map((x) => x.clips[0].media);
    const first = t.engine.projectId!;
    await t.engine.request("project.new", { name: "Second" });
    await t.engine.onAudioFiles([wavFile("shared.wav", 0.5)], null, 0);
    await expect(t.engine.request("project.delete", { path: t.engine.projectId })).rejects.toThrow();
    await t.engine.request("project.open", { path: t.engine.projectId }); // clears the undo history
    await t.engine.request("project.delete", { path: first });
    expect([await t.store.hasMedia(shared), await t.store.hasMedia(own)]).toEqual([true, false]);
  });

  it("exports the song as a WAV download", async () => {
    let got: { bytes: Uint8Array; name: string } | null = null;
    const t = setup({ download: (bytes, name) => (got = { bytes, name }) });
    await t.engine.start();
    await t.engine.request("project.set", { name: "Demo" });
    await t.engine.onAudioFiles([wavFile("a.wav", 0.5)], null, 0);
    const r = await t.engine.request<{ frames: number }>("render.bounce", { format: "f32", tail_seconds: 1 });
    expect(r.frames).toBe(96_000);
    expect(got!.name).toBe("Demo.wav");
    expect(readFloatWav(got!.bytes).channels.map((c) => c.length)).toEqual([96_000, 96_000]);
    await expect(t.engine.request("transport.record")).rejects.toThrow(/engine/);
  });

  it("changes speed, saves tones and hears a string, all on the real core", async () => {
    let closed = 0;
    const mic = async () => ({
      sampleRate: 48_000,
      read: (out: Float32Array) => out.forEach((_, i) => (out[i] = 0.3 * Math.sin((2 * Math.PI * 82.41 * i) / 48_000))),
      close: () => void closed++,
    });
    const t = setup({ mic, settings: memStorage() });
    await t.engine.start();
    await t.engine.onAudioFiles([wavFile("riff.wav", 0.5)], null, 0);
    const track = t.project().tracks[0].id;
    const clip = () => t.project().tracks[0].clips[0];
    const original = clip();
    expect(original.name).toBe("riff");
    await t.engine.request("clip.stretch", { clip_id: original.id, speed: 0.5, semitones: 2 });
    expect(clip()).toMatchObject({ length: 96_000, stretch: { source: original.media, speed: 0.5, semitones: 2 } });
    expect(await t.store.hasMedia(clip().media)).toBe(true);
    await t.engine.request("track.automation", { track_id: track, volume: [{ at: 0, value: -96 }, { at: 1000, value: 0 }] });
    await t.engine.flush();
    // Everything it needs is stored: a fresh page plays it.
    const again = setup({ store: t.store });
    await again.engine.start(t.engine.projectId!);
    expect(again.events.filter((e) => e.event === "notice")).toEqual([]);
    expect(again.project()).toEqual(t.project());

    await expect(t.engine.request("preset.save", { track_id: track, name: "Empty" })).rejects.toThrow();
    const { media } = await t.engine.addMediaFile(wavFile("ir.wav", 0.1));
    await t.engine.request("fx.add", { track_id: track, effect: { type: "cab", media, mix: 1 } });
    const { id } = await t.engine.request<{ id: string }>("preset.save", { track_id: track, name: "AJFA" });
    const old = t.engine.projectId!;
    await t.engine.request("project.new", { name: "Other" });
    await t.engine.request("project.delete", { path: old });
    const other = await t.engine.request<{ track_id: number }>("track.add", { name: "Solo", input: null });
    await t.engine.request("preset.apply", { track_id: other.track_id, id });
    expect(t.project().tracks[0].fx).toMatchObject([{ type: "cab", media }]);
    await t.engine.request("preset.delete", { id });
    expect(await t.engine.request("preset.list")).toEqual([]);

    await t.engine.request("tuner.set", { input: 0 });
    await vi.waitFor(() => expect(t.last("tuner")?.hz).toBeCloseTo(82.41, 1));
    await t.engine.request("tuner.set", { input: null });
    expect(closed).toBe(1);
  });

  it("goes to the engine in pieces and comes back; both kept when both changed", async () => {
    const t = setup();
    await t.engine.start();
    await t.engine.onAudioFiles([wavFile("a.wav", 0.5)], null, 0);
    await t.engine.flush();
    const id = t.engine.projectId!;
    // A stand-in for the engine's side of transfer.*
    const disk = { media: new Map<string, Uint8Array>(), project: null as Project | null, begins: [] as unknown[] };
    const conn = {
      async request<T>(cmd: string, a: Record<string, unknown> = {}): Promise<T> {
        const name = a.media as string;
        const r = () => {
          switch (cmd) {
            case "transfer.begin":
              disk.begins.push(a.path);
              disk.project = a.project as Project;
              return { path: "/p/Song", missing: disk.project.tracks.flatMap((x) => x.clips.map((c) => c.media)).filter((m) => !disk.media.has(m)), kept_both: false, chunk: 50_000 };
            case "transfer.media": {
              const have = a.offset === 0 ? new Uint8Array(0) : disk.media.get(name)!;
              expect(have.length).toBe(a.offset);
              disk.media.set(name, Uint8Array.from([...have, ...fromBase64(a.data as string)]));
              return null;
            }
            case "transfer.out":
              return { path: "/p/Song", project: disk.project, media: [...disk.media.keys()] };
            case "transfer.read":
              return { data: toBase64(disk.media.get(name)!.slice(a.offset as number, (a.offset as number) + 70_000)), size: disk.media.get(name)!.length };
            default:
              return null;
          }
        };
        return r() as T;
      },
    };
    await sendToEngine(conn, t.store, t.links, id);
    const media = t.project().tracks[0].clips[0].media;
    expect(disk.media.get(media)).toEqual(await t.store.readMedia(media));

    disk.project = { ...disk.project!, tempo_bpm: 99 };
    expect(await takeFromEngine(conn, t.store, t.links)).toEqual({ id, keptBoth: false });
    expect(JSON.parse(await t.store.readProject(id)).tempo_bpm).toBe(99);
    await sendToEngine(conn, t.store, t.links, id);
    expect(disk.begins).toEqual([undefined, "/p/Song"]);

    // a browser without the media, and changes on both sides
    const other = new OpfsStore(memDir());
    const fresh = await takeFromEngine(conn, other, new Links(memStorage()));
    expect(await other.readMedia(media)).toEqual(disk.media.get(media));
    expect(fresh.keptBoth).toBe(false);
    await t.store.writeProject(id, { ...disk.project!, tempo_bpm: 50 });
    disk.project = { ...disk.project!, tempo_bpm: 60 };
    const both = await takeFromEngine(conn, t.store, t.links);
    expect(both.keptBoth).toBe(true);
    expect(JSON.parse(await t.store.readProject(id)).tempo_bpm).toBe(50);
    expect(JSON.parse(await t.store.readProject(both.id)).tempo_bpm).toBe(60);
  });

  it("moves a song between two browsers through Drive and never saves over newer work", async () => {
    const drive = fakeDrive();
    const signIn = { signedIn: true, get: async () => "tok", signIn: async () => {}, signOut: () => {}, forget: () => {} };
    const deps = { clientId: "cid", makeSignIn: () => signIn, makeDrive: () => new GoogleDrive(signIn.get, drive.fetch), driveMs: 1e9 };
    const job = async (t: ReturnType<typeof setup>, cmd: string, args = {}) => {
      const n = t.events.filter((e) => e.event === "drive").length;
      await t.engine.request(cmd, args);
      await vi.waitFor(() => expect(t.events.filter((e) => e.event === "drive").length).toBe(n + 1));
      return t.last("drive");
    };
    const a = setup(deps);
    await a.engine.start();
    await a.engine.request("project.set", { name: "It's a song" });
    await a.engine.onAudioFiles([wavFile("a.wav", 0.5)], null, 0);
    expect(await job(a, "drive.push")).toMatchObject({ ok: true, result: { uploaded: 1, already_there: 0 } });
    await a.engine.request("project.set", { tempo_bpm: 100 });
    expect(await job(a, "drive.push")).toMatchObject({ ok: true, result: { uploaded: 0, already_there: 1 } });

    const b = setup(deps);
    await b.engine.start();
    const list = (await job(b, "drive.list")).result as { id: string; name: string }[];
    expect(list.map((x) => x.name)).toEqual(["It's a song"]);
    expect(await job(b, "drive.pull", { id: list[0].id })).toMatchObject({ ok: true, result: { downloaded: 1, opened: true } });
    expect(b.project()).toMatchObject({ name: "It's a song", tempo_bpm: 100 });
    await b.engine.request("project.set", { tempo_bpm: 140 });
    expect((await job(b, "drive.push")).ok).toBe(true);

    // a hasn't seen b's version
    await a.engine.request("project.set", { tempo_bpm: 80 });
    expect(await job(a, "drive.push")).toMatchObject({ ok: false, error: "changed on Drive" });
    const mine = a.engine.projectId!;
    expect((await job(a, "drive.pull")).ok).toBe(true);
    expect(a.project().tempo_bpm).toBe(140);
    expect(a.engine.projectId).not.toBe(mine);
    expect(JSON.parse(await a.store.readProject(mine)).tempo_bpm).toBe(80);
  });
});

/** Enough of Drive's REST API for GoogleDrive: folders, listing, resumable uploads, checksums. */
function fakeDrive() {
  interface F {
    id: string;
    name: string;
    parent: string;
    folder: boolean;
    data: Uint8Array;
  }
  const files: F[] = [];
  const sessions = new Map<string, { id?: string; name: string; parent: string }>();
  let n = 0;
  const json = (v: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { headers });
  const fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer tok");
    const u = new URL(url);
    const method = init.method ?? "GET";
    const id = u.pathname.match(/\/files\/(\w+)$/)?.[1];
    if (u.host === "session") {
      const s = sessions.get(u.pathname.slice(1))!;
      const data = new Uint8Array(await new Response(init.body).arrayBuffer());
      const old = files.find((f) => f.id === s.id);
      if (old) old.data = data;
      else files.push({ id: (s.id = `f${++n}`), name: s.name, parent: s.parent, folder: false, data });
      return json({ id: s.id });
    }
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as { name: string; parents: string[] }) : null;
    if (u.pathname.startsWith("/upload/")) {
      sessions.set(`s${++n}`, { id, name: body?.name ?? "", parent: body?.parents?.[0] ?? "" });
      return json({}, { location: `https://session/s${n}` });
    }
    if (method === "POST") {
      files.push({ id: `f${++n}`, name: body!.name, parent: body!.parents[0], folder: true, data: new Uint8Array(0) });
      return json({ id: `f${n}` });
    }
    if (id) {
      const f = files.find((x) => x.id === id);
      if (!f) return new Response("", { status: 404 });
      if (u.searchParams.get("alt") === "media") return new Response(f.data.slice().buffer as ArrayBuffer);
      return json({ md5Checksum: `${f.data.length}:${f.data.reduce((h, b) => (h * 31 + b) >>> 0, 7)}`, trashed: false });
    }
    const q = u.searchParams.get("q")!;
    const parent = q.match(/^'(\w+)' in parents/)![1];
    const name = q.match(/ and name = '(.*)'$/)?.[1].replace(/\\(.)/g, "$1");
    const folder = q.includes("mimeType = ");
    return json({ files: files.filter((f) => f.parent === parent && f.folder === folder && (name === undefined || f.name === name)).map((f) => ({ id: f.id, name: f.name })) });
  };
  return { files, fetch };
}
