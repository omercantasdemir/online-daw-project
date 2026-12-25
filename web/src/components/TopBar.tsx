"use client";

import { useEffect, useState } from "react";
import { SNAPS, type Snap, formatBars, formatClock, parseBars } from "@/lib/audio-math";
import { TIME_SIGNATURES, formatAudioStatus, nextLoopRange, parseTempoBpm } from "@/lib/topbar";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { LINE_MODES, type LineMode } from "@/timeline/lines";
import { cx } from "./cx";
import { LangSwitch } from "./LangSwitch";
import s from "./ui.module.css";

function MetronomeIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 13.5h9L10 2.5H6L3.5 13.5Z" />
      <path d="M5.2 10.5h5.6" />
      <path d="M8 10.5 13 3.5" />
    </svg>
  );
}

function DisconnectIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.5 2.5h-3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3" />
      <path d="M10.5 5.2 13.5 8l-3 2.8" />
      <path d="M6.5 8h7" />
    </svg>
  );
}

function ForkIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 1.8v4.7a3 3 0 0 0 6 0V1.8" />
      <path d="M8 9.5v4.7" />
    </svg>
  );
}

export function TopBar() {
  const project = useDaw((st) => st.project);
  const status = useDaw((st) => st.status);
  const conn = useDaw((st) => st.conn);
  const snap = useDaw((st) => st.snap);
  const view = useDaw((st) => st.view);
  const lineMode = useDaw((st) => st.lineMode);
  const countIn = useDaw((st) => st.countIn);
  const { run, setSnap, setView, disconnect, setCountIn, setTuner, setLineMode, record, playStop } = useDaw.getState();
  const [tempo, setTempo] = useState("");
  const [pos, setPos] = useState<string | null>(null);

  useEffect(() => {
    if (project) setTempo(String(project.tempo_bpm));
  }, [project?.tempo_bpm, project]);

  const p = project;
  const projectName = p?.name ?? S.appName;
  const loopOn = Boolean(p?.loop_enabled && p.loop_range);
  const isBrowser = conn?.kind === "browser";
  const audioStatus = isBrowser ? (p ? `${p.sample_rate / 1000} kHz` : "") : formatAudioStatus(status, S.noDevice, S.audioStatus);

  const toggleLoop = () => {
    if (!p) return;
    run("transport.loop", nextLoopRange(p, status.position));
  };

  return (
    <div className={s.top}>
      <div className={s.topIdentity}>
        <span className={cx(s.title, s.topTitle)} title={projectName}>
          {projectName}
        </span>
        <span className={s.badge}>{conn?.kind === "mock" ? S.demo : isBrowser ? S.browser : S.engine}</span>
      </div>
      <div className={s.sep} aria-hidden="true" />
      <div className={s.topGroup}>
        <button className={cx(s.btn, s.iconBtn)} title={S.home} aria-label={S.home} onClick={() => run("transport.locate", { frame: 0 })} disabled={!p}>
          ⏮
        </button>
        <button
          className={cx(s.btn, s.iconBtn, status.playing && !status.recording && s.on)}
          onClick={playStop}
          disabled={!p}
          title={`${S.play} / ${S.stop} (${S.spaceKey})`}
          aria-label={status.playing ? S.stop : S.play}
        >
          {status.playing ? "■" : "▶"}
        </button>
        <button
          className={cx(s.btn, s.iconBtn, (status.recording || Boolean(status.count_in)) && s.rec)}
          onClick={record}
          disabled={!p}
          title={`${S.record} (R) · ${S.loopRecordHelp}`}
          aria-label={S.record}
          aria-pressed={status.recording}
        >
          ●
        </button>
        <button className={cx(s.btn, s.iconBtn, loopOn && s.on)} onClick={toggleLoop} disabled={!p} title={`${S.loop} (L)`} aria-label={S.loop} aria-pressed={loopOn}>
          ⟲
        </button>
        <button
          className={cx(s.btn, s.iconBtn, p?.metronome && s.on)}
          onClick={() => run("transport.metronome", { on: !p?.metronome })}
          disabled={!p}
          title={`${S.metronome} (K)`}
          aria-label={S.metronome}
          aria-pressed={Boolean(p?.metronome)}
        >
          <MetronomeIcon />
        </button>
        {!isBrowser && (
          <button className={cx(s.btn, s.countBtn)} onClick={() => setCountIn((countIn + 1) % 3)} disabled={!p} title={`${S.countIn(countIn)} · ${S.countInHelp}`} aria-label={S.countIn(countIn)}>
            {S.countInShort(countIn)}
          </button>
        )}
        <button className={cx(s.btn, s.iconBtn)} onClick={() => setTuner(true)} disabled={!p} title={S.tuner} aria-label={S.tuner}>
          <ForkIcon />
        </button>
      </div>
      {p && (
        <>
          <div className={s.topGroup}>
            <input
              className={cx(s.lcd, s.lcdInput)}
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
              aria-label={S.positionHelp}
            />
            <span className={s.lcd}>{formatClock(status.position, p.sample_rate)}</span>
          </div>
          <div className={s.topGroup}>
            <input
              className={cx(s.input, s.tempoInput)}
              value={tempo}
              onChange={(e) => setTempo(e.target.value)}
              onBlur={() => {
                const nextBpm = parseTempoBpm(tempo, p.tempo_bpm);
                if (nextBpm != null) run("project.set", { tempo_bpm: nextBpm });
                else setTempo(String(p.tempo_bpm));
              }}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
              aria-label={S.tempo}
            />
            <span className={s.muted}>{S.tempo}</span>
            <select className={s.select} value={`${p.time_signature[0]}/${p.time_signature[1]}`} onChange={(e) => run("project.set", { time_signature: e.target.value.split("/").map(Number) })}>
              {TIME_SIGNATURES.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </div>
        </>
      )}
      <div className={s.sep} aria-hidden="true" />
      <div className={s.topGroup}>
        <button className={cx(s.btn, s.iconBtn)} onClick={() => run("edit.undo")} disabled={!status.can_undo} title={`${S.undo} (Ctrl+Z)`} aria-label={S.undo}>
          ↶
        </button>
        <button className={cx(s.btn, s.iconBtn)} onClick={() => run("edit.redo")} disabled={!status.can_redo} title={`${S.redo} (Ctrl+Shift+Z)`} aria-label={S.redo}>
          ↷
        </button>
      </div>
      <div className={s.topGroup}>
        <select className={cx(s.select, lineMode !== "off" && s.lineOn)} value={lineMode} onChange={(e) => setLineMode(e.target.value as LineMode)} title={S.linesHelp} aria-label={S.lines}>
          {LINE_MODES.map((m) => (
            <option key={m} value={m}>
              {S.lineModes[m]}
            </option>
          ))}
        </select>
        <span className={cx(s.muted, s.snapLabel)}>{S.snap}</span>
        <select className={s.select} value={snap} onChange={(e) => setSnap(e.target.value as Snap)} title={S.snap} aria-label={S.snap}>
          {SNAPS.map((x) => (
            <option key={x} value={x}>
              {S.snaps[x]}
            </option>
          ))}
        </select>
        <button className={cx(s.btn, s.iconBtn)} onClick={() => setView({ fpp: Math.max(8, view.fpp / 1.5) })} title={S.zoomIn} aria-label={S.zoomIn}>
          +
        </button>
        <button className={cx(s.btn, s.iconBtn)} onClick={() => setView({ fpp: Math.min(20000, view.fpp * 1.5) })} title={S.zoomOut} aria-label={S.zoomOut}>
          −
        </button>
      </div>
      <div className={s.topRight}>
        <span className={cx(s.muted, s.topStatus)} title={audioStatus}>
          {audioStatus}
        </span>
        <LangSwitch />
        <button className={cx(s.btn, s.iconBtn)} onClick={disconnect} title={S.disconnect} aria-label={S.disconnect}>
          <DisconnectIcon />
        </button>
      </div>
    </div>
  );
}
