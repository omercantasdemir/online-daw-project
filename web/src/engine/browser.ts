// The DAW without an engine: the same commands and events as docs/protocol.md, answered in the
// page by the audio core (WebAssembly), with projects in the browser's own storage. Live input
// (recording, monitoring, ASIO) and MP3 stay with the installed engine.

import { type DecodedAudio, decodeAudio, toPlanar } from "@/browser/decode";
import { DriveError, GoogleDrive, GoogleSignIn, type TokenSource } from "@/browser/drive";
import { Links, mediaOf, versionOf } from "@/browser/links";
import { BrowserPlayer, type PlayerOptions } from "@/browser/player";
import { newProjectId, saveIncoming } from "@/browser/save-incoming";
import { MIC_SAMPLES, type Mic, openMic } from "@/browser/mic";
import { type StudioFactory, type StudioLike, loadStudio } from "@/browser/studio";
import { OpfsStore } from "@/browser/storage";
import { type WavFormat, downloadBlob, encodeWav } from "@/browser/wav";
import { type StorageLike, defaultStorage } from "@/lib/file-picker";
import { S } from "@/strings";
import { type Conn, EngineError } from "./conn";
import type { DriveEvent, DriveStatus, EngineEvent, Fx, Preset, Project, Status } from "./protocol";

type Args = Record<string, unknown>;
type PlayerLike = Pick<BrowserPlayer, "start" | "stop" | "seek" | "close" | "latencySeconds">;

/** Sign-in as the engine needs it (Google's popup, or a stand-in in tests). */
export interface SignIn {
  readonly signedIn: boolean;
  readonly get: TokenSource;
  signIn(): Promise<void>;
  signOut(): void;
  forget(): void;
}

export interface BrowserDeps {
  studio: StudioFactory;
  store: OpfsStore;
  links: Links;
  makePlayer?: (o: PlayerOptions) => PlayerLike;
  decode?: (f: Blob, rate: number) => Promise<DecodedAudio>;
  download?: (bytes: Uint8Array, name: string) => void;
  clientId?: string;
  makeSignIn?: (clientId: string) => SignIn;
  makeDrive?: (t: TokenSource) => GoogleDrive;
  mic?: () => Promise<Mic>;
  /** Where saved tones are listed (their files are in `store`). */
  settings?: StorageLike | null;
  /** Save this long after the last change. */
  saveMs?: number;
  /** Save to Drive this long after the last save (only for a project that's already there). */
  driveMs?: number;
  /** One tab per project (Web Locks); returns a release function, or null when it's taken. */
  lock?: (id: string) => Promise<(() => void) | null>;
}

const LAST_KEY = "daw.browser.last";
const CLIENT_KEY = "daw.drive.client";
const PRESETS_KEY = "daw.presets";
const TICK_MS = 50;
const TUNER_MS = 60;
const HISTORY_SECONDS = 2;
const UNDERRUNS_BEFORE_HINT = 6;

const fail = (m: string): never => {
  throw new EngineError(m);
};
const str = (a: Args, k: string): string => (typeof a[k] === "string" && a[k] ? (a[k] as string) : fail(`missing \`${k}\``));
const stem = (n: string) => n.replace(/\.[^.]+$/, "");

/** The amp models and IRs saved tones need. */
const presetMedia = (all: Preset[]): string[] => all.flatMap((p) => p.fx.flatMap((f: Fx) => ("media" in f ? [f.media] : [])));

async function webLock(id: string): Promise<(() => void) | null> {
  if (typeof navigator === "undefined" || !navigator.locks) return () => {};
  return new Promise((resolve) => {
    void navigator.locks.request(`daw.project.${id}`, { ifAvailable: true }, (l) => {
      if (!l) {
        resolve(null);
        return;
      }
      return new Promise<void>((release) => resolve(release));
    });
  });
}

