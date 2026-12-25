// Automation lines on the timeline: volume and pan points, their place on a track's lane, and
// what dragging does to them. Pure, no React.

import type { Automation, Point, Track } from "@/engine/protocol";
import { type View, frameToX } from "./geometry";

export type LineParam = "volume" | "pan";
/** Which line the timeline shows and edits (off = clips are edited, as usual). */
export type LineMode = "off" | LineParam;
export const LINE_MODES: LineMode[] = ["off", "volume", "pan"];

/** The lane shows this range; the very bottom is silence. */
export const TOP_DB = 6;
export const BOTTOM_DB = -42;
export const SILENT_DB = -96;
/** Space above the line's highest place (a clip's title) and below its lowest. */
const HEAD = 20;
const FOOT = 8;
const GRAB = 9;

export const linesOf = (t: Pick<Track, "automation">): Automation => ({ volume: t.automation?.volume ?? [], pan: t.automation?.pan ?? [] });

/** Height in the lane (from its top) of a value. Pan: left is up. */
export function valueToY(param: LineParam, value: number, laneHeight: number): number {
  const h = laneHeight - HEAD - FOOT;
  if (param === "pan") return HEAD + ((value + 1) / 2) * h;
  return HEAD + ((TOP_DB - Math.max(BOTTOM_DB, value)) / (TOP_DB - BOTTOM_DB)) * h;
}

export function yToValue(param: LineParam, y: number, laneHeight: number): number {
  const k = Math.min(1, Math.max(0, (y - HEAD) / (laneHeight - HEAD - FOOT)));
  if (param === "pan") {
    const v = Math.round((k * 2 - 1) * 100) / 100;
    return Math.abs(v) < 0.04 ? 0 : v;
  }
  if (k >= 1) return SILENT_DB;
  const db = Math.round((TOP_DB - k * (TOP_DB - BOTTOM_DB)) * 10) / 10;
  return Math.abs(db) < 0.8 ? 0 : db;
}

/** The point under (x, y in the lane), or −1. */
export function pointAt(points: Point[], param: LineParam, v: View, x: number, y: number): number {
  let best = -1;
  let near = GRAB;
  points.forEach((p, i) => {
    const d = Math.hypot(frameToX(p.at, v) - x, valueToY(param, p.value, v.trackHeight) - y);
    if (d <= near) {
      best = i;
      near = d;
    }
  });
  return best;
}

/** Adds a point (or moves the one already at that frame). Returns the new list and its index. */
export function addPoint(points: Point[], p: Point): { points: Point[]; index: number } {
  const i = points.findIndex((q) => q.at >= p.at);
  if (i < 0) return { points: [...points, p], index: points.length };
  return { points: [...points.slice(0, i), p, ...points.slice(points[i].at === p.at ? i + 1 : i)], index: i };
}

/** Moves a point, never past its neighbours. */
export function movePoint(points: Point[], i: number, at: number, value: number): Point[] {
  const lo = i > 0 ? points[i - 1].at + 1 : 0;
  const hi = i + 1 < points.length ? points[i + 1].at - 1 : Number.MAX_SAFE_INTEGER;
  return points.map((p, k) => (k === i ? { at: Math.min(hi, Math.max(lo, Math.round(at))), value } : p));
}

export function formatLineValue(param: LineParam, v: number): string {
  if (param === "pan") return v === 0 ? "C" : v < 0 ? `L${Math.round(-v * 100)}` : `R${Math.round(v * 100)}`;
  return v <= SILENT_DB ? "−∞ dB" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)} dB`;
}
