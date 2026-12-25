// Pure timeline geometry: frames ↔ pixels, what's under the pointer, and drag maths.

import { type Clip, type DrumClip, type Project, drumLength } from "@/engine/protocol";
import { snapTo } from "@/lib/audio-math";

export const RULER = 26;
export const EDGE = 6;
export const FADE_HANDLE = 10;

export interface View {
  /** Timeline frame at x = 0. */
  start: number;
  /** Frames per pixel (zoom). */
  fpp: number;
  trackHeight: number;
}

export const frameToX = (f: number, v: View) => (f - v.start) / v.fpp;
export const xToFrame = (x: number, v: View) => Math.max(0, v.start + x * v.fpp);

/** Track index under y (canvas y, ruler included, after vertical scroll), or -1. */
export function trackAt(y: number, v: View, count: number): number {
  if (y < RULER) return -1;
  const i = Math.floor((y - RULER) / v.trackHeight);
  return i >= 0 && i < count ? i : -1;
}

export type Hit =
  | { kind: "ruler" }
  | { kind: "none" }
  | { kind: "lane"; track: number }
  | { kind: "clip" | "clip-start" | "clip-end" | "fade-in" | "fade-out"; track: number; clipId: number }
  | { kind: "drum" | "drum-end"; track: number; clipId: number };

export function hitTest(p: Project, v: View, x: number, y: number): Hit {
  if (y < RULER) return { kind: "ruler" };
  const ti = trackAt(y, v, p.tracks.length);
  if (ti < 0) return { kind: "none" };
  const t = p.tracks[ti];
  const top = RULER + ti * v.trackHeight;
  // Later clips draw on top, so test them first.
  for (let i = t.clips.length - 1; i >= 0; i--) {
    const c = t.clips[i];
    const x0 = frameToX(c.start, v);
    const x1 = frameToX(c.start + c.length, v);
    if (x < x0 || x > x1) continue;
    const nearTop = y - top < FADE_HANDLE;
    const xi = frameToX(c.start + c.fade_in, v);
    const xo = frameToX(c.start + c.length - c.fade_out, v);
    if (nearTop && Math.abs(x - xi) <= FADE_HANDLE / 2 + 1 && x - x0 > EDGE) return { kind: "fade-in", track: ti, clipId: c.id };
    if (nearTop && Math.abs(x - xo) <= FADE_HANDLE / 2 + 1 && x1 - x > EDGE) return { kind: "fade-out", track: ti, clipId: c.id };
    if (x - x0 <= EDGE && x1 - x0 > EDGE * 3) return { kind: "clip-start", track: ti, clipId: c.id };
    if (x1 - x <= EDGE && x1 - x0 > EDGE * 3) return { kind: "clip-end", track: ti, clipId: c.id };
    return { kind: "clip", track: ti, clipId: c.id };
  }
  for (let i = t.drums.length - 1; i >= 0; i--) {
    const d = t.drums[i];
    const x0 = frameToX(d.start, v);
    const x1 = frameToX(d.start + drumLength(p, d), v);
    if (x < x0 || x > x1) continue;
    if (x1 - x <= EDGE && x1 - x0 > EDGE * 3) return { kind: "drum-end", track: ti, clipId: d.id };
    return { kind: "drum", track: ti, clipId: d.id };
  }
  return { kind: "lane", track: ti };
}

export function dragMove(start: number, deltaFrames: number, step: number): number {
  return snapTo(start + deltaFrames, step);
}

/** How far a clip's edges may go before running out of recording. */
export function trimLimits(c: Clip, mediaLength: number): { minStart: number; maxEnd: number } {
  const end = c.start + c.length;
  if (c.reverse) {
    return { minStart: c.start - (mediaLength - c.offset - c.length), maxEnd: end + c.offset };
  }
  return { minStart: c.start - c.offset, maxEnd: c.start + (mediaLength - c.offset) };
}

/** New [start, end] when dragging one edge to `to` (snapped, kept inside the recording, ≥ 1 frame long). */
export function dragTrim(c: Clip, mediaLength: number, edge: "start" | "end", to: number, step: number): { start: number; end: number } {
  const { minStart, maxEnd } = trimLimits(c, mediaLength);
  const end = c.start + c.length;
  const f = snapTo(to, step);
  if (edge === "start") {
    return { start: Math.min(end - 1, Math.max(Math.max(0, minStart), f)), end };
  }
  return { start: c.start, end: Math.max(c.start + 1, Math.min(maxEnd, f)) };
}

/** Fade length when dragging a fade handle to timeline frame `to`. */
export function dragFade(c: Clip, which: "in" | "out", to: number): number {
  if (which === "in") return Math.round(Math.min(c.length - c.fade_out, Math.max(0, to - c.start)));
  return Math.round(Math.min(c.length - c.fade_in, Math.max(0, c.start + c.length - to)));
}

/** Bars a drum clip covers when its end is dragged to `to`. */
export function dragDrumBars(p: Project, d: DrumClip, to: number, framesPerBar: number): number {
  return Math.min(64, Math.max(1, Math.round((to - d.start) / framesPerBar)));
}

/** Zoom around pixel x by a factor, keeping the frame under x in place. */
export function zoomAt(v: View, x: number, factor: number, minFpp = 8, maxFpp = 20000): View {
  const fpp = Math.min(maxFpp, Math.max(minFpp, v.fpp * factor));
  const f = v.start + x * v.fpp;
  return { ...v, fpp, start: Math.max(0, f - x * fpp) };
}

export interface DropTarget {
  /** Project track index, or null when dropping on the ruler / empty space (creates a new track). */
  trackIndex: number | null;
  /** Target track ID, or null when a new track should be created. */
  trackId: number | null;
  /** Snapped timeline start frame (>= 0). */
  startFrame: number;
}

/**
 * Maps a canvas-relative drop coordinate `(x, y)` (with vertical scroll `scrollY`) to
 * the target track (or `null` for a new track) and snapped `startFrame`.
 */
export function dropTarget(p: Project, v: View, x: number, y: number, scrollY: number, step: number): DropTarget {
  const startFrame = snapTo(xToFrame(Math.max(0, x), v), step);
  if (y < RULER) return { trackIndex: null, trackId: null, startFrame };
  const ti = trackAt(y + scrollY, v, p.tracks.length);
  if (ti < 0) return { trackIndex: null, trackId: null, startFrame };
  return { trackIndex: ti, trackId: p.tracks[ti].id, startFrame };
}