/** The float samples of a WAV written by the core, by channel. */
export function readFloatWav(bytes: Uint8Array): { sampleRate: number; channels: Float32Array[] } {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  let ch = 0;
  let sampleRate = 0;
  for (let o = 12; o + 8 <= bytes.length; ) {
    const size = v.getUint32(o + 4, true);
    if (tag(o) === "fmt ") {
      ch = v.getUint16(o + 10, true);
      sampleRate = v.getUint32(o + 12, true);
      if (v.getUint16(o + 22, true) !== 32) throw new Error("expected 32-bit samples");
    } else if (tag(o) === "data" && ch > 0) {
      const n = Math.floor(Math.min(size, bytes.length - o - 8) / 4 / ch);
      const channels = Array.from({ length: ch }, () => new Float32Array(n));
      for (let i = 0, p = o + 8; i < n; i++) for (let c = 0; c < ch; c++, p += 4) channels[c][i] = v.getFloat32(p, true);
      return { sampleRate, channels };
    }
    o += 8 + size + (size & 1);
  }
  throw new Error("not a WAV file");
}

export class BrowserEngine implements Conn {
  readonly kind = "browser" as const;
  private listeners = new Set<(e: EngineEvent) => void>();
  private closers = new Set<() => void>();
  private studio: StudioLike | null = null;
  private player: PlayerLike | null = null;
  private id: string | null = null;
  /** The project as last sent to the UI. */
  private current: Project | null = null;
  private release: (() => void) | null = null;
  private rate = 48000;
  private rev = 0n;
  private evRev = 0;
  private savedRev = 0n;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private driveTimer: ReturnType<typeof setTimeout> | null = null;
  private clock: ReturnType<typeof setInterval> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private history: { pos: number; frames: number }[] = [];
  private scratch = new Float32Array(0);
  private underruns = 0;
  private hinted = false;
  private closed = false;
  private tuner: { mic: Mic; timer: ReturnType<typeof setInterval> } | null = null;
  private tunerTurn = 0;
  private signIn: SignIn | null = null;
  private driveBusy: DriveStatus["busy"] = null;
  private driveProgress: string | null = null;
  private static closing: Promise<unknown> = Promise.resolve();
  private readonly onHide = () => {
    if (document.visibilityState === "hidden") void this.flush();
  };

