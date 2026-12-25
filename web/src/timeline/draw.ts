// Draws the timeline onto a canvas 2D context. No React, no state.

import { type Clip, type DrumClip, type Point, type Project, type Track, clipName, drumLength, framesPerBar, framesPerBeat } from "@/engine/protocol";
import type { PeaksCache } from "@/lib/peaks-cache";
import { S } from "@/strings";
import { type DropTarget, RULER, type View, frameToX } from "./geometry";
import { type LineMode, type LineParam, formatLineValue, linesOf, valueToY } from "./lines";

export const TRACK_COLORS = ["#1e90f0", "#f4761b", "#2fb35a", "#8b5cf0", "#e0a106", "#ee417c", "#12a9a0", "#7d8b99"];

/** A track keeps its colour when it's moved: it goes by age, not by place. */
export function trackColor(tracks: readonly Pick<Track, "id">[], id: number): string {
  return TRACK_COLORS[tracks.filter((t) => t.id < id).length % TRACK_COLORS.length];
}

/** A colour mixed with white (`k` > 0) or black (`k` < 0). */
export function shade(hex: string, k: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const to = k > 0 ? 255 : 0;
  const c = [n >> 16, (n >> 8) & 255, n & 255].map((v) => Math.round(v + (to - v) * Math.abs(k)));
  return `rgb(${c.join(",")})`;
}

const FONT = '"Instrument Sans Variable", system-ui, sans-serif';

export const THEME = {
  bg: "#14171b",
  lane: "#1f2329",
  laneAlt: "#1b1f24",
  laneOn: "#28323f",
  grid: "#292e36",
  gridBar: "#3a414b",
  ruler: "#e6e1d2",
  rulerText: "#3d3829",
  rulerLine: "#a79f86",
  playhead: "#ff3b24",
  loop: "rgba(224, 161, 6, 0.10)",
  loopEdge: "#e08600",
  splice: "#efeadb",
  selected: "#ffffff",
  text: "#e8ecf1",
  line: "#f2c94c",
};

/** Overrides drawn instead of the project while a drag is in progress. */
export interface Preview {
  clipId: number;
  start?: number;
  end?: number;
  track?: number;
  fadeIn?: number;
  fadeOut?: number;
  bars?: number;
}

export interface DrawInput {
  project: Project;
  view: View;
  width: number;
  height: number;
  scrollY: number;
  position: number;
  peaks: PeaksCache | null;
  selectedClip: number | null;
  selectedTrack?: number | null;
  preview: Preview | null;
  dropTarget?: DropTarget | null;
  lineMode?: LineMode;
  /** A line while one of its points is dragged. */
  linePreview?: LinePreview | null;
  /** Timeline frame where the running recording started. */
  recordFrom?: number | null;
}

/** A rounded box (older canvases have no roundRect). */
function box(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, Math.min(r, w / 2, h / 2));
  else ctx.rect(x, y, w, h);
}

/** A clip's body: glossy tape in the track's colour, with a darker band for its name. */
function drawBody(ctx: CanvasRenderingContext2D, x0: number, x1: number, top: number, h: number, color: string) {
  const g = ctx.createLinearGradient(0, top, 0, top + h);
  g.addColorStop(0, shade(color, 0.28));
  g.addColorStop(0.32, color);
  g.addColorStop(1, shade(color, -0.3));
  ctx.fillStyle = g;
  box(ctx, x0, top, x1 - x0, h, 8);
  ctx.fill();
  ctx.save();
  ctx.clip();
  ctx.fillStyle = "rgba(0, 0, 0, 0.3)";
  ctx.fillRect(x0, top, x1 - x0, TITLE);
  ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
  ctx.fillRect(x0, top, x1 - x0, 1);
  // Splicing tape where it was cut.
  if (x1 - x0 > 40) {
    ctx.fillStyle = THEME.splice;
    for (const [a, b] of [
      [x0 - 3, x0 + 4],
      [x1 - 4, x1 + 3],
    ]) {
      ctx.beginPath();
      ctx.moveTo(a + 3, top);
      ctx.lineTo(b + 3, top);
      ctx.lineTo(b - 3, top + h);
      ctx.lineTo(a - 3, top + h);
      ctx.fill();
    }
  }
  ctx.restore();
}

/** Height of the band with a clip's name. */
const TITLE = 16;

