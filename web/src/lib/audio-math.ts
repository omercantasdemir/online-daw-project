// Display maths: faders, meters, time, grid.

export const MIN_DB = -96;
export const MAX_FADER_DB = 12;

/** Fader position 0…1 → dB. 0.75 = 0 dB, 1 = +12 dB, 0 = −∞ (−96). Fine control near 0 dB. */
export function faderToDb(pos: number): number {
  const p = Math.min(1, Math.max(0, pos));
  if (p <= 0) return MIN_DB;
  if (p >= 0.75) return ((p - 0.75) / 0.25) * MAX_FADER_DB;
  return Math.max(MIN_DB, 40 * Math.log10(p / 0.75));
}

export function dbToFader(db: number): number {
  if (db <= MIN_DB) return 0;
  if (db >= 0) return 0.75 + (Math.min(db, MAX_FADER_DB) / MAX_FADER_DB) * 0.25;
  return 0.75 * Math.pow(10, db / 40);
}

export function gainToDb(g: number): number {
  return g <= 0 ? MIN_DB : Math.max(MIN_DB, 20 * Math.log10(g));
}

export function formatDb(db: number): string {
  if (db <= MIN_DB) return "−∞";
  const s = db.toFixed(1);
  return db > 0 ? `+${s}` : s.replace("-", "−");
}

/** Peak meter: instant attack, ~20 dB/s fall, 1.5 s peak hold, clip light over 0 dBFS. */
export class MeterBallistics {
  level = MIN_DB;
  hold = MIN_DB;
  clipped = false;
  private holdLeft = 0;

  /** Feed the linear peak since the last update and the time that passed. */
  update(peak: number, dtSeconds: number): void {
    const db = gainToDb(peak);
    if (peak > 1) this.clipped = true;
    this.level = Math.max(db, this.level - 20 * dtSeconds);
    if (db >= this.hold) {
      this.hold = db;
      this.holdLeft = 1.5;
    } else {
      this.holdLeft -= dtSeconds;
      if (this.holdLeft <= 0) this.hold = Math.max(this.level, this.hold - 20 * dtSeconds);
    }
  }

  resetClip(): void {
    this.clipped = false;
  }
}

/** Meter height 0…1 for a dB value (−60 dB … +6 dB). */
export function meterFraction(db: number): number {
  return Math.min(1, Math.max(0, (db + 60) / 66));
}

export interface Tempo {
  sample_rate: number;
  tempo_bpm: number;
  time_signature: [number, number];
}

function beatFrames(t: Tempo) {
  return ((t.sample_rate * 60) / t.tempo_bpm) * (4 / t.time_signature[1]);
}

/** frames → "bar.beat.sixteenth" (1-based), e.g. 3.2.1 */
export function formatBars(frames: number, t: Tempo): string {
  const beat = beatFrames(t);
  const beats = Math.floor(frames / beat + 1e-9);
  const bar = Math.floor(beats / t.time_signature[0]) + 1;
  const b = (beats % t.time_signature[0]) + 1;
  const sixteenth = Math.floor(((frames - beats * beat) / beat) * 4 + 1e-9) + 1;
  return `${bar}.${b}.${sixteenth}`;
}

export function parseBars(text: string, t: Tempo): number | null {
  const m = /^\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?\s*$/.exec(text);
  if (!m) return null;
  const [bar, b, s] = [Number(m[1]), Number(m[2] ?? 1), Number(m[3] ?? 1)];
  if (bar < 1 || b < 1 || s < 1 || b > t.time_signature[0] || s > 4) return null;
  const beat = beatFrames(t);
  return Math.round(((bar - 1) * t.time_signature[0] + (b - 1)) * beat + ((s - 1) / 4) * beat);
}

/** frames → "m:ss.mmm" */
export function formatClock(frames: number, sampleRate: number): string {
  const total = Math.max(0, frames / sampleRate);
  const m = Math.floor(total / 60);
  const s = total - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, "0")}`;
}

export function parseClock(text: string, sampleRate: number): number | null {
  const m = /^\s*(?:(\d+):)?(\d+(?:\.\d+)?)\s*$/.exec(text);
  if (!m) return null;
  return Math.round((Number(m[1] ?? 0) * 60 + Number(m[2])) * sampleRate);
}

export type Snap = "bar" | "beat" | "1/8" | "1/16" | "off";
export const SNAPS: Snap[] = ["bar", "beat", "1/8", "1/16", "off"];

/** Grid step in frames (0 = no snapping). */
export function snapFrames(snap: Snap, t: Tempo): number {
  const beat = beatFrames(t);
  switch (snap) {
    case "bar":
      return beat * t.time_signature[0];
    case "beat":
      return beat;
    case "1/8":
      return beat / 2;
    case "1/16":
      return beat / 4;
    default:
      return 0;
  }
}

export function snapTo(frame: number, step: number): number {
  if (step <= 0) return Math.max(0, Math.round(frame));
  return Math.max(0, Math.round(Math.round(frame / step) * step));
}
