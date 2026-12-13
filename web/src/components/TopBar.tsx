"use client";

import { useEffect, useState } from "react";
import { framesPerBar } from "@/engine/protocol";
import { SNAPS, type Snap, formatBars, formatClock, parseBars } from "@/lib/audio-math";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import { LangSwitch } from "./LangSwitch";
import s from "./ui.module.css";

export function TopBar() {
  const project = useDaw((st) => st.project);
  const status = useDaw((st) => st.status);
  const conn = useDaw((st) => st.conn);
  const snap = useDaw((st) => st.snap);
  const view = useDaw((st) => st.view);
  const { run, setSnap, setView, disconnect } = useDaw.getState();
  const [tempo, setTempo] = useState("");
  const [pos, setPos] = useState<string | null>(null);

  useEffect(() => {
    if (project) setTempo(String(project.tempo_bpm));
  }, [project?.tempo_bpm, project]);

  const p = project;
  const loopOn = Boolean(p?.loop_enabled && p.loop_range);
  const toggleLoop = () => {
    if (!p) return;
    if (p.loop_range) run("transport.loop", { start: p.loop_range.start, end: p.loop_range.end, enabled: !p.loop_enabled });
    else {
      const bar = framesPerBar(p);
      const start = Math.floor(status.position / bar) * bar;
      run("transport.loop", { start: Math.round(start), end: Math.round(start + bar * 4), enabled: true });
    }
  };

  return (
    <div className={s.top}>
      <span className={s.title}>{p?.name ?? S.appName}</span>
      <span className={s.badge}>{conn?.kind === "mock" ? S.demo : S.engine}</span>
      <div className={s.sep} />
      <div className={s.group}>
        <button className={s.btn} title={S.home} onClick={() => run("transport.locate", { frame: 0 })} disabled={!p}>
          ⏮
        </button>
        <button className={cx(s.btn, status.playing && !status.recording && s.on)} onClick={() => run(status.playing ? "transport.stop" : "transport.play")} disabled={!p} title={`${S.play} / ${S.stop} (Space)`}>
          {status.playing ? "■" : "▶"}
        </button>
        <button className={cx(s.btn, status.recording && s.rec)} onClick={() => run(status.recording ? "transport.stop" : "transport.record")} disabled={!p} title={`${S.record} (R)`}>
          ●
        </button>
        <button className={cx(s.btn, loopOn && s.on)} onClick={toggleLoop} disabled={!p} title={`${S.loop} (L)`}>
          ⟲
        </button>
        <button className={cx(s.btn, p?.metronome && s.on)} onClick={() => run("transport.metronome", { on: !p?.metronome })} disabled={!p} title={`${S.metronome} (K)`}>
          {S.metronome}
        </button>
      </div>
      {p && (
        <>
          <input
            className={s.lcd}
            value={pos ?? formatBars(status.position, p)}
            onFocus={() => setPos(formatBars(status.position, p))}
            onChange={(e) => setPos(e.target.value)}
            onBlur={() => setPos(null)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const f = parseBars(pos ?? "", p);
                if (f != null) run("transport.locate", { frame: f });
                (e.target as HTMLInputElement).blur();
              }
            }}
            title={S.positionHelp}
          />
          <span className={s.lcd}>{formatClock(status.position, p.sample_rate)}</span>
          <div className={s.group}>
            <input
              className={s.input}
              style={{ width: 58 }}
              value={tempo}
              onChange={(e) => setTempo(e.target.value)}
              onBlur={() => {
                const t = Number(tempo);
                if (t >= 20 && t <= 400 && t !== p.tempo_bpm) run("project.set", { tempo_bpm: t });
                else setTempo(String(p.tempo_bpm));
              }}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            />
            <span className={s.muted}>{S.tempo}</span>
            <select className={s.select} value={`${p.time_signature[0]}/${p.time_signature[1]}`} onChange={(e) => run("project.set", { time_signature: e.target.value.split("/").map(Number) })}>
              {["4/4", "3/4", "6/8", "7/8", "5/4", "12/8"].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </div>
        </>
      )}
      <div className={s.sep} />
      <div className={s.group}>
        <button className={s.btn} onClick={() => run("edit.undo")} disabled={!status.can_undo} title={`${S.undo} (Ctrl+Z)`}>
          ↶
        </button>
        <button className={s.btn} onClick={() => run("edit.redo")} disabled={!status.can_redo} title={`${S.redo} (Ctrl+Shift+Z)`}>
          ↷
        </button>
      </div>
      <div className={s.group}>
        <span className={s.muted}>{S.snap}</span>
        <select className={s.select} value={snap} onChange={(e) => setSnap(e.target.value as Snap)}>
          {SNAPS.map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
        <button className={s.btn} onClick={() => setView({ fpp: Math.max(8, view.fpp / 1.5) })} title={S.zoomIn}>
          +
        </button>
        <button className={s.btn} onClick={() => setView({ fpp: Math.min(20000, view.fpp * 1.5) })} title={S.zoomOut}>
          −
        </button>
      </div>
      <div className={s.spacer} />
      {status.audio ? (
        <span className={s.muted}>
          {status.audio.sample_rate / 1000} kHz · {status.audio.buffer_frames ?? "?"} · xruns {status.input_xruns}
        </span>
      ) : (
        <span className={s.muted}>{S.noDevice}</span>
      )}
      <LangSwitch />
      <button className={s.btn} onClick={disconnect}>
        {S.disconnect}
      </button>
    </div>
  );
}