function drawTitle(ctx: CanvasRenderingContext2D, text: string, x0: number, x1: number, top: number) {
  // A clip that starts left of the screen still shows its name.
  const x = Math.max(x0, 0) + 10;
  if (x1 - x < 12) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, top, x1 - x - 8, TITLE);
  ctx.clip();
  ctx.fillStyle = "#ffffff";
  ctx.font = `600 11.5px ${FONT}`;
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, top + TITLE / 2 + 0.5);
  ctx.restore();
}

function drawSelected(ctx: CanvasRenderingContext2D, x0: number, x1: number, top: number, h: number) {
  ctx.strokeStyle = THEME.selected;
  ctx.lineWidth = 2;
  box(ctx, x0 + 1, top + 1, Math.max(2, x1 - x0 - 2), h - 2, 7);
  ctx.stroke();
}

export interface LinePreview {
  trackId: number;
  points: Point[];
  index: number;
}

function withPreview(c: Clip, pv: Preview | null): Clip {
  if (!pv || pv.clipId !== c.id) return c;
  let out: Clip = { ...c, fade_in: pv.fadeIn ?? c.fade_in, fade_out: pv.fadeOut ?? c.fade_out };
  if (pv.end !== undefined) {
    // A trim: the media window follows the edges like in the engine.
    const start = pv.start ?? c.start;
    const ds = start - c.start;
    const de = pv.end - (c.start + c.length);
    out = { ...out, start, length: pv.end - start, offset: c.reverse ? c.offset - de : c.offset + ds };
  } else if (pv.start !== undefined) {
    out.start = pv.start;
  }
  return out;
}

function drawRuler(ctx: CanvasRenderingContext2D, d: DrawInput) {
  const { project: p, view: v, width } = d;
  ctx.fillStyle = THEME.ruler;
  ctx.fillRect(0, 0, width, RULER);
  const bar = framesPerBar(p);
  const beat = framesPerBeat(p);
  const pxBar = bar / v.fpp;
  const every = pxBar < 30 ? Math.ceil(30 / pxBar) : 1;
  ctx.font = `600 12px ${FONT}`;
  ctx.textBaseline = "middle";
  const first = Math.floor(v.start / bar);
  for (let b = first; ; b++) {
    const x = frameToX(b * bar, v);
    if (x > width) break;
    if (b % every === 0) {
      ctx.fillStyle = THEME.rulerLine;
      ctx.fillRect(Math.round(x), RULER - 10, 1, 10);
      ctx.fillStyle = THEME.rulerText;
      ctx.fillText(String(b + 1), Math.round(x) + 4, RULER / 2 - 2);
    }
    if (pxBar > 60) {
      for (let k = 1; k < p.time_signature[0]; k++) {
        const bx = frameToX(b * bar + k * beat, v);
        ctx.fillStyle = THEME.rulerLine;
        ctx.fillRect(Math.round(bx), RULER - 5, 1, 5);
      }
    }
  }
  if (p.loop_range) {
    const x0 = frameToX(p.loop_range.start, v);
    const x1 = frameToX(p.loop_range.end, v);
    ctx.fillStyle = p.loop_enabled ? THEME.loopEdge : "rgba(61,56,41,0.25)";
    ctx.fillRect(x0, 0, x1 - x0, 4);
  }
}

function drawGrid(ctx: CanvasRenderingContext2D, d: DrawInput) {
  const { project: p, view: v, width, height } = d;
  const bar = framesPerBar(p);
  const beat = framesPerBeat(p);
  const showBeats = beat / v.fpp > 12;
  const step = showBeats ? beat : bar * Math.max(1, Math.ceil(12 / (bar / v.fpp)));
  for (let f = Math.floor(v.start / step) * step; ; f += step) {
    const x = frameToX(f, v);
    if (x > width) break;
    const isBar = Math.abs(f / bar - Math.round(f / bar)) < 1e-6;
    ctx.fillStyle = isBar ? THEME.gridBar : THEME.grid;
    ctx.fillRect(Math.round(x), RULER, 1, height - RULER);
  }
}

