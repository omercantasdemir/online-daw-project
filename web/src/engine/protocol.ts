// Shapes from docs/protocol.md. Times and lengths are frames at the project's sample rate.

export type Effect =
  | { type: "gain"; db: number }
  | { type: "eq"; low_db: number; mid_db: number; mid_hz: number; high_db: number }
  | { type: "gate"; threshold_db: number; release_ms: number }
  | { type: "delay"; ms: number; feedback: number; mix: number }
  | { type: "reverb"; size: number; damping: number; mix: number }
  | { type: "cab"; media: string; mix: number }
  | { type: "nam"; media: string; input_db: number; output_db: number };

export type EffectType = Effect["type"];
export type Fx = Effect & { bypass: boolean };

export interface Clip {
  id: number;
  media: string;
  start: number;
  offset: number;
  length: number;
  gain_db: number;
  reverse: boolean;
  fade_in: number;
  fade_out: number;
  /** What people read on it (older projects have none). */
  name?: string;
  /** Every pass of a loop recording; number `take` plays. */
  takes?: { media: string; offset: number }[];
  take?: number;
  /** Set while it plays at another speed or pitch (`media` is then made from `source`). */
  stretch?: { source: string; speed: number; semitones: number };
}

/** An automation point: volume in dB on top of the fader, pan −1…1 on top of the knob. */
export interface Point {
  at: number;
  value: number;
}

export interface Automation {
  volume: Point[];
  pan: Point[];
}

export interface DrumLane {
  sound: string;
  gain_db: number;
  steps: number[];
}

export interface DrumClip {
  id: number;
  start: number;
  bars: number;
  steps_per_bar: number;
  gain_db: number;
  lanes: DrumLane[];
}

export interface Track {
  id: number;
  name: string;
  volume_db: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  armed: boolean;
  monitor: boolean;
  input: number | null;
  clips: Clip[];
  drums: DrumClip[];
  fx: Fx[];
  automation?: Automation;
}

/** A saved tone: an effect chain with a name. */
export interface Preset {
  id: string;
  name: string;
  fx: Fx[];
}

export interface Project {
  version: number;
  name: string;
  sample_rate: number;
  tempo_bpm: number;
  time_signature: [number, number];
  master: { volume_db: number };
  tracks: Track[];
  loop_range: { start: number; end: number } | null;
  loop_enabled: boolean;
  metronome: boolean;
  record_offset_frames: number;
  next_id: number;
}

export interface DeviceInfo {
  id: string;
  name: string;
  host: string;
  input_channels: number;
  output_channels: number;
  default_input: boolean;
  default_output: boolean;
}

export interface IoInfo {
  input: string | null;
  output: string;
  in_channels: number;
  out_channels: number;
  sample_rate: number;
  buffer_frames: number | null;
  input_format: string | null;
  output_format: string;
}

export interface Status {
  position: number;
  playing: boolean;
  recording: boolean;
  /** Beats of click left before recording starts. */
  count_in?: number;
  can_undo: boolean;
  can_redo: boolean;
  input_xruns: number;
  record_dropped: number;
  audio: IoInfo | null;
  project_path: string | null;
}

export interface Meters {
  master: [number, number];
  tracks: number[];
  inputs: number[];
}

export interface Peaks {
  media: string;
  frames_per_peak: number;
  from: number;
  channels: number;
  /** [min, max] per channel, interleaved, per block. */
  peaks: ArrayLike<number>;
}

export interface FsEntry {
  name: string;
  dir: boolean;
  size?: number;
  /** A folder with a project.json in it. */
  project?: boolean;
}

/** `fs.list`: one folder on the engine's computer. */
export interface Listing {
  path: string;
  parent: string | null;
  sep: "/" | "\\";
  entries: FsEntry[];
  truncated: boolean;
  home: string;
  roots: string[];
}

export interface DriveStatus {
  /** drive-client.json (the Google OAuth client) is in the engine's config folder. */
  client: boolean;
  signed_in: boolean;
  /** The job running now, if any. */
  busy: "login" | "push" | "list" | "pull" | null;
  /** The open project has been pushed or pulled before. */
  linked: boolean;
  config_dir: string;
  /** Media files done so far, e.g. "3/12" (browser mode). */
  progress?: string | null;
}

export interface DriveProject {
  id: string;
  name: string;
}

