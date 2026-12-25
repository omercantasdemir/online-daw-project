// Where the playhead is between two status messages (they come 20 times a second), so the tape
// runs smoothly instead of in steps.

export interface LoopRange {
  start: number;
  end: number;
}

export class Playhead {
  private pos = 0;
  private time = 0;
  private known = { pos: 0, time: 0 };

  constructor(private readonly rate: number) {}

  /** A status message: the engine is at `pos` now (`ms`). */
  tell(pos: number, ms: number) {
    this.known = { pos, time: ms };
  }

  /** The position to draw at `ms`. Small differences are eased out, jumps are followed at once. */
  at(ms: number, loop: LoopRange | null): number {
    const dt = Math.min(0.25, Math.max(0, (ms - this.time) / 1000));
    this.time = ms;
    const wrap = (from: number, to: number) => (loop && from < loop.end && to >= loop.end ? loop.start + ((to - loop.end) % Math.max(1, loop.end - loop.start)) : to);
    const goal = wrap(this.known.pos, this.known.pos + (Math.min(300, ms - this.known.time) / 1000) * this.rate);
    const next = wrap(this.pos, this.pos + dt * this.rate);
    const off = goal - next;
    this.pos = Math.abs(off) > 0.15 * this.rate ? goal : next + off * 0.12;
    return this.pos;
  }
}

/**
 * The timeline frame at the left edge while the tape runs under a playhead that stays in the
 * middle. A loop that fits on screen stays put instead, or the tape would jump at every turn.
 */
export function tapeStart(pos: number, width: number, fpp: number, start: number, loop: LoopRange | null): number {
  if (loop && pos >= loop.start && pos < loop.end) {
    const size = (loop.end - loop.start) / fpp;
    if (size <= width * 0.92) {
      const seen = loop.start >= start && loop.end <= start + width * fpp;
      return seen ? start : Math.max(0, loop.start - ((width - size) / 2) * fpp);
    }
  }
  return Math.max(0, pos - (width / 2) * fpp);
}

/** VU needle: −1 (rest) … 1 (end of the scale, +6 dB) for a level in dB. */
export function needle(db: number): number {
  return Math.min(1, Math.max(0, 10 ** ((db - 6) / 40) - 0.05) / 0.95) * 2 - 1;
}

/** Tape on each reel (radius 0…1) after `done` (0…1) of the song. */
export function reels(done: number): { left: number; right: number } {
  const d = Math.min(1, Math.max(0, done));
  const r = (share: number) => Math.sqrt(0.36 + 0.64 * share);
  return { left: r(1 - d), right: r(d) };
}