function drawClip(ctx: CanvasRenderingContext2D, d: DrawInput, c: Clip, t: Track, top: number, h: number, color: string) {
  const { view: v, width } = d;
  const x0 = frameToX(c.start, v);
  const x1 = frameToX(c.start + c.length, v);
  if (x1 < 0 || x0 > width) return;
  const sel = d.selectedClip === c.id;
  drawBody(ctx, x0, x1, top + 3, h - 6, color);
  // Waveform
  const vx0 = Math.max(0, Math.floor(x0));
  const vx1 = Math.min(width, Math.ceil(x1));
  const cols = vx1 - vx0;
  if (d.peaks && cols > 0) {
    // Media frame at a timeline frame (reverse plays the window backwards).
    const tl0 = v.start + vx0 * v.fpp;
    if (!c.reverse) {
      const data = d.peaks.columns(c.media, c.offset + (tl0 - c.start), v.fpp, cols);
      if (data) drawWave(ctx, data, vx0, top + 21, h - 26, c);
    } else {
      const mediaEnd = c.offset + c.length;
      const from = mediaEnd - (tl0 - c.start) - cols * v.fpp;
      const data = d.peaks.columns(c.media, Math.max(0, from), v.fpp, cols);
      if (data) {
        const rev = new Float32Array(data.length);
        for (let i = 0; i < cols; i++) {
          rev[i * 2] = data[(cols - 1 - i) * 2];
          rev[i * 2 + 1] = data[(cols - 1 - i) * 2 + 1];
        }
        drawWave(ctx, rev, vx0, top + 21, h - 26, c);
      }
    }
  }
  // Fades
  const fi = frameToX(c.start + c.fade_in, v);
  const fo = frameToX(c.start + c.length - c.fade_out, v);
  // What a fade takes away goes dark.
  ctx.fillStyle = "rgba(10, 12, 15, 0.55)";
  for (const [edge, at] of [
    [x0, fi],
    [x1, fo],
  ]) {
    if (Math.abs(at - edge) < 1) continue;
    ctx.beginPath();
    ctx.moveTo(edge, top + 3);
    ctx.lineTo(at, top + 3);
    ctx.lineTo(edge, top + h - 3);
    ctx.fill();
  }
  if (sel || c.fade_in > 0 || c.fade_out > 0) {
    ctx.fillStyle = "#ffffff";
    for (const x of [fi, fo]) {
      box(ctx, x - 4, top + 1, 8, 8, 4);
      ctx.fill();
    }
  }
  // Label
  const st = c.stretch;
  const tags = [
    c.takes && c.takes.length > 1 ? S.takeOf((c.take ?? 0) + 1, c.takes.length) : "",
    c.reverse ? S.revTag : "",
    st && st.speed !== 1 ? `×${Number(st.speed.toFixed(2))}` : "",
    st && st.semitones !== 0 ? `${st.semitones > 0 ? "+" : "−"}${Math.abs(st.semitones)} ${S.semitones}` : "",
    c.gain_db ? `${c.gain_db > 0 ? "+" : ""}${c.gain_db.toFixed(1)} dB` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  drawTitle(ctx, clipName(c, t) + (tags ? `  ${tags}` : ""), x0, x1, top + 3);
  if (sel) drawSelected(ctx, x0, x1, top + 3, h - 6);
}

function drawWave(ctx: CanvasRenderingContext2D, data: Float32Array, x0: number, top: number, h: number, c: Clip) {
  const mid = top + h / 2;
  const g = Math.pow(10, c.gain_db / 20);
  ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
  for (let i = 0; i < data.length / 2; i++) {
    const mn = Math.max(-1, data[i * 2] * g);
    const mx = Math.min(1, data[i * 2 + 1] * g);
    const y0 = mid - (mx * h) / 2;
    const y1 = mid - (mn * h) / 2;
    ctx.fillRect(x0 + i, y0, 1, Math.max(1, y1 - y0));
  }
}

function drawDrums(ctx: CanvasRenderingContext2D, d: DrawInput, dc: DrumClip, top: number, h: number, color: string) {
  const { project: p, view: v, width } = d;
  const bars = d.preview?.clipId === dc.id && d.preview.bars ? d.preview.bars : dc.bars;
  const start = d.preview?.clipId === dc.id && d.preview.start !== undefined ? d.preview.start : dc.start;
  const len = drumLength(p, { ...dc, bars });
  const x0 = frameToX(start, v);
  const x1 = frameToX(start + len, v);
  if (x1 < 0 || x0 > width) return;
  drawBody(ctx, x0, x1, top + 3, h - 6, color);
  const lanes = Math.max(1, dc.lanes.length);
  const laneH = (h - 26) / lanes;
  const steps = dc.bars * dc.steps_per_bar;
  const stepW = (x1 - x0) / (bars * dc.steps_per_bar);
  dc.lanes.forEach((l, li) => {
    for (let s = 0; s < Math.min(steps, bars * dc.steps_per_bar); s++) {
      const vel = l.steps[s] ?? 0;
      if (!vel) continue;
      ctx.fillStyle = "#ffffff";
      ctx.globalAlpha = 0.35 + 0.65 * (vel / 127);
      ctx.fillRect(x0 + s * stepW + 1, top + 21 + li * laneH + 1, Math.max(1, stepW - 2), Math.max(1, laneH - 2));
    }
  });
  ctx.globalAlpha = 1;
  drawTitle(ctx, S.drumClipLabel(bars), x0, x1, top + 3);
  if (d.selectedClip === dc.id) drawSelected(ctx, x0, x1, top + 3, h - 6);
}

/** A track's volume or pan line, over its clips. */
function drawLine(ctx: CanvasRenderingContext2D, d: DrawInput, t: Track, param: LineParam, top: number) {
  const { view: v, width } = d;
  const pv = d.linePreview?.trackId === t.id ? d.linePreview : null;
  const points = pv?.points ?? linesOf(t)[param];
  const y = (value: number) => top + valueToY(param, value, v.trackHeight);
  ctx.fillStyle = "rgba(16, 18, 22, 0.45)";
  ctx.fillRect(0, top, width, v.trackHeight);
  // Where nothing changes: 0 dB, or the middle.
  ctx.strokeStyle = "rgba(232, 236, 241, 0.18)";
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 4]);
  ctx.beginPath();
  ctx.moveTo(0, Math.round(y(0)) + 0.5);
  ctx.lineTo(width, Math.round(y(0)) + 0.5);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = THEME.line;
  ctx.globalAlpha = points.length > 0 ? 1 : 0.45;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, y(points[0]?.value ?? 0));
  for (const p of points) ctx.lineTo(frameToX(p.at, v), y(p.value));
  ctx.lineTo(width, y(points[points.length - 1]?.value ?? 0));
  ctx.stroke();
  ctx.globalAlpha = 1;
  points.forEach((p, i) => {
    const x = frameToX(p.at, v);
    if (x < -10 || x > width + 10) return;
    ctx.fillStyle = pv?.index === i ? "#ffffff" : THEME.line;
    ctx.beginPath();
    ctx.arc(x, y(p.value), pv?.index === i ? 6 : 4.5, 0, Math.PI * 2);
    ctx.fill();
  });
  if (pv) {
    const p = points[pv.index];
    const text = formatLineValue(param, p.value);
    ctx.font = "600 11px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    const w = ctx.measureText(text).width + 10;
    const x = Math.min(width - w - 4, frameToX(p.at, v) + 10);
    const ty = Math.max(top + 2, Math.min(top + v.trackHeight - 20, y(p.value) - 9));
    ctx.fillStyle = "#0c0e11";
    ctx.fillRect(x, ty, w, 18);
    ctx.fillStyle = THEME.text;
    ctx.fillText(text, x + 5, ty + 9);
  }
}

