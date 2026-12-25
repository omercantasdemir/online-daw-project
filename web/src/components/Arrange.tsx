"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { filterAudioFiles } from "@/browser/decode";
import type { AudioFilesHandler } from "@/engine/conn";
import { type Track, framesPerBar } from "@/engine/protocol";
import { snapFrames, snapTo } from "@/lib/audio-math";
import { Playhead, tapeStart } from "@/lib/playhead";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { type LinePreview, THEME, type Preview, drawTimeline, trackColor } from "@/timeline/draw";
import {
  type DropTarget,
  RULER,
  dragDrumBars,
  dragFade,
  dragMove,
  dragTrim,
  dropTarget,
  hitTest,
  trackAt,
  xToFrame,
  zoomAt,
} from "@/timeline/geometry";
import { type MenuRow, audioClipMenu, drumClipMenu, trackMenu } from "@/timeline/clip-menu";
import { type LineParam, addPoint, linesOf, movePoint, pointAt, yToValue } from "@/timeline/lines";
import { ClipMenu } from "./ClipMenu";
import { cx } from "./cx";
import { HMeter } from "./Meter";
import s from "./ui.module.css";

const mediaLengths = new Map<string, number>();

/** Media length for trim limits (asked once per file). */
function useMediaLength() {
  const run = useDaw((st) => st.run);
  return useCallback(
    async (media: string) => {
      if (!mediaLengths.has(media)) {
        const info = await run<{ frames: number }>("media.info", { media });
        if (info) mediaLengths.set(media, info.frames);
      }
      return mediaLengths.get(media) ?? Number.POSITIVE_INFINITY;
    },
    [run],
  );
}