  constructor(private readonly d: BrowserDeps) {
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onHide);
  }

  static async open(): Promise<BrowserEngine> {
    await BrowserEngine.closing;
    const [studio, store] = await Promise.all([loadStudio(), OpfsStore.open()]);
    void store.persist();
    return new BrowserEngine({
      studio,
      store,
      links: new Links(defaultStorage()),
      clientId: defaultStorage()?.getItem(CLIENT_KEY) || process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID || "",
    });
  }

  /** Opens `id`, else the project used last, else the newest, else a new one. `fresh`: a new one with that name. */
  async start(id?: string, fresh?: string): Promise<void> {
    if (fresh) {
      await this.request("project.new", { name: fresh });
      return;
    }
    const list = await this.d.store.listProjects();
    const last = defaultStorage()?.getItem(LAST_KEY);
    const order = [id, last, ...list.map((p) => p.id)].filter((x): x is string => !!x && list.some((p) => p.id === x));
    for (const pick of new Set(order)) {
      try {
        await this.run(() => this.openProject(pick));
        return;
      } catch (e) {
        if (pick === id) throw e;
        this.emit({ event: "notice", level: "warn", text: e instanceof Error ? e.message : String(e) });
      }
    }
    await this.request("project.new", { name: S.newSongName });
  }

  onEvent(fn: (e: EngineEvent) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  onClose(fn: () => void) {
    this.closers.add(fn);
    return () => this.closers.delete(fn);
  }

  /** The open project's id (its name in the browser's storage). */
  get projectId(): string | null {
    return this.id;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopTuner();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onHide);
    BrowserEngine.closing = this.run(() => this.closeProject()).catch(() => {});
    for (const c of this.closers) c();
  }

  private emit(e: EngineEvent) {
    for (const l of this.listeners) l(e);
  }

  /** One thing at a time, in order. */
  private run<T>(f: () => Promise<T> | T): Promise<T> {
    const p = this.chain.then(f, f);
    this.chain = p.catch(() => {});
    return p;
  }

  async request<T = unknown>(cmd: string, a: Args = {}): Promise<T> {
    if (this.closed) throw new EngineError("disconnected");
    try {
      // Drive jobs run beside everything else and answer with an event, like the engine's.
      if (cmd.startsWith("drive.")) return (await this.drive(cmd, a)) as T;
      // So does the tuner: the browser may take its time asking for the microphone.
      if (cmd === "tuner.set") return (await this.setTuner(a.input != null)) as T;
      return (await this.run(() => this.handle(cmd, a))) as T;
    } catch (e) {
      throw e instanceof EngineError ? e : new EngineError(e instanceof Error ? e.message : String(e));
    }
  }

  private open(): StudioLike {
    return this.studio ?? fail("open a project first");
  }

  private async handle(cmd: string, a: Args): Promise<unknown> {
    switch (cmd) {
      case "hello":
        return { token: "browser", engine_version: "browser", protocol: 1 };
      case "devices.list":
        return [];
      case "project.recent":
        return (await this.d.store.listProjects()).map((p) => ({ path: p.id, name: p.name, opened_at: Math.round(p.updatedAt / 1000) }));
      case "project.new": {
        const s = this.d.studio.create(str(a, "name"), typeof a.sample_rate === "number" ? a.sample_rate : 48000);
        const json = s.project_json();
        s.free();
        const id = newProjectId();
        await this.d.store.writeProject(id, json);
        await this.openProject(id);
        return { path: id };
      }
      case "project.open":
        await this.openProject(str(a, "path"));
        return null;
      case "project.delete":
        await this.deleteProject(str(a, "path"));
        return null;
      case "transport.play": {
        const s = this.open();
        s.command(cmd, "{}");
        this.history = [];
        this.underruns = 0;
        this.emitStatus();
        await this.player!.start();
        this.clock ??= setInterval(() => this.tick(), TICK_MS);
        return null;
      }
      case "transport.stop": {
        const s = this.open();
        const heard = this.heard();
        const was = this.status().playing;
        s.command(cmd, "{}");
        if (was) s.command("transport.locate", JSON.stringify({ frame: heard }));
        this.stopClock();
        this.emitStatus();
        return null;
      }
      case "transport.locate":
        this.open().command(cmd, JSON.stringify(a));
        this.history = [];
        this.player!.seek();
        this.emitStatus();
        return null;
      case "media.peaks": {
        const s = this.open();
        const media = str(a, "media");
        const info = JSON.parse(s.command("media.info", JSON.stringify({ media }))) as { frames: number; channels: number };
        const fpp = (a.frames_per_peak as number) ?? 1024;
        const from = (a.from as number) ?? 0;
        return { media, frames_per_peak: fpp, from, channels: info.channels, peaks: s.peaks(media, fpp, from, (a.to as number) ?? info.frames) };
      }
      case "render.bounce":
        return this.bounce(a);
      case "clip.stretch":
      case "clip.take": {
        const s = this.open();
        await new Promise((r) => setTimeout(r, 30)); // let the page show it's busy
        const r = JSON.parse(s.command(cmd, JSON.stringify(a))) as unknown;
        // The clip may play a file made just now.
        for (const c of this.project().tracks.flatMap((t) => t.clips)) {
          if (c.id === a.clip_id && c.stretch && !(await this.d.store.hasMedia(c.media))) await this.d.store.writeMedia(c.media, s.media_wav(c.media));
        }
        await this.afterChange();
        return r;
      }
      case "preset.list":
        return this.presets().sort((x, y) => x.name.localeCompare(y.name));
      case "preset.save": {
        const name = str(a, "name").trim();
        const fx = this.project().tracks.find((t) => t.id === a.track_id)?.fx ?? [];
        if (!name || fx.length === 0) fail(S.presetEmpty);
        const all = this.presets();
        const old = all.find((p) => p.name === name);
        const id = old?.id ?? newProjectId();
        this.writePresets([...all.filter((p) => p !== old), { id, name, fx }]);
        return { id };
      }
      case "preset.apply": {
        const p = this.presets().find((p) => p.id === a.id) ?? fail("no such preset");
        for (const m of presetMedia([p])) if (!(await this.d.store.hasMedia(m))) fail(S.presetLost);
        return this.handle("fx.replace", { track_id: a.track_id, effects: p.fx });
      }
      case "preset.delete":
        this.writePresets(this.presets().filter((p) => p.id !== a.id));
        return null;
      default: {
        const s = this.open();
        const r = JSON.parse(s.command(cmd, JSON.stringify(a))) as unknown;
        await this.afterChange();
        return r;
      }
    }
  }

  // ------------------------------------------------------------------ tones, tuner

  private get settings(): StorageLike | null {
    return this.d.settings === undefined ? defaultStorage() : this.d.settings;
  }

  private presets(): Preset[] {
    try {
      const v: unknown = JSON.parse(this.settings?.getItem(PRESETS_KEY) ?? "[]");
      return Array.isArray(v) ? (v as Preset[]) : [];
    } catch {
      return [];
    }
  }

  private writePresets(all: Preset[]) {
    this.settings?.setItem(PRESETS_KEY, JSON.stringify(all));
  }

  /** The tuner listens to the microphone (or an interface the browser sees as one). */
  private async setTuner(on: boolean) {
    this.stopTuner();
    if (!on) return null;
    const turn = this.tunerTurn;
    let mic: Mic;
    try {
      mic = await (this.d.mic ?? openMic)();
    } catch {
      return fail(S.noMic);
    }
    if (turn !== this.tunerTurn || this.closed) {
      mic.close(); // switched off while the browser was asking
      return null;
    }
    const buf = new Float32Array(MIC_SAMPLES);
    const timer = setInterval(() => {
      if (!this.studio) return;
      mic.read(buf);
      const p = JSON.parse(this.studio.pitch(buf, mic.sampleRate)) as { hz: number; clarity: number } | null;
      this.emit({ event: "tuner", hz: p?.hz ?? null, clarity: p?.clarity ?? 0, level: buf.reduce((m, v) => Math.max(m, Math.abs(v)), 0) });
    }, TUNER_MS);
    this.tuner = { mic, timer };
    return null;
  }

  private stopTuner() {
    this.tunerTurn++;
    if (!this.tuner) return;
    clearInterval(this.tuner.timer);
    this.tuner.mic.close();
    this.tuner = null;
  }

  // ------------------------------------------------------------------ project

  private async openProject(id: string, keepEdits = true): Promise<void> {
    if (keepEdits) await this.save();
    const text = await this.d.store.readProject(id);
    let release = this.id === id ? this.release : null;
    if (!release) {
      release = await (this.d.lock ?? webLock)(id);
      if (!release) fail(S.openElsewhere);
    }
    let s: StudioLike;
    try {
      s = this.d.studio.open(text);
    } catch (e) {
      if (this.id !== id) release!();
      throw e;
    }
    if (this.id !== id) this.release?.();
    this.release = null;
    this.teardown();
    this.studio = s;
    this.id = id;
    this.release = release;
    this.rate = (JSON.parse(text) as Project).sample_rate;
    this.player = (this.d.makePlayer ?? ((o) => new BrowserPlayer(o)))({
      sampleRate: this.rate,
      render: (n) => this.render(n),
      onUnderrun: () => this.onUnderrun(),
      onError: (e) => this.emit({ event: "notice", level: "error", text: e instanceof Error ? e.message : String(e) }),
    });
    defaultStorage()?.setItem(LAST_KEY, id);
    const lost = await this.loadMissing();
    this.rev = s.rev();
    this.savedRev = this.rev;
    this.emitProject();
    this.emitStatus();
    if (lost.length > 0) this.emit({ event: "notice", level: "error", text: S.mediaLost(lost.length) });
  }

  /** Reads the media the core asks for from storage. Returns what isn't there. */
  private async loadMissing(): Promise<string[]> {
    const s = this.open();
    const lost: string[] = [];
    for (const name of JSON.parse(s.missing()) as string[]) {
      try {
        s.load_media(name, await this.d.store.readMedia(name));
      } catch {
        lost.push(name);
      }
    }
    return lost;
  }

  private teardown() {
    this.stopClock();
    void this.player?.close();
    this.player = null;
    this.studio?.free();
    this.studio = null;
    this.history = [];
    if (this.driveTimer) clearTimeout(this.driveTimer);
    this.driveTimer = null;
  }

  private async closeProject() {
    try {
      await this.save();
    } finally {
      this.teardown();
      this.release?.();
      this.release = null;
      this.id = null;
    }
  }

  private async deleteProject(id: string) {
    if (id === this.id) fail(S.cantDeleteOpen);
    await this.d.store.deleteProject(id);
    this.d.links.remove(id);
    // Media is shared by content, so only what no other project uses goes.
    const keep = new Set<string>(presetMedia(this.presets()));
    for (const p of await this.d.store.listProjects()) for (const m of mediaOf(JSON.parse(await this.d.store.readProject(p.id)) as Project)) keep.add(m);
    if (this.studio) for (const m of mediaOf(this.project())) keep.add(m);
    if (this.studio && this.status().can_undo) return; // an undo may still need a file
    await this.d.store.removeMediaExcept(keep);
  }

  private project(): Project {
    return JSON.parse(this.open().project_json()) as Project;
  }

  private async afterChange() {
    const s = this.open();
    if (s.rev() === this.rev) return;
    await this.loadMissing(); // an undo can bring back a clip whose media was let go
    this.rev = s.rev();
    this.emitProject();
    this.emitStatus();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.run(() => this.save()).catch((e) => this.emit({ event: "notice", level: "error", text: S.saveFailed(e instanceof Error ? e.message : String(e)) }));
    }, this.d.saveMs ?? 1000);
  }

  private async save() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const s = this.studio;
    if (!s || !this.id || s.rev() === this.savedRev) return;
    const rev = s.rev();
    await this.d.store.writeProject(this.id, s.project_json());
    this.savedRev = rev;
    this.scheduleBackup();
  }

  /** Writes unsaved changes now. */
  flush(): Promise<void> {
    return this.run(() => this.save());
  }

  // ------------------------------------------------------------------ playback

  private render(frames: number): [Float32Array, Float32Array] {
    const s = this.open();
    if (this.scratch.length !== frames * 2) this.scratch = new Float32Array(frames * 2);
    this.history.push({ pos: (JSON.parse(s.status()) as { position: number }).position, frames });
    let kept = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      kept += this.history[i].frames;
      if (kept > HISTORY_SECONDS * this.rate) {
        this.history.splice(0, i);
        break;
      }
    }
    s.render(this.scratch);
    const l = new Float32Array(frames);
    const r = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      l[i] = this.scratch[2 * i];
      r[i] = this.scratch[2 * i + 1];
    }
    return [l, r];
  }

  /** Where the sound you hear right now is on the timeline: behind what's rendered already. */
  private heard(): number {
    const st = JSON.parse(this.open().status()) as { position: number; playing: boolean };
    if (!st.playing || !this.player || this.history.length === 0) return st.position;
    let back = Math.round(this.player.latencySeconds * this.rate);
    for (let i = this.history.length - 1; i >= 0; i--) {
      const h = this.history[i];
      if (back <= h.frames) {
        const at = h.pos + h.frames - back;
        const lr = this.current?.loop_enabled ? this.current.loop_range : null;
        return lr && h.pos < lr.end && at >= lr.end ? lr.start + (at - lr.end) : at;
      }
      back -= h.frames;
    }
    return this.history[0].pos;
  }

  private status(): Status {
    const st = this.studio ? (JSON.parse(this.studio.status()) as Pick<Status, "position" | "playing" | "can_undo" | "can_redo">) : { position: 0, playing: false, can_undo: false, can_redo: false };
    return {
      ...st,
      position: this.studio && st.playing ? this.heard() : st.position,
      recording: false,
      input_xruns: this.underruns,
      record_dropped: 0,
      audio: null,
      project_path: this.id,
    };
  }

  private tick() {
    if (!this.studio) return;
    this.emitStatus();
    this.emit({ event: "meters", inputs: [], ...(JSON.parse(this.studio.meters()) as { master: [number, number]; tracks: number[] }) });
  }

  private stopClock() {
    this.player?.stop();
    if (!this.clock) return;
    clearInterval(this.clock);
    this.clock = null;
    this.emit({ event: "meters", master: [0, 0], tracks: this.studio ? this.project().tracks.map(() => 0) : [], inputs: [] });
  }

  private onUnderrun() {
    this.underruns++;
    if (this.underruns < UNDERRUNS_BEFORE_HINT || this.hinted) return;
    this.hinted = true;
    this.emit({ event: "notice", level: "warn", text: S.browserStruggling });
  }

  private emitProject() {
    this.current = this.project();
    this.emit({ event: "project", rev: ++this.evRev, path: this.id, project: this.current });
  }
  private emitStatus() {
    this.emit({ event: "status", ...this.status() });
  }

  // ------------------------------------------------------------------ files

  private decoded(f: Blob): Promise<DecodedAudio> {
    return this.d.decode ? this.d.decode(f, this.rate) : decodeAudio(f, { sampleRate: this.rate });
  }

  /**
   * Audio files from the user's computer: the first goes on the track it was dropped on, the
   * others on tracks of their own, all from the same point (a folder of stems lines up).
   */
  async onAudioFiles(files: File[], trackId: number | null, startFrame: number): Promise<void> {
    let track = trackId;
    for (const f of files) {
      const audio = await this.decoded(f); // slow, so not in the queue: playing goes on meanwhile
      const to = track;
      await this.run(async () => {
        const s = this.open();
        const r = JSON.parse(s.import_audio(f.name, audio.sampleRate, audio.channels.length, toPlanar(audio.channels), BigInt(to ?? -1), BigInt(Math.max(0, Math.round(startFrame))))) as { media: string };
        await this.d.store.writeMedia(r.media, s.media_wav(r.media));
        await this.afterChange();
      });
      track = null;
    }
  }

  /** A cab IR (audio) or an amp model (.nam) for an effect → its media name. */
  async addMediaFile(file: File): Promise<{ media: string }> {
    if (/\.nam$/i.test(file.name)) {
      const text = await file.text();
      return this.run(async () => {
        const media = this.open().add_model(text);
        await this.d.store.writeMedia(media, new TextEncoder().encode(text));
        return { media };
      });
    }
    const audio = await this.decoded(file);
    return this.run(async () => {
      const s = this.open();
      const { media } = JSON.parse(s.add_ir(audio.sampleRate, audio.channels.length, toPlanar(audio.channels))) as { media: string };
      await this.d.store.writeMedia(media, s.media_wav(media));
      return { media };
    });
  }

  private async bounce(a: Args) {
    const s = this.open();
    const name = `${this.project().name || S.newSongName}.wav`;
    this.emit({ event: "notice", level: "info", text: S.bouncing });
    await new Promise((r) => setTimeout(r, 30)); // let the page show that before it's busy
    const { sampleRate, channels } = readFloatWav(s.bounce_wav((a.tail_seconds as number) ?? 1));
    const bytes = encodeWav(channels, sampleRate, (a.format as WavFormat) ?? "pcm24");
    (this.d.download ?? ((b, n) => downloadBlob(b, n)))(bytes, name);
    return { path: name, frames: channels[0]?.length ?? 0 };
  }

  // ------------------------------------------------------------------ Google Drive

  private account(): SignIn | null {
    const id = this.d.clientId;
    if (!id) return null;
    this.signIn ??= (this.d.makeSignIn ?? ((c) => new GoogleSignIn(c)))(id);
    return this.signIn;
  }

  private driveStatus(): DriveStatus {
    return {
      client: Boolean(this.d.clientId),
      signed_in: this.account()?.signedIn ?? false,
      busy: this.driveBusy,
      linked: this.id != null && this.d.links.get(this.id).driveFolder != null,
      config_dir: "",
      progress: this.driveProgress,
    };
  }

  private async drive(cmd: string, a: Args): Promise<unknown> {
    switch (cmd) {
      case "drive.status":
        return this.driveStatus();
      case "drive.client": {
        this.d.clientId = str(a, "client_id").trim();
        defaultStorage()?.setItem(CLIENT_KEY, this.d.clientId);
        this.signIn = null;
        return this.driveStatus();
      }
      case "drive.logout":
        this.account()?.signOut();
        return this.driveStatus();
      case "drive.login":
        return this.job("login", async () => {
          await (this.account() ?? fail(S.driveNoClientId)).signIn();
          return null;
        });
      case "drive.list":
        return this.job("list", () => this.gdrive().list());
      case "drive.push":
        return this.job("push", () => this.push(a.replace === true));
      case "drive.pull":
        return this.job("pull", async () => this.pull(typeof a.id === "string" ? a.id : await this.driveFolder()));
      default:
        return fail(`unknown command \`${cmd}\``);
    }
  }

  private gdrive(): GoogleDrive {
    const acc = this.account() ?? fail(S.driveNoClientId);
    return (this.d.makeDrive ?? ((t) => new GoogleDrive(t)))(acc.get);
  }

  private job(op: "login" | "push" | "list" | "pull", f: () => Promise<unknown>) {
    if (this.driveBusy) fail(`Drive is busy (${this.driveBusy})`);
    this.driveBusy = op;
    const done = (e: { ok: boolean; result?: unknown; error?: string }) => {
      this.driveBusy = null;
      this.driveProgress = null;
      this.emit({ event: "drive", op, ...e, status: this.driveStatus() } as DriveEvent);
    };
    void f().then(
      (result) => done({ ok: true, result }),
      (e: unknown) => {
        const changed = e instanceof DriveError && e.code === "changed";
        if (e instanceof DriveError && e.code === "signed_out") this.account()?.forget();
        const error = changed ? "changed on Drive" : e instanceof Error ? e.message : String(e);
        done({ ok: false, error });
        if (!changed) this.emit({ event: "notice", level: "error", text: `Google Drive: ${error}` });
      },
    );
    return { started: op };
  }

  private readonly progress = (done: number, total: number) => {
    this.driveProgress = total > 0 ? `${done}/${total}` : null;
    this.emit({ event: "drive_status", status: this.driveStatus() });
  };

  private async push(replace: boolean) {
    await this.flush();
    const id = this.id ?? fail("open a project first");
    const json = await this.d.store.readProject(id);
    const l = this.d.links.get(id);
    const link = l.driveFolder && l.driveFile ? { folder: l.driveFolder, file: l.driveFile, sum: l.driveSum ?? null } : null;
    const r = await this.gdrive().push(json, link, (n) => this.d.store.readMedia(n), { replace, progress: this.progress });
    this.d.links.set(id, { driveFolder: r.link.folder, driveFile: r.link.file, driveSum: r.link.sum, driveVersion: await versionOf(json) });
    return { uploaded: r.uploaded, already_there: r.already };
  }

  /** The open project's folder on Drive: the one it's linked to, else the one with its name. */
  private async driveFolder(): Promise<string> {
    const linked = this.id ? this.d.links.get(this.id).driveFolder : undefined;
    if (linked) return linked;
    const name = this.project().name;
    return ((await this.gdrive().list()).find((f) => f.name === name) ?? fail("not on Drive")).id;
  }

  private async pull(folder: string) {
    const r = await this.gdrive().pull(folder, (n) => this.d.store.hasMedia(n), (n, b) => this.d.store.writeMedia(n, b), this.progress);
    return this.run(async () => {
      await this.save();
      const known = this.d.links.find((l) => l.driveFolder === folder);
      const saved = await saveIncoming(this.d.store, this.d.links, r.json, known, (l) => l.driveVersion);
      if (saved.keptBoth && known) this.d.links.set(known, { driveFolder: undefined, driveFile: undefined, driveSum: undefined, driveVersion: undefined });
      this.d.links.set(saved.id, { driveFolder: r.link.folder, driveFile: r.link.file, driveSum: r.link.sum, driveVersion: await versionOf(r.json) });
      if (saved.keptBoth) this.emit({ event: "notice", level: "warn", text: S.keptBoth });
      await this.openProject(saved.id, false);
      return { path: saved.id, downloaded: r.downloaded, opened: true };
    });
  }

  /** A project that's on Drive already is saved there again a while after the last change. */
  private scheduleBackup() {
    if (this.driveTimer) clearTimeout(this.driveTimer);
    this.driveTimer = null;
    if (this.closed || !this.driveStatus().linked || !this.driveStatus().signed_in) return;
    this.driveTimer = setTimeout(() => {
      this.driveTimer = null;
      if (this.closed || !this.driveStatus().signed_in) return;
      if (this.driveBusy) this.scheduleBackup();
      else this.job("push", async () => ({ ...(await this.push(false)), quiet: true }));
    }, this.d.driveMs ?? 20_000);
  }
}