/** What's being recorded right now, on the armed tracks. */
function drawRecording(ctx: CanvasRenderingContext2D, d: DrawInput, from: number) {
  const { project: p, view: v } = d;
  const round = p.loop_enabled && p.loop_range && from >= p.loop_range.start && from < p.loop_range.end;
  const start = round ? p.loop_range!.start : from;
  p.tracks.forEach((t, i) => {
    if (!t.armed || t.input == null) return;
    const top = RULER + i * v.trackHeight;
    const x0 = frameToX(start, v);
    if (round) {
      ctx.fillStyle = "rgba(24, 14, 16, 0.75)";
      ctx.fillRect(x0, top + 2, frameToX(p.loop_range!.end, v) - x0, v.trackHeight - 4);
    }
    ctx.fillStyle = "rgba(229, 72, 77, 0.35)";
    ctx.fillRect(x0, top + 2, Math.max(0, frameToX(d.position, v) - x0), v.trackHeight - 4);
  });
}

function drawDropTarget(ctx: CanvasRenderingContext2D, d: DrawInput, target: DropTarget) {
  const { project: p, view: v, width, height, scrollY } = d;
  const isNew = target.trackIndex == null;
  const color = isNew ? TRACK_COLORS[p.tracks.length % TRACK_COLORS.length] : trackColor(p.tracks, p.tracks[target.trackIndex!].id);

  let top: number;
  let h: number;
  if (isNew) {
    const naturalTop = RULER + p.tracks.length * v.trackHeight;
    if (naturalTop - scrollY < height - 20) {
      top = naturalTop;
      h = v.trackHeight;
    } else {
      top = RULER + scrollY;
      h = Math.min(v.trackHeight, 36);
    }
  } else {
    top = RULER + target.trackIndex! * v.trackHeight;
    h = v.trackHeight;
  }

  ctx.save();
  ctx.fillStyle = color + (isNew ? "1c" : "24");
  ctx.fillRect(0, top, width, h);

  ctx.strokeStyle = color + "cc";
  ctx.lineWidth = 1.5;
  if (isNew) ctx.setLineDash([6, 4]);
  ctx.strokeRect(1, top + 1, Math.max(0, width - 2), Math.max(0, h - 2));
  ctx.setLineDash([]);

  const sx = frameToX(target.startFrame, v);
  if (sx >= 0 && sx <= width) {
    const rx = Math.round(sx);
    ctx.fillStyle = color;
    ctx.fillRect(rx, top, 2, h);
    ctx.beginPath();
    ctx.moveTo(rx - 4, top);
    ctx.lineTo(rx + 6, top);
    ctx.lineTo(rx + 1, top + 6);
    ctx.closePath();
    ctx.fill();
  }

  if (isNew) {
    ctx.fillStyle = THEME.text;
    ctx.font = "600 12px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    const labelX = sx >= 0 && sx <= width - 120 ? Math.round(sx) + 8 : 10;
    ctx.fillText(S.dropNewTrack, labelX, top + h / 2);
  }
  ctx.restore();
}

