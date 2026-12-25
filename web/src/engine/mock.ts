// An in-page stand-in for the engine: same commands and events, no audio. Lets the UI run (and
// be tested) without the real engine.

import type { Conn } from "./conn";
import { EngineError } from "./conn";
import {
  type Clip,
  type DeviceInfo,
  type DriveEvent,
  type DriveStatus,
  type DrumClip,
  type DrumLane,
  type EngineEvent,
  type FsEntry,
  type Fx,
  type Meters,
  type Point,
  type Preset,
  type Project,
  type Status,
} from "./protocol";

type Args = Record<string, unknown>;

const KIT = ["kick", "snare", "hat", "open_hat", "clap", "tom_low", "tom_high", "ride"];

function num(a: Args, k: string): number {
  const v = a[k];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new EngineError(`missing \`${k}\``);
  return v;
}
function optNum(a: Args, k: string): number | undefined {
  return a[k] == null ? undefined : num(a, k);
}

function seededNoise(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s >>> 8) / (1 << 24) * 2 - 1;
  };
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function demoProject(): Project {
  const sr = 48000;
  const p: Project = {
    version: 1,
    name: "Demo",
    sample_rate: sr,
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
  const id = () => p.next_id++;
  const track = (name: string, input: number | null) => {
    const t = { id: id(), name, volume_db: 0, pan: 0, mute: false, solo: false, armed: false, monitor: false, input, clips: [] as Clip[], drums: [] as DrumClip[], fx: [] as Fx[] };
    p.tracks.push(t);
    return t;
  };
  const clip = (name: string, media: string, start: number, length: number): Clip => ({ id: id(), name, media, start, offset: 0, length, gain_db: 0, reverse: false, fade_in: 0, fade_out: 0 });
  const g = track("Guitar", 0);
  g.clips.push(clip("Riff", "demo-guitar.wav", sr * 2, sr * 8));
  g.fx.push({ type: "gate", threshold_db: -55, release_ms: 80, bypass: false }, { type: "eq", low_db: -2, mid_db: 2, mid_hz: 900, high_db: -1, bypass: false });
  const b = track("Bass", 1);
  b.clips.push(clip("Bass 1", "demo-bass.wav", sr * 2, sr * 8));
  const d = track("Drums", null);
  const steps = (on: number[]) => Array.from({ length: 32 }, (_, i) => (on.includes(i % 16) ? 110 : 0));
  d.drums.push({
    id: id(),
    start: sr * 2,
    bars: 2,
    steps_per_bar: 16,
    gain_db: 0,
    lanes: [
      { sound: "kick", gain_db: 0, steps: steps([0, 8, 10]) },
      { sound: "snare", gain_db: 0, steps: steps([4, 12]) },
      { sound: "hat", gain_db: -4, steps: steps([0, 2, 4, 6, 8, 10, 12, 14]) },
    ],
  });
  return p;
}

const MEDIA_LEN: Record<string, number> = { "demo-guitar.wav": 48000 * 8, "demo-bass.wav": 48000 * 8 };

export class MockEngine implements Conn {
  readonly kind = "mock" as const;
  project: Project = demoProject();
  private rev = 1;
  private status: Status = {
    position: 0,
    playing: false,
    recording: false,
    can_undo: false,
    can_redo: false,
    input_xruns: 0,
    record_dropped: 0,
    audio: null,
    project_path: "/demo/Demo",
  };
  private undo: Project[] = [];
  private redo: Project[] = [];
  private listeners = new Set<(e: EngineEvent) => void>();
  private closers = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private recordStart = 0;
  private takes = 0;
  private countIn = 0;
  private recordedFrames = 0;
  private recordLoop: Project["loop_range"] = null;
  private presets: Preset[] = [];
  private tuner: ReturnType<typeof setInterval> | null = null;
  private media: Record<string, number> = { ...MEDIA_LEN };
  private drive: DriveStatus = { client: true, signed_in: false, busy: null, linked: false, config_dir: "/demo/.config/daw-engine" };
  private driveFiles: { id: string; name: string }[] = [{ id: "d1", name: "Old song" }];
  /** Auto-advance the clock with a timer (off in tests, which call `tick`). */
  constructor(private autoTick = true) {}

  onEvent(fn: (e: EngineEvent) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  onClose(fn: () => void) {
    this.closers.add(fn);
    return () => this.closers.delete(fn);
  }
  close() {
    if (this.timer) clearInterval(this.timer);
    if (this.tuner) clearInterval(this.tuner);
    this.timer = null;
    for (const c of this.closers) c();
  }

  private emit(e: EngineEvent) {
    for (const l of this.listeners) l(e);
  }
  private emitProject() {
    this.rev++;
    this.status.can_undo = this.undo.length > 0;
    this.status.can_redo = this.redo.length > 0;
    this.emit({ event: "project", rev: this.rev, path: this.status.project_path, project: structuredClone(this.project) });
    this.emitStatus();
  }
  /** Pretend Drive job: answers as a `drive` event a moment later, like the engine. */
  private driveJob(op: DriveStatus["busy"] & string, run: () => unknown) {
    if (this.drive.busy) throw new EngineError(`Drive is busy (${this.drive.busy})`);
    this.drive.busy = op;
    setTimeout(() => {
      this.drive.busy = null;
      const result = run();
      this.emit({ event: "drive", op, ok: true, result, status: { ...this.drive } } as DriveEvent);
    }, this.autoTick ? 400 : 0);
    return { started: op };
  }
  private emitStatus() {
    this.emit({ event: "status", ...this.status });
  }

  /** Advances the clock by `seconds` (playhead, loop, meters). */
  tick(seconds: number) {
    const p = this.project;
    if (this.countIn > 0) {
      const beat = 60 / p.tempo_bpm;
      this.countIn = Math.max(0, this.countIn - seconds);
      this.status.count_in = Math.ceil(this.countIn / beat - 1e-6);
      if (this.countIn <= 1e-6) this.startRecording();
      this.emitStatus();
      return;
    }
    if (!this.status.playing) return;
    let pos = this.status.position + Math.round(p.sample_rate * seconds);
    if (this.status.recording) this.recordedFrames += Math.round(p.sample_rate * seconds);
    const lr = this.status.recording ? this.recordLoop : p.loop_enabled ? p.loop_range : null;
    if (lr && this.status.position < lr.end && pos >= lr.end) {
      pos = lr.start + ((pos - lr.end) % (lr.end - lr.start));
    }
    this.status.position = pos;
    this.emitStatus();
    const rnd = Math.random;
    const meters: Meters = {
      master: [0.3 + rnd() * 0.3, 0.3 + rnd() * 0.3],
      tracks: p.tracks.map((t) => (t.mute ? 0 : 0.2 + rnd() * 0.5)),
      inputs: [rnd() * 0.2, rnd() * 0.1],
    };
    this.emit({ event: "meters", ...meters });
  }

  private startClock() {
    if (this.autoTick && !this.timer) this.timer = setInterval(() => this.tick(0.05), 50);
  }

  private edit<T>(f: (p: Project) => T): T {
    const before = structuredClone(this.project);
    try {
      const r = f(this.project);
      this.undo.push(before);
      if (this.undo.length > 200) this.undo.shift();
      this.redo = [];
      this.emitProject();
      return r;
    } catch (e) {
      this.project = before;
      throw e;
    }
  }

  private track(id: number) {
    const t = this.project.tracks.find((t) => t.id === id);
    if (!t) throw new EngineError(`no track ${id}`);
    return t;
  }
  private findClip(id: number) {
    for (const t of this.project.tracks) {
      const i = t.clips.findIndex((c) => c.id === id);
      if (i >= 0) return { t, i, c: t.clips[i] };
    }
    throw new EngineError(`no clip ${id}`);
  }
  private findDrum(id: number) {
    for (const t of this.project.tracks) {
      const i = t.drums.findIndex((c) => c.id === id);
      if (i >= 0) return { t, i, d: t.drums[i] };
    }
    throw new EngineError(`no drum clip ${id}`);
  }

  async request<T = unknown>(cmd: string, args: Args = {}): Promise<T> {
    await Promise.resolve();
    return this.handle(cmd, args) as T;
  }

  private handle(cmd: string, a: Args): unknown {
    const p = this.project;
    switch (cmd) {
      case "hello":
        queueMicrotask(() => {
          this.emitProject();
        });
        return { token: "mock", engine_version: "mock", protocol: 1 };
      case "devices.list": {
        const d: DeviceInfo[] = [{ id: "mock:Demo Interface", name: "Demo Interface", host: "mock", input_channels: 2, output_channels: 2, default_input: true, default_output: true }];
        return d;
      }
      case "devices.open":
        this.status.audio = { input: "mock:Demo Interface", output: "mock:Demo Interface", in_channels: 2, out_channels: 2, sample_rate: p.sample_rate, buffer_frames: (a.buffer_frames as number) ?? 128, input_format: "f32", output_format: "f32" };
        this.emitStatus();
        return this.status.audio;
      case "devices.close":
        this.status.audio = null;
        this.emitStatus();
        return null;
      case "devices.calibrate":
        this.edit((p) => (p.record_offset_frames = -312));
        return { frames: 312, ms: 6.5, confidence: 0.97 };
      case "project.new":
      case "project.open":
        this.project = demoProject();
        if (cmd === "project.new") {
          this.project.tracks = [];
          this.project.name = String(a.path ?? "Untitled").split(/[\\/]/).pop() || "Untitled";
        }
        this.status.project_path = String(a.path ?? "");
        this.undo = [];
        this.redo = [];
        this.emitProject();
        return null;
      case "project.recent":
        return [{ path: "/demo/Demo", name: "Demo", opened_at: 0 }];
      case "project.set":
        this.edit((p) => {
          if (typeof a.name === "string") p.name = a.name;
          if (typeof a.tempo_bpm === "number") p.tempo_bpm = a.tempo_bpm;
          if (Array.isArray(a.time_signature)) p.time_signature = a.time_signature as [number, number];
          if (typeof a.record_offset_frames === "number") p.record_offset_frames = a.record_offset_frames;
        });
        return null;
      case "transport.play":
        this.status.playing = true;
        this.startClock();
        this.emitStatus();
        return null;
      case "transport.stop":
        this.countIn = 0;
        this.status.count_in = 0;
        if (this.status.recording) this.finishTake();
        this.status.playing = false;
        this.status.recording = false;
        this.emitStatus();
        this.emit({ event: "meters", master: [0, 0], tracks: p.tracks.map(() => 0), inputs: [0, 0] });
        return null;
      case "transport.locate":
        if (!this.status.recording) this.status.position = num(a, "frame");
        this.emitStatus();
        return null;
      case "transport.record": {
        if (!p.tracks.some((t) => t.armed && t.input != null)) throw new EngineError("arm a track with an input first");
        if (!this.status.audio) throw new EngineError("open an audio device with an input first");
        this.recordLoop = p.loop_enabled && p.loop_range && this.status.position >= p.loop_range.start && this.status.position < p.loop_range.end ? { ...p.loop_range } : null;
        if (this.recordLoop) this.status.position = this.recordLoop.start;
        this.countIn = this.status.playing ? 0 : (((optNum(a, "count_in") ?? 0) * p.time_signature[0] * 60) / p.tempo_bpm);
        if (this.countIn > 0) this.status.count_in = (optNum(a, "count_in") ?? 0) * p.time_signature[0];
        else this.startRecording();
        this.startClock();
        this.emitStatus();
        return null;
      }
      case "tuner.set":
        if (this.tuner) clearInterval(this.tuner);
        this.tuner = null;
        if (a.input != null && this.autoTick) {
          let n = 0;
          // A string being tuned up to A.
          this.tuner = setInterval(() => this.emit({ event: "tuner", hz: 110 * 2 ** ((-30 * Math.exp(-n++ / 25)) / 1200), clarity: 0.97, level: 0.2 }), 60);
        }
        return null;
      case "preset.list":
        return structuredClone(this.presets);
      case "preset.save": {
        const fx = this.track(num(a, "track_id")).fx;
        if (fx.length === 0) throw new EngineError("this track has no effects to save");
        const name = String(a.name);
        const old = this.presets.find((x) => x.name === name);
        const id = old?.id ?? `p${this.presets.length + 1}`;
        this.presets = [...this.presets.filter((x) => x !== old), { id, name, fx: structuredClone(fx) }];
        return { id };
      }
      case "preset.apply": {
        const pr = this.presets.find((x) => x.id === a.id);
        if (!pr) throw new EngineError("no such preset");
        return this.handle("fx.replace", { track_id: a.track_id, effects: pr.fx });
      }
      case "preset.delete":
        this.presets = this.presets.filter((x) => x.id !== a.id);
        return null;
      case "fx.replace":
        this.edit(() => (this.track(num(a, "track_id")).fx = structuredClone(a.effects as Fx[])));
        return null;
      case "track.move":
        this.edit((p) => {
          const i = p.tracks.findIndex((t) => t.id === num(a, "track_id"));
          if (i < 0) throw new EngineError("no such track");
          const [t] = p.tracks.splice(i, 1);
          p.tracks.splice(num(a, "index"), 0, t);
        });
        return null;
      case "track.automation":
        this.edit(() => {
          const t = this.track(num(a, "track_id"));
          const au = t.automation ?? { volume: [], pan: [] };
          t.automation = { volume: (a.volume as Point[]) ?? au.volume, pan: (a.pan as Point[]) ?? au.pan };
        });
        return null;
      case "clip.take":
        this.edit(() => {
          const { c } = this.findClip(num(a, "clip_id"));
          const to = c.takes?.[num(a, "take")];
          if (!c.takes || !to) throw new EngineError("no such take");
          c.offset += Math.round((to.offset - c.takes[c.take ?? 0].offset) / (c.stretch?.speed ?? 1));
          c.take = num(a, "take");
        });
        return null;
      case "clip.stretch":
        this.edit(() => {
          const { c } = this.findClip(num(a, "clip_id"));
          const was = c.stretch ?? { source: c.media, speed: 1, semitones: 0 };
          const speed = optNum(a, "speed") ?? was.speed;
          const semitones = optNum(a, "semitones") ?? was.semitones;
          const k = was.speed / speed;
          c.offset = Math.round(c.offset * k);
          c.length = Math.round(c.length * k);
          const plain = speed === 1 && semitones === 0;
          c.media = plain ? was.source : `${was.source.replace(/\.wav$/, "")}-x${speed}-${semitones}.wav`;
          this.media[c.media] ??= Math.round((this.media[was.source] ?? c.length) / speed);
          if (plain) delete c.stretch;
          else c.stretch = { source: was.source, speed, semitones };
        });
        return null;
      case "transport.loop": {
        const s = optNum(a, "start");
        const e = optNum(a, "end");
        if (s != null && e != null && e <= s) throw new EngineError("loop needs start < end");
        p.loop_range = s != null && e != null ? { start: s, end: e } : null;
        p.loop_enabled = typeof a.enabled === "boolean" ? a.enabled : p.loop_range != null;
        this.emitProject();
        return null;
      }
      case "transport.metronome":
        p.metronome = Boolean(a.on);
        this.emitProject();
        return null;
      case "track.add":
        return {
          track_id: this.edit((p) => {
            const id = p.next_id++;
            p.tracks.push({ id, name: String(a.name ?? "Track"), volume_db: 0, pan: 0, mute: false, solo: false, armed: false, monitor: false, input: (a.input as number) ?? null, clips: [], drums: [], fx: [] });
            return id;
          }),
        };
      case "track.delete":
        this.edit((p) => {
          const i = p.tracks.findIndex((t) => t.id === num(a, "track_id"));
          if (i < 0) throw new EngineError("no such track");
          p.tracks.splice(i, 1);
        });
        return null;
      case "track.set": {
        const t = this.track(num(a, "track_id"));
        const live = ["volume_db", "pan", "mute", "solo", "monitor", "armed"] as const;
        for (const k of live) if (a[k] != null) (t as unknown as Record<string, unknown>)[k] = a[k];
        if (a.name != null || "input" in a) {
          this.edit(() => {
            if (typeof a.name === "string") t.name = a.name;
            if ("input" in a) t.input = (a.input as number | null) ?? null;
          });
        } else this.emitProject();
        return null;
      }
      case "master.set":
        p.master.volume_db = num(a, "volume_db");
        this.emitProject();
        return null;
      case "clip.move":
        this.edit(() => {
          const { t, i, c } = this.findClip(num(a, "clip_id"));
          c.start = num(a, "start");
          if (a.track_id != null && a.track_id !== t.id) {
            t.clips.splice(i, 1);
            this.track(num(a, "track_id")).clips.push(c);
          }
        });
        return null;
      case "clip.split":
        return {
          clip_id: this.edit((p) => {
            const { t, i, c } = this.findClip(num(a, "clip_id"));
            const at = num(a, "at");
            if (at <= c.start || at >= c.start + c.length) throw new EngineError("split point is outside the clip");
            const cut = at - c.start;
            const right: Clip = { ...c, id: p.next_id++, start: at, length: c.length - cut, offset: c.reverse ? c.offset : c.offset + cut, fade_in: 0 };
            if (c.reverse) c.offset += right.length;
            c.length = cut;
            c.fade_out = 0;
            t.clips.splice(i + 1, 0, right);
            return right.id;
          }),
        };
      case "clip.trim":
        this.edit(() => {
          const { c } = this.findClip(num(a, "clip_id"));
          const [s, e] = [num(a, "start"), num(a, "end")];
          if (e <= s) throw new EngineError("trim would leave nothing");
          const [m0, m1] = [c.offset, c.offset + c.length];
          const ds = s - c.start;
          const de = e - (c.start + c.length);
          const [n0, n1] = c.reverse ? [m0 - de, m1 - ds] : [m0 + ds, m1 + de];
          if (n0 < 0 || n1 > (this.media[c.media] ?? Infinity)) throw new EngineError("trim goes past the recording");
          Object.assign(c, { start: s, offset: n0, length: n1 - n0 });
          c.fade_in = Math.min(c.fade_in, c.length);
          c.fade_out = Math.min(c.fade_out, c.length - c.fade_in);
        });
        return null;
      case "clip.duplicate":
        return {
          clip_id: this.edit((p) => {
            const { t, c } = this.findClip(num(a, "clip_id"));
            const id = p.next_id++;
            t.clips.push({ ...c, id, start: num(a, "start") });
            return id;
          }),
        };
      case "clip.delete":
        this.edit(() => {
          const { t, i } = this.findClip(num(a, "clip_id"));
          t.clips.splice(i, 1);
        });
        return null;
      case "clip.set":
        this.edit(() => {
          const { c } = this.findClip(num(a, "clip_id"));
          if (typeof a.name === "string") c.name = a.name.trim();
          if (typeof a.gain_db === "number") c.gain_db = a.gain_db;
          if (typeof a.reverse === "boolean") c.reverse = a.reverse;
          if (typeof a.fade_in === "number") c.fade_in = a.fade_in;
          if (typeof a.fade_out === "number") c.fade_out = a.fade_out;
          c.fade_in = Math.min(c.fade_in, c.length);
          c.fade_out = Math.min(c.fade_out, c.length - c.fade_in);
        });
        return null;
      case "drums.kit":
        return KIT;
      case "drums.add":
        return {
          clip_id: this.edit((p) => {
            const t = this.track(num(a, "track_id"));
            const bars = optNum(a, "bars") ?? 1;
            const spb = optNum(a, "steps_per_bar") ?? 16;
            const id = p.next_id++;
            const lanes: DrumLane[] = ["kick", "snare", "hat"].map((s) => ({ sound: s, gain_db: 0, steps: new Array(bars * spb).fill(0) }));
            t.drums.push({ id, start: optNum(a, "start") ?? 0, bars, steps_per_bar: spb, gain_db: 0, lanes });
            return id;
          }),
        };
      case "drums.set":
        this.edit(() => {
          const { d } = this.findDrum(num(a, "clip_id"));
          const nb = optNum(a, "bars") ?? d.bars;
          const ns = optNum(a, "steps_per_bar") ?? d.steps_per_bar;
          if (Array.isArray(a.lanes)) d.lanes = structuredClone(a.lanes as DrumLane[]);
          else if (nb !== d.bars || ns !== d.steps_per_bar) {
            for (const l of d.lanes) {
              const steps = new Array(nb * ns).fill(0);
              l.steps.forEach((v, i) => {
                const at = (i / d.steps_per_bar) * ns;
                const j = Math.round(at);
                if (v > 0 && Math.abs(at - j) < 1e-9 && j < steps.length) steps[j] = Math.max(steps[j], v);
              });
              l.steps = steps;
            }
          }
          d.bars = nb;
          d.steps_per_bar = ns;
          if (typeof a.gain_db === "number") d.gain_db = a.gain_db;
          for (const l of d.lanes) if (l.steps.length !== nb * ns) throw new EngineError(`lane ${l.sound} needs ${nb * ns} steps`);
        });
        return null;
      case "drums.move":
        this.edit(() => {
          const { t, i, d } = this.findDrum(num(a, "clip_id"));
          d.start = num(a, "start");
          if (a.track_id != null && a.track_id !== t.id) {
            t.drums.splice(i, 1);
            this.track(num(a, "track_id")).drums.push(d);
          }
        });
        return null;
      case "drums.delete":
        this.edit(() => {
          const { t, i } = this.findDrum(num(a, "clip_id"));
          t.drums.splice(i, 1);
        });
        return null;
      case "fx.add":
        return {
          index: this.edit(() => {
            const t = this.track(num(a, "track_id"));
            const fx = { bypass: false, ...(a.effect as object) } as Fx;
            const i = Math.min(optNum(a, "index") ?? t.fx.length, t.fx.length);
            t.fx.splice(i, 0, fx);
            return i;
          }),
        };
      case "fx.set": {
        const t = this.track(num(a, "track_id"));
        const i = num(a, "index");
        if (!t.fx[i]) throw new EngineError(`no effect ${i}`);
        const fx = { bypass: false, ...(a.effect as object) } as Fx;
        const same = t.fx[i].type === fx.type && (fx.type !== "cab" || (t.fx[i] as { media: string }).media === fx.media);
        if (same) {
          t.fx[i] = fx;
          this.emitProject();
        } else this.edit(() => (t.fx[i] = fx));
        return null;
      }
      case "fx.remove":
        this.edit(() => {
          const t = this.track(num(a, "track_id"));
          const i = num(a, "index");
          if (!t.fx[i]) throw new EngineError(`no effect ${i}`);
          t.fx.splice(i, 1);
        });
        return null;
      case "fx.move":
        this.edit(() => {
          const t = this.track(num(a, "track_id"));
          const [from, to] = [num(a, "from"), num(a, "to")];
          if (!t.fx[from] || !t.fx[to]) throw new EngineError("effect index out of range");
          const [f] = t.fx.splice(from, 1);
          t.fx.splice(to, 0, f);
        });
        return null;
      case "media.import": {
        const name = `import-${hash(String(a.path)).toString(16)}.wav`;
        this.media[name] = p.sample_rate * 6;
        return this.edit((p) => {
          let tid = a.track_id as number | undefined;
          if (tid == null) {
            tid = p.next_id++;
            p.tracks.push({ id: tid, name: String(a.path).split(/[\\/]/).pop()?.replace(/\.wav$/i, "") || "Audio", volume_db: 0, pan: 0, mute: false, solo: false, armed: false, monitor: false, input: null, clips: [], drums: [], fx: [] });
          }
          const id = p.next_id++;
          this.track(tid).clips.push({ id, name: String(a.path).split(/[\\/]/).pop()?.replace(/\.wav$/i, "") || "Audio", media: name, start: optNum(a, "start") ?? 0, offset: 0, length: this.media[name], gain_db: 0, reverse: false, fade_in: 0, fade_out: 0 });
          return { track_id: tid, clip_id: id };
        });
      }
      case "media.info": {
        const frames = this.media[String(a.media)];
        if (frames == null) throw new EngineError(`no media ${a.media} in this project`);
        return { media: a.media, frames, channels: 1, sample_rate: p.sample_rate };
      }
      case "media.add": {
        const isNam = /\.nam$/i.test(String(a.path));
        const name = `${isNam ? "amp" : "ir"}-${hash(String(a.path)).toString(16)}.${isNam ? "nam" : "wav"}`;
        this.media[name] = isNam ? 0 : Math.round(p.sample_rate * 0.1);
        return { media: name, frames: this.media[name] };
      }
      case "media.peaks":
        return this.peaks(String(a.media), optNum(a, "frames_per_peak") ?? 1024, optNum(a, "from") ?? 0, optNum(a, "to"));
      case "edit.undo": {
        const prev = this.undo.pop();
        if (prev) {
          this.redo.push(this.project);
          this.project = prev;
          this.emitProject();
        }
        return { done: Boolean(prev) };
      }
      case "edit.redo": {
        const next = this.redo.pop();
        if (next) {
          this.undo.push(this.project);
          this.project = next;
          this.emitProject();
        }
        return { done: Boolean(next) };
      }
      case "render.bounce":
        return { path: a.path, frames: p.sample_rate * 10 };
      case "fs.list":
        return this.fsList(a);
      case "drive.status":
        return { ...this.drive };
      case "drive.login":
        return this.driveJob("login", () => {
          this.drive.signed_in = true;
          return null;
        });
      case "drive.logout":
        this.drive.signed_in = false;
        return { ...this.drive };
      case "drive.push":
        if (!this.drive.signed_in) throw new EngineError("not signed in to Google Drive");
        return this.driveJob("push", () => {
          this.drive.linked = true;
          if (!this.driveFiles.some((f) => f.name === p.name)) this.driveFiles.push({ id: `d${this.driveFiles.length + 1}`, name: p.name });
          return { uploaded: Object.keys(this.media).length, already_there: 0 };
        });
      case "drive.list":
        if (!this.drive.signed_in) throw new EngineError("not signed in to Google Drive");
        return this.driveJob("list", () => this.driveFiles.map((f) => ({ ...f })));
      case "drive.pull": {
        if (!this.drive.signed_in) throw new EngineError("not signed in to Google Drive");
        const path = String(a.path ?? "");
        if (!path) throw new EngineError("missing `path`");
        return this.driveJob("pull", () => ({ path, downloaded: 0 }));
      }
      default:
        throw new EngineError(`unknown command \`${cmd}\``);
    }
  }

  private startRecording() {
    this.status.recording = true;
    this.status.playing = true;
    this.status.count_in = 0;
    this.recordStart = this.status.position;
    this.recordedFrames = 0;
  }

  private finishTake() {
    const len = this.recordedFrames;
    if (len <= 0) return;
    const lr = this.recordLoop;
    this.edit((p) => {
      for (const t of p.tracks.filter((t) => t.armed && t.input != null)) {
        const name = `take-${++this.takes}.wav`;
        if (lr && len > lr.end - lr.start) {
          const size = lr.end - lr.start;
          const takes = Array.from({ length: Math.ceil(len / size) }, (_, i) => ({ media: name, offset: i * size }));
          const take = Math.floor(len / size) - 1;
          this.media[name] = len;
          t.clips.push({ id: p.next_id++, name: `${t.name} ${this.takes}`, media: name, start: lr.start, offset: take * size, length: size, gain_db: 0, reverse: false, fade_in: 0, fade_out: 0, takes, take });
          continue;
        }
        this.media[name] = len;
        t.clips.push({ id: p.next_id++, name: `${t.name} ${this.takes}`, media: name, start: Math.max(0, this.recordStart + p.record_offset_frames), offset: 0, length: len, gain_db: 0, reverse: false, fade_in: 0, fade_out: 0 });
      }
    });
  }

  /** A made-up but stable waveform per media file. */
  peaks(media: string, fpp: number, from: number, to?: number) {
    const total = this.media[media] ?? 0;
    const end = Math.min(to ?? total, total);
    const out: number[] = [];
    const sr = this.project.sample_rate;
    const beat = (sr * 60) / this.project.tempo_bpm;
    const rnd = seededNoise(hash(media) ^ Math.floor(from / Math.max(1, fpp)));
    for (let s = from; s < end; s += fpp) {
      const phase = (s % beat) / beat;
      const env = Math.exp(-phase * 4) * 0.8 + 0.1;
      const a = Math.min(1, env * (0.7 + 0.3 * Math.abs(rnd())));
      out.push(-a, a);
    }
    return { media, frames_per_peak: fpp, from, channels: 1, peaks: out };
  }

  /** A small made-up disk for the file picker. */
  private fs: Record<string, FsEntry[]> = {
    "/": [{ name: "demo", dir: true }],
    "/demo": [
      { name: "Demo", dir: true, project: true },
      { name: "Old song", dir: true, project: true },
      { name: "Samples", dir: true },
      { name: "Tones", dir: true },
    ],
    "/demo/Demo": [{ name: "media", dir: true }, { name: "mix.wav", dir: false, size: 4_096_000 }],
    "/demo/Demo/media": [],
    "/demo/Old song": [{ name: "media", dir: true }],
    "/demo/Old song/media": [],
    "/demo/Samples": [
      { name: "backing.wav", dir: false, size: 9_830_400 },
      { name: "clap.wav", dir: false, size: 40_000 },
      { name: "kick.wav", dir: false, size: 52_000 },
    ],
    "/demo/Tones": [
      { name: "4x12 V30.wav", dir: false, size: 96_000 },
      { name: "Plexi crunch.nam", dir: false, size: 310_000 },
      { name: "readme.txt", dir: false, size: 900 },
    ],
  };

  private fsList(a: Args) {
    const exts = Array.isArray(a.exts) ? (a.exts as string[]).map((x) => x.replace(/^\./, "").toLowerCase()) : [];
    let path = typeof a.path === "string" && a.path.trim() ? a.path.trim().replace(/\/+$/, "") || "/" : "/demo";
    while (!(path in this.fs)) {
      const up = path.slice(0, path.lastIndexOf("/")) || "/";
      if (up === path) {
        path = "/demo";
        break;
      }
      path = up;
    }
    const entries = this.fs[path]
      .filter((e) => e.dir || exts.length === 0 || exts.includes(e.name.split(".").pop()!.toLowerCase()))
      .map((e) => ({ ...e }));
    const parent = path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/";
    return { path, parent, sep: "/", entries, truncated: false, home: "/demo", roots: ["/"] };
  }

  /** Total length of a mock media file (used by trim). */
  mediaLength(name: string) {
    return this.media[name];
  }

  onAudioFiles(files: File[], trackId: number | null, startFrame: number): void {
    console.info("[mock] onAudioFiles", {
      files: files.map((f) => f.name),
      trackId,
      startFrame,
    });
  }
}