function TrackHeader({ t, index }: { t: Track; index: number }) {
  const run = useDaw((st) => st.run);
  const selected = useDaw((st) => st.selectedTrack === t.id);
  const select = useDaw((st) => st.select);
  const meters = useDaw((st) => st.meters);
  useDaw((st) => st.meterTick);
  const inputs = useDaw((st) => st.status.audio?.in_channels ?? 2);
  const height = useDaw((st) => st.view.trackHeight);
  const [editing, setEditing] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const project = useDaw((st) => st.project);
  // Inputs, recording and monitoring are the installed engine's.
  const live = useDaw((st) => st.conn?.kind !== "browser");
  const isDrums = t.drums.length > 0 && t.clips.length === 0 && t.input == null;
  return (
    <div
      className={cx(s.trackHead, selected && s.trackHeadSel)}
      style={{ height }}
      onMouseDown={() => select(useDaw.getState().selectedClip, t.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      {menu &&
        project &&
        createPortal(
          <ClipMenu x={menu.x} y={menu.y} rows={trackMenu(project, index, S, () => setEditing(true), (name) => useDaw.getState().notify("info", S.deleted(name)))} onClose={closeMenu} />,
          document.body, // the headers scroll with a transform, which would carry the menu along
        )}
      <div className={s.trackColor} style={{ background: project ? trackColor(project.tracks, t.id) : undefined }} />
      <div className={s.trackBody}>
        {editing ? (
          <input
            className={s.input}
            defaultValue={t.name}
            autoFocus
            onBlur={(e) => {
              setEditing(false);
              if (e.target.value.trim() && e.target.value !== t.name) run("track.set", { track_id: t.id, name: e.target.value.trim() });
            }}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          />
        ) : (
          <div className={s.trackNameRow}>
            <div className={s.trackName} onDoubleClick={() => setEditing(true)} title={S.renameTrackHelp}>
              {t.name}
            </div>
            {t.fx.length > 0 && <span className={s.trackFx}>{S.fxCount(t.fx.filter((f) => !f.bypass).length)}</span>}
            <button
              className={cx(s.btn, s.small)}
              title={S.trackMenu}
              aria-label={`${S.trackMenu}: ${t.name}`}
              aria-haspopup="menu"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setMenu({ x: r.left, y: r.bottom + 2 });
              }}
            >
              ⋯
            </button>
          </div>
        )}
        <div className={s.trackBtns}>
          <button className={cx(s.btn, s.small, t.mute && s.on)} onClick={() => run("track.set", { track_id: t.id, mute: !t.mute })}>
            {S.mute}
          </button>
          <button className={cx(s.btn, s.small, t.solo && s.on)} onClick={() => run("track.set", { track_id: t.id, solo: !t.solo })}>
            {S.solo}
          </button>
          {!isDrums && live && (
            <>
              <button className={cx(s.btn, s.small, t.armed && s.rec)} onClick={() => run("track.set", { track_id: t.id, armed: !t.armed })} title={S.armHelp}>
                {S.arm}
              </button>
              <button className={cx(s.btn, s.small, t.monitor && s.on)} onClick={() => run("track.set", { track_id: t.id, monitor: !t.monitor })} title={S.monitorHelp}>
                {S.monitor}
              </button>
              <select
                className={s.select}
                style={{ fontSize: 11, padding: "1px 2px" }}
                value={t.input ?? ""}
                onChange={(e) => run("track.set", { track_id: t.id, input: e.target.value === "" ? null : Number(e.target.value) })}
                title={S.input}
              >
                <option value="">–</option>
                {Array.from({ length: Math.max(inputs, (t.input ?? 0) + 1) }, (_, i) => (
                  <option key={i} value={i}>
                    {S.inN(i + 1)}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>
        {height > 60 && <HMeter m={meters.tracks[index]} />}
      </div>
    </div>
  );
}

type Drag =
  | { kind: "move"; clipId: number; drum: boolean; x0: number; start: number; track: number }
  | { kind: "trim"; clipId: number; edge: "start" | "end"; mediaLength: number }
  | { kind: "fade"; clipId: number; which: "in" | "out" }
  | { kind: "bars"; clipId: number }
  | { kind: "ruler"; x0: number; f0: number; moved: boolean }
  | { kind: "pan"; x0: number; start: number }
  | { kind: "point"; track: number; param: LineParam; top: number };

export interface ArrangeProps {
  onAudioFiles?: AudioFilesHandler;
}

function hasDraggedFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  if (dt.files && dt.files.length > 0) return true;
  return Array.from(dt.types).includes("Files");
}

export function Arrange({ onAudioFiles }: ArrangeProps = {}) {
  const conn = useDaw((st) => st.conn);
  const project = useDaw((st) => st.project);
  const view = useDaw((st) => st.view);
  const status = useDaw((st) => st.status);
  const peaks = useDaw((st) => st.peaks);
  const peaksTick = useDaw((st) => st.peaksTick);
  const lang = useDaw((st) => st.lang);
  const selectedClip = useDaw((st) => st.selectedClip);
  const snap = useDaw((st) => st.snap);
  const { run, select, setView, setPanel, notify, onAudioFiles: storeOnAudioFiles } = useDaw.getState();
  const handleAudioFiles = onAudioFiles ?? storeOnAudioFiles;
  const canDropFiles = Boolean(onAudioFiles ?? conn?.onAudioFiles);
  const mediaLength = useMediaLength();

  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 800, h: 300 });
  const [scrollY, setScrollY] = useState(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [dropPreview, setDropPreview] = useState<DropTarget | null>(null);
  const [loopPreview, setLoopPreview] = useState<{ start: number; end: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; rows: MenuRow[] } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const lineMode = useDaw((st) => st.lineMode);
  const recordFrom = useDaw((st) => st.recordFrom);
  const selectedTrack = useDaw((st) => st.selectedTrack);
  const [fontReady, setFontReady] = useState(false);
  useEffect(() => {
    void document.fonts?.load('600 12px "Instrument Sans Variable"').then(() => setFontReady(true));
  }, []);
  const [linePreview, setLinePreview] = useState<LinePreview | null>(null);
  const pointAdded = useRef(0);
  const drag = useRef<Drag | null>(null);
  const dragDepth = useRef(0);

  // The timeline only mounts once a project is open, so watch it whenever it (re)appears.
  const hasProject = project != null;
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasProject]);

  const contentHeight = project ? RULER + project.tracks.length * view.trackHeight : 0;
  const maxScroll = Math.max(0, contentHeight - size.h + 20);
  useEffect(() => {
    if (scrollY > maxScroll) setScrollY(maxScroll);
  }, [maxScroll, scrollY]);

  // While playing the tape runs under the head in the middle, until someone scrolls elsewhere.
  const free = useRef(false);
  const head = useRef<Playhead | null>(null);
  const rate = project?.sample_rate ?? 48000;
  const loop = project?.loop_enabled ? project.loop_range : null;
  useEffect(() => {
    free.current = false;
    head.current = status.playing ? new Playhead(rate) : null;
  }, [status.playing, rate]);
  useEffect(() => {
    if (!status.playing) return;
    head.current?.tell(status.position, performance.now());
    if (free.current || drag.current) return;
    const v = useDaw.getState().view;
    const start = tapeStart(status.position, size.w, v.fpp, v.start, loop);
    if (start !== v.start) setView({ start });
  }, [status, loop, size.w, setView]);

  useEffect(() => {
    if (!canDropFiles || !hasProject) {
      dragDepth.current = 0;
      setDropPreview(null);
    }
  }, [canDropFiles, hasProject]);

  useEffect(() => {
    const c = canvas.current;
    if (!c || !project) return;
    let frame = 0;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(size.w * dpr);
    c.height = Math.round(size.h * dpr);
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const p = loopPreview ? { ...project, loop_range: loopPreview, loop_enabled: true } : project;
    const draw = (position: number, start: number) =>
      drawTimeline(ctx, { project: p, view: { ...view, start }, width: size.w, height: size.h, scrollY, position, peaks, selectedClip, selectedTrack, preview, dropTarget: dropPreview, lineMode, linePreview, recordFrom });
    if (!status.playing) {
      draw(status.position, view.start);
      return;
    }
    const run = () => {
      const at = head.current?.at(performance.now(), loop) ?? status.position;
      draw(at, free.current || drag.current ? view.start : tapeStart(at, size.w, view.fpp, view.start, loop));
      frame = requestAnimationFrame(run);
    };
    run();
    return () => cancelAnimationFrame(frame);
  }, [fontReady, selectedTrack, status.playing, loop, lineMode, linePreview, recordFrom, project, view, size, scrollY, status.position, peaks, peaksTick, selectedClip, preview, dropPreview, loopPreview, lang]);

  if (!project) return <div className={s.empty}>{S.noProject}</div>;

  const step = snapFrames(snap, project);
  const point = (e: React.PointerEvent | React.MouseEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    return { x, y, cy: y < RULER ? y : y + scrollY };
  };

  /** The automation point (or empty place on a line) under the pointer, while lines are shown. */
  const lineAt = (x: number, cy: number) => {
    const ti = trackAt(cy, view, project.tracks.length);
    if (lineMode === "off" || ti < 0) return null;
    const top = RULER + ti * view.trackHeight;
    const t = project.tracks[ti];
    const points = linesOf(t)[lineMode];
    return { ti, t, top, param: lineMode, points, index: pointAt(points, lineMode, view, x, cy - top) };
  };
  const removePoint = (l: NonNullable<ReturnType<typeof lineAt>>) => run("track.automation", { track_id: l.t.id, [l.param]: l.points.filter((_, i) => i !== l.index) });

  // Right-click on a clip: its menu (see timeline/clip-menu.ts).
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const { x, cy } = point(e);
    const line = lineAt(x, cy);
    if (line) {
      setMenu(null);
      if (line.index >= 0) void removePoint(line);
      return;
    }
    const hit = hitTest(project, view, x, cy);
    if (hit.kind === "clip" || hit.kind === "clip-start" || hit.kind === "clip-end" || hit.kind === "fade-in" || hit.kind === "fade-out") {
      const t = project.tracks[hit.track];
      const c = t.clips.find((c) => c.id === hit.clipId)!;
      select(c.id, t.id);
      setMenu({ x: e.clientX, y: e.clientY, rows: audioClipMenu(project, c, xToFrame(x, view), step, S) });
    } else if (hit.kind === "drum" || hit.kind === "drum-end") {
      const t = project.tracks[hit.track];
      const d = t.drums.find((d) => d.id === hit.clipId)!;
      select(d.id, t.id);
      setMenu({ x: e.clientX, y: e.clientY, rows: drumClipMenu(project, t.id, d, S) });
    } else {
      setMenu(null);
    }
  };

  const onPointerDown = async (e: React.PointerEvent) => {
    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      free.current = true;
      drag.current = { kind: "pan", x0: e.clientX, start: view.start };
      canvas.current!.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button !== 0) return;
    const { x, cy } = point(e);
    canvas.current!.setPointerCapture(e.pointerId);
    const line = lineAt(x, cy);
    if (line) {
      select(null, line.t.id);
      drag.current = { kind: "point", track: line.ti, param: line.param, top: line.top };
      if (line.index >= 0) setLinePreview({ trackId: line.t.id, points: line.points, index: line.index });
      else {
        pointAdded.current = Date.now();
        setLinePreview({ trackId: line.t.id, ...addPoint(line.points, { at: snapTo(xToFrame(x, view), step), value: yToValue(line.param, cy - line.top, view.trackHeight) }) });
      }
      return;
    }
    const hit = hitTest(project, view, x, cy);
    const frame = xToFrame(x, view);
    switch (hit.kind) {
      case "ruler":
        drag.current = { kind: "ruler", x0: x, f0: snapTo(frame, step), moved: false };
        break;
      case "lane":
        select(null, project.tracks[hit.track].id);
        run("transport.locate", { frame: snapTo(frame, step) });
        break;
      case "clip": {
        const c = project.tracks[hit.track].clips.find((c) => c.id === hit.clipId)!;
        select(c.id, project.tracks[hit.track].id);
        drag.current = { kind: "move", clipId: c.id, drum: false, x0: x, start: c.start, track: hit.track };
        break;
      }
      case "drum":
      case "drum-end": {
        const d = project.tracks[hit.track].drums.find((d) => d.id === hit.clipId)!;
        select(d.id, project.tracks[hit.track].id);
        drag.current = hit.kind === "drum" ? { kind: "move", clipId: d.id, drum: true, x0: x, start: d.start, track: hit.track } : { kind: "bars", clipId: d.id };
        break;
      }
      case "clip-start":
      case "clip-end": {
        const c = project.tracks[hit.track].clips.find((c) => c.id === hit.clipId)!;
        select(c.id, project.tracks[hit.track].id);
        drag.current = { kind: "trim", clipId: c.id, edge: hit.kind === "clip-start" ? "start" : "end", mediaLength: Number.POSITIVE_INFINITY };
        const len = await mediaLength(c.media);
        if (drag.current?.kind === "trim") drag.current.mediaLength = len;
        break;
      }
      case "fade-in":
      case "fade-out":
        select(hit.clipId, project.tracks[hit.track].id);
        drag.current = { kind: "fade", clipId: hit.clipId, which: hit.kind === "fade-in" ? "in" : "out" };
        break;
      default:
        select(null);
    }
  };

  const findClip = (id: number) => {
    for (const [ti, t] of project.tracks.entries()) {
      const c = t.clips.find((c) => c.id === id);
      if (c) return { c, ti };
    }
    return null;
  };
  const findDrum = (id: number) => {
    for (const [ti, t] of project.tracks.entries()) {
      const d = t.drums.find((d) => d.id === id);
      if (d) return { d, ti };
    }
    return null;
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    const { x, y, cy } = point(e);
    if (!d) {
      const line = lineAt(x, cy);
      if (line) {
        canvas.current!.style.cursor = line.index >= 0 ? "move" : "copy";
        return;
      }
      const hit = hitTest(project, view, x, cy);
      const cur = { "clip-start": "ew-resize", "clip-end": "ew-resize", "drum-end": "ew-resize", "fade-in": "crosshair", "fade-out": "crosshair", clip: "grab", drum: "grab" } as Record<string, string>;
      canvas.current!.style.cursor = cur[hit.kind] ?? "default";
      return;
    }
    const frame = xToFrame(x, view);
    switch (d.kind) {
      case "point":
        if (linePreview) setLinePreview({ ...linePreview, points: movePoint(linePreview.points, linePreview.index, snapTo(frame, step), yToValue(d.param, cy - d.top, view.trackHeight)) });
        break;
      case "pan":
        setView({ start: Math.max(0, d.start - (e.clientX - d.x0) * view.fpp) });
        break;
      case "ruler": {
        if (Math.abs(x - d.x0) > 4) d.moved = true;
        if (d.moved) {
          const f = snapTo(frame, step);
          setLoopPreview({ start: Math.min(d.f0, f), end: Math.max(d.f0, f) });
        }
        break;
      }
      case "move": {
        const start = dragMove(d.start, (x - d.x0) * view.fpp, step);
        const ti = trackAt(Math.max(RULER, y < RULER ? RULER : cy), view, project.tracks.length);
        setPreview({ clipId: d.clipId, start, track: ti >= 0 ? ti : d.track });
        break;
      }
      case "trim": {
        const f = findClip(d.clipId);
        if (!f) break;
        const r = dragTrim(f.c, d.mediaLength, d.edge, frame, step);
        setPreview({ clipId: d.clipId, start: r.start, end: r.end });
        break;
      }
      case "fade": {
        const f = findClip(d.clipId);
        if (!f) break;
        const len = dragFade(f.c, d.which, frame);
        setPreview(d.which === "in" ? { clipId: d.clipId, fadeIn: len } : { clipId: d.clipId, fadeOut: len });
        break;
      }
      case "bars": {
        const f = findDrum(d.clipId);
        if (!f) break;
        setPreview({ clipId: d.clipId, bars: dragDrumBars(project, f.d, frame, framesPerBar(project)) });
        break;
      }
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    const pv = preview;
    setPreview(null);
    canvas.current?.releasePointerCapture(e.pointerId);
    if (!d) return;
    if (d.kind === "point") {
      const lp = linePreview;
      const t = project.tracks[d.track];
      if (lp && t && JSON.stringify(lp.points) !== JSON.stringify(linesOf(t)[d.param])) {
        // The preview stays until the project comes back with it, so the line doesn't jump.
        void run("track.automation", { track_id: lp.trackId, [d.param]: lp.points }).then(() => setLinePreview(null));
      } else setLinePreview(null);
      return;
    }
    if (d.kind === "ruler") {
      if (d.moved && loopPreview && loopPreview.end > loopPreview.start) run("transport.loop", { ...loopPreview, enabled: true });
      else if (!d.moved) run("transport.locate", { frame: d.f0 });
      setLoopPreview(null);
      return;
    }
    if (!pv) return;
    if (d.kind === "move") {
      const track = pv.track !== undefined ? project.tracks[pv.track]?.id : undefined;
      const origTrack = project.tracks[d.track].id;
      if (pv.start !== d.start || (track !== undefined && track !== origTrack)) {
        run(d.drum ? "drums.move" : "clip.move", { clip_id: d.clipId, start: pv.start, track_id: track });
      }
    } else if (d.kind === "trim" && pv.start !== undefined && pv.end !== undefined) {
      const f = findClip(d.clipId);
      if (f && (pv.start !== f.c.start || pv.end !== f.c.start + f.c.length)) run("clip.trim", { clip_id: d.clipId, start: pv.start, end: pv.end });
    } else if (d.kind === "fade") {
      run("clip.set", d.which === "in" ? { clip_id: d.clipId, fade_in: pv.fadeIn } : { clip_id: d.clipId, fade_out: pv.fadeOut });
    } else if (d.kind === "bars" && pv.bars) {
      const f = findDrum(d.clipId);
      if (f && pv.bars !== f.d.bars) run("drums.set", { clip_id: d.clipId, bars: pv.bars });
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const { x, cy } = point(e);
    const line = lineAt(x, cy);
    if (line) {
      // The first click of this double-click may have made the point.
      if (line.index >= 0 && Date.now() - pointAdded.current > 600) void removePoint(line);
      return;
    }
    const hit = hitTest(project, view, x, cy);
    if (hit.kind === "clip") run("clip.split", { clip_id: hit.clipId, at: snapTo(xToFrame(x, view), step) });
    if (hit.kind === "drum") setPanel("drums");
  };

  const onWheel = (e: React.WheelEvent) => {
    const { x } = point(e);
    if (e.ctrlKey || e.metaKey) {
      setView(zoomAt(view, x, e.deltaY > 0 ? 1.2 : 1 / 1.2));
    } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const d = e.deltaX || e.deltaY;
      free.current = true;
      setView({ start: Math.max(0, view.start + d * view.fpp) });
    } else {
      setScrollY(Math.min(maxScroll, Math.max(0, scrollY + e.deltaY)));
    }
  };

  const computeDropTarget = (e: React.DragEvent): DropTarget | null => {
    const r = canvas.current?.getBoundingClientRect();
    if (!r) return null;
    return dropTarget(project, view, e.clientX - r.left, e.clientY - r.top, scrollY, step);
  };

  const onDragEnter = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (!canDropFiles) return;
    dragDepth.current += 1;
    setDropPreview(computeDropTarget(e));
  };

  const onDragOver = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (!canDropFiles) {
      e.dataTransfer.dropEffect = "none";
      return;
    }
    e.dataTransfer.dropEffect = "copy";
    const next = computeDropTarget(e);
    setDropPreview((prev) =>
      prev && next && prev.trackIndex === next.trackIndex && prev.trackId === next.trackId && prev.startFrame === next.startFrame
        ? prev
        : next,
    );
  };

  const onDragLeave = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    if (!canDropFiles) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDropPreview(null);
  };

  const onDrop = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDropPreview(null);
    if (!canDropFiles) return;
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length === 0) return;
    const audioFiles = filterAudioFiles(dropped);
    if (audioFiles.length === 0) {
      notify("warn", S.dropAudioOnly);
      return;
    }
    const target = computeDropTarget(e);
    if (!target) return;
    void handleAudioFiles(audioFiles, target.trackId, target.startFrame);
  };

  return (
    <div className={s.arrange}>
      <div className={s.headers}>
        <div className={s.headerRuler} />
        <div style={{ transform: `translateY(${-scrollY}px)` }} onWheel={(e) => setScrollY(Math.min(maxScroll, Math.max(0, scrollY + e.deltaY)))}>
          {project.tracks.map((t, i) => (
            <TrackHeader key={t.id} t={t} index={i} />
          ))}
        </div>
      </div>
      <div
        className={cx(s.timelineWrap, dropPreview && s.dropActive)}
        ref={wrap}
        style={{ background: THEME.bg }}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <canvas
          ref={canvas}
          className={s.canvas}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onDoubleClick={onDoubleClick}
          onWheel={onWheel}
          onContextMenu={onContextMenu}
        />
        {Boolean(status.count_in) && (
          <div className={s.countIn} role="status">
            {project.time_signature[0] - ((status.count_in! - 1) % project.time_signature[0])}
          </div>
        )}
        {menu && <ClipMenu x={menu.x} y={menu.y} rows={menu.rows} onClose={closeMenu} />}
      </div>
    </div>
  );
}