export function drawTimeline(ctx: CanvasRenderingContext2D, d: DrawInput) {
  const { project: p, view: v, width, height } = d;
  ctx.fillStyle = THEME.bg;
  ctx.fillRect(0, 0, width, height);
  ctx.save();
  ctx.translate(0, -d.scrollY);
  p.tracks.forEach((t, i) => {
    ctx.fillStyle = d.selectedTrack === t.id ? THEME.laneOn : i % 2 ? THEME.laneAlt : THEME.lane;
    ctx.fillRect(0, RULER + i * v.trackHeight, width, v.trackHeight);
  });
  drawGrid(ctx, { ...d, height: height + d.scrollY });
  if (p.loop_range && p.loop_enabled) {
    const x0 = frameToX(p.loop_range.start, v);
    const x1 = frameToX(p.loop_range.end, v);
    ctx.fillStyle = THEME.loop;
    ctx.fillRect(x0, RULER, x1 - x0, height + d.scrollY);
  }
  p.tracks.forEach((t, i) => {
    const color = trackColor(p.tracks, t.id);
    const top = RULER + i * v.trackHeight;
    for (const dc of t.drums) drawDrums(ctx, d, dc, top, v.trackHeight, color);
    for (const c of t.clips) {
      const pc = withPreview(c, d.preview);
      const ti = d.preview?.clipId === c.id && d.preview.track !== undefined ? d.preview.track : i;
      drawClip(ctx, d, pc, t, RULER + ti * v.trackHeight, v.trackHeight, ti === i ? color : trackColor(p.tracks, p.tracks[ti].id));
    }
  });
  if (d.recordFrom != null) drawRecording(ctx, d, d.recordFrom);
  if (d.lineMode === "volume" || d.lineMode === "pan") for (const [i, t] of p.tracks.entries()) drawLine(ctx, d, t, d.lineMode, RULER + i * v.trackHeight);
  if (d.dropTarget) drawDropTarget(ctx, d, d.dropTarget);
  ctx.restore();
  drawRuler(ctx, d);
  const px = frameToX(d.position, v);
  if (px >= 0 && px <= width) {
    // The tape head: a red line between two bright edges.
    ctx.fillStyle = "rgba(255, 255, 255, 0.07)";
    ctx.fillRect(px - 13, 0, 26, height);
    ctx.fillStyle = "rgba(255, 255, 255, 0.28)";
    ctx.fillRect(px - 14, 0, 1.5, height);
    ctx.fillRect(px + 12.5, 0, 1.5, height);
    ctx.fillStyle = THEME.playhead;
    ctx.fillRect(px - 1.5, 0, 3, height);
  }
}
