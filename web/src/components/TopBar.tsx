"use client";

import { SNAPS, type Snap } from "@/lib/audio-math";
import { formatAudioStatus } from "@/lib/topbar";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { LINE_MODES, type LineMode } from "@/timeline/lines";
import { cx } from "./cx";
import { LangSwitch } from "./LangSwitch";
import s from "./ui.module.css";

function DisconnectIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.5 2.5h-3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3" />
      <path d="M10.5 5.2 13.5 8l-3 2.8" />
      <path d="M6.5 8h7" />
    </svg>
  );
}

/** The strip between the deck and the tape: adding tracks, undo, what the pointer does, zoom. */
export function TopBar({ onAddTrack }: { onAddTrack?: (drums: boolean) => void }) {
  const project = useDaw((st) => st.project);
  const status = useDaw((st) => st.status);
  const conn = useDaw((st) => st.conn);
  const snap = useDaw((st) => st.snap);
  const view = useDaw((st) => st.view);
  const lineMode = useDaw((st) => st.lineMode);
  const { run, setSnap, setView, disconnect, setLineMode, addTrack } = useDaw.getState();
  const add = onAddTrack ?? ((drums: boolean) => void addTrack(drums));
  const p = project;
  const audioStatus = conn?.kind === "browser" ? (p ? `${p.sample_rate / 1000} kHz` : "") : formatAudioStatus(status, S.noDevice, S.audioStatus);
  return (
    <div className={s.strip}>
      <button className={s.btn} onClick={() => add(false)} disabled={!p}>
        {S.addTrack}
      </button>
      <button className={s.btn} onClick={() => add(true)} disabled={!p}>
        {S.addDrums}
      </button>
      <span className={s.stripGap} />
      <button className={cx(s.btn, s.iconBtn)} onClick={() => run("edit.undo")} disabled={!status.can_undo} title={`${S.undo} (Ctrl+Z)`} aria-label={S.undo}>
        ↶
      </button>
      <button className={cx(s.btn, s.iconBtn)} onClick={() => run("edit.redo")} disabled={!status.can_redo} title={`${S.redo} (Ctrl+Shift+Z)`} aria-label={S.redo}>
        ↷
      </button>
      <span className={s.stripGap} />
      <select className={cx(s.select, lineMode !== "off" && s.lineOn)} value={lineMode} onChange={(e) => setLineMode(e.target.value as LineMode)} title={S.linesHelp} aria-label={S.lines}>
        {LINE_MODES.map((m) => (
          <option key={m} value={m}>
            {S.lineModes[m]}
          </option>
        ))}
      </select>
      <label className={s.stripLabel}>
        <span>{S.snap}</span>
        <select className={s.select} value={snap} onChange={(e) => setSnap(e.target.value as Snap)} aria-label={S.snap}>
          {SNAPS.map((x) => (
            <option key={x} value={x}>
              {S.snaps[x]}
            </option>
          ))}
        </select>
      </label>
      <button className={cx(s.btn, s.iconBtn)} onClick={() => setView({ fpp: Math.min(20000, view.fpp * 1.5) })} title={S.zoomOut} aria-label={S.zoomOut}>
        −
      </button>
      <button className={cx(s.btn, s.iconBtn)} onClick={() => setView({ fpp: Math.max(8, view.fpp / 1.5) })} title={S.zoomIn} aria-label={S.zoomIn}>
        +
      </button>
      <span className={s.spacer} />
      <span className={s.stripStatus} title={audioStatus}>
        {audioStatus}
      </span>
      <LangSwitch />
      <button className={cx(s.btn, s.iconBtn)} onClick={disconnect} title={S.disconnect} aria-label={S.disconnect}>
        <DisconnectIcon />
      </button>
    </div>
  );
}