export type DriveEvent =
  | { event: "drive"; op: "login"; ok: boolean; error?: string; status: DriveStatus; result?: null }
  | { event: "drive"; op: "push"; ok: boolean; error?: string; status: DriveStatus; result?: { uploaded: number; already_there: number; quiet?: boolean } }
  | { event: "drive"; op: "list"; ok: boolean; error?: string; status: DriveStatus; result?: DriveProject[] }
  | { event: "drive"; op: "pull"; ok: boolean; error?: string; status: DriveStatus; result?: { path: string; downloaded: number; opened?: boolean } };

export type EngineEvent =
  | { event: "project"; rev: number; path: string | null; project: Project }
  | ({ event: "status" } & Status)
  | ({ event: "meters" } & Meters)
  | { event: "notice"; level: "info" | "warn" | "error"; text: string }
  | { event: "tuner"; hz: number | null; clarity: number; level: number }
  | { event: "drive_status"; status: DriveStatus }
  | DriveEvent;

export const DEFAULT_EFFECTS: Record<EffectType, Effect> = {
  gain: { type: "gain", db: 0 },
  eq: { type: "eq", low_db: 0, mid_db: 0, mid_hz: 800, high_db: 0 },
  gate: { type: "gate", threshold_db: -50, release_ms: 80 },
  delay: { type: "delay", ms: 350, feedback: 0.3, mix: 0.25 },
  reverb: { type: "reverb", size: 0.6, damping: 0.5, mix: 0.2 },
  cab: { type: "cab", media: "", mix: 1 },
  nam: { type: "nam", media: "", input_db: 0, output_db: 0 },
};

/** Ranges per setting, as the engine validates them. */
export const EFFECT_PARAMS: Record<EffectType, { key: string; min: number; max: number; step: number; unit: string }[]> = {
  gain: [{ key: "db", min: -24, max: 24, step: 0.1, unit: "dB" }],
  eq: [
    { key: "low_db", min: -24, max: 24, step: 0.1, unit: "dB" },
    { key: "mid_db", min: -24, max: 24, step: 0.1, unit: "dB" },
    { key: "mid_hz", min: 100, max: 8000, step: 10, unit: "Hz" },
    { key: "high_db", min: -24, max: 24, step: 0.1, unit: "dB" },
  ],
  gate: [
    { key: "threshold_db", min: -96, max: 0, step: 1, unit: "dB" },
    { key: "release_ms", min: 1, max: 2000, step: 1, unit: "ms" },
  ],
  delay: [
    { key: "ms", min: 1, max: 2000, step: 1, unit: "ms" },
    { key: "feedback", min: 0, max: 0.95, step: 0.01, unit: "" },
    { key: "mix", min: 0, max: 1, step: 0.01, unit: "" },
  ],
  reverb: [
    { key: "size", min: 0, max: 1, step: 0.01, unit: "" },
    { key: "damping", min: 0, max: 1, step: 0.01, unit: "" },
    { key: "mix", min: 0, max: 1, step: 0.01, unit: "" },
  ],
  cab: [{ key: "mix", min: 0, max: 1, step: 0.01, unit: "" }],
  nam: [
    { key: "input_db", min: -24, max: 24, step: 0.1, unit: "dB" },
    { key: "output_db", min: -24, max: 24, step: 0.1, unit: "dB" },
  ],
};

export function framesPerBar(p: Pick<Project, "sample_rate" | "tempo_bpm" | "time_signature">): number {
  const fpb = (p.sample_rate * 60) / p.tempo_bpm;
  return (fpb * p.time_signature[0] * 4) / p.time_signature[1];
}

export function framesPerBeat(p: Pick<Project, "sample_rate" | "tempo_bpm" | "time_signature">): number {
  return framesPerBar(p) / p.time_signature[0];
}

/** What to call a clip on screen. */
export function clipName(c: Clip, track?: Pick<Track, "name">): string {
  return c.name || track?.name || c.media.replace(/\.wav$/, "");
}

export function drumLength(p: Project, d: DrumClip): number {
  return Math.round(framesPerBar(p) * d.bars);
}

export function projectEnd(p: Project): number {
  let end = 0;
  for (const t of p.tracks) {
    for (const c of t.clips) end = Math.max(end, c.start + c.length);
    for (const d of t.drums) end = Math.max(end, d.start + drumLength(p, d));
  }
  return end;
}
