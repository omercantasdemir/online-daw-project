"use client";

import type { Track } from "@/engine/protocol";
import { dbToFader, faderToDb, formatDb } from "@/lib/audio-math";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { TRACK_COLORS } from "@/timeline/draw";
import { cx } from "./cx";
import { VMeter } from "./Meter";
import s from "./ui.module.css";

function Fader({ db, onChange }: { db: number; onChange: (db: number) => void }) {
  return (
    <input
      type="range"
      className={s.fader}
      min={0}
      max={1}
      step={0.001}
      value={dbToFader(db)}
      onChange={(e) => onChange(Math.round(faderToDb(Number(e.target.value)) * 10) / 10)}
      onDoubleClick={() => onChange(0)}
      title="Double-click: 0 dB"
    />
  );
}

function Strip({ t, i }: { t: Track; i: number }) {
  const run = useDaw((st) => st.run);
  const meters = useDaw((st) => st.meters);
  const selected = useDaw((st) => st.selectedTrack === t.id);
  const select = useDaw((st) => st.select);
  return (
    <div className={cx(s.strip, selected && s.stripSel)} onMouseDown={() => select(useDaw.getState().selectedClip, t.id)}>
      <div className={s.stripName} style={{ borderBottom: `2px solid ${TRACK_COLORS[i % TRACK_COLORS.length]}` }}>
        {t.name}
      </div>
      <input
        type="range"
        className={s.pan}
        min={-1}
        max={1}
        step={0.01}
        value={t.pan}
        onChange={(e) => run("track.set", { track_id: t.id, pan: Number(e.target.value) })}
        onDoubleClick={() => run("track.set", { track_id: t.id, pan: 0 })}
        title={`Pan ${t.pan === 0 ? "C" : t.pan < 0 ? `L${Math.round(-t.pan * 100)}` : `R${Math.round(t.pan * 100)}`} (double-click: centre)`}
      />
      <div className={s.faderRow}>
        <Fader db={t.volume_db} onChange={(db) => run("track.set", { track_id: t.id, volume_db: db })} />
        <VMeter m={meters.tracks[i]} />
      </div>
      <span className={s.muted}>{formatDb(t.volume_db)}</span>
      <div className={s.trackBtns}>
        <button className={cx(s.btn, s.small, t.mute && s.on)} onClick={() => run("track.set", { track_id: t.id, mute: !t.mute })}>
          {S.mute}
        </button>
        <button className={cx(s.btn, s.small, t.solo && s.on)} onClick={() => run("track.set", { track_id: t.id, solo: !t.solo })}>
          {S.solo}
        </button>
      </div>
    </div>
  );
}

export function Mixer() {
  const project = useDaw((st) => st.project);
  const meters = useDaw((st) => st.meters);
  useDaw((st) => st.meterTick);
  const run = useDaw((st) => st.run);
  if (!project) return null;
  return (
    <div className={s.strips}>
      {project.tracks.map((t, i) => (
        <Strip key={t.id} t={t} i={i} />
      ))}
      <div className={s.strip} style={{ marginLeft: "auto" }}>
        <div className={s.stripName}>{S.master}</div>
        <div style={{ height: 18 }} />
        <div className={s.faderRow}>
          <Fader db={project.master.volume_db} onChange={(db) => run("master.set", { volume_db: db })} />
          <VMeter m={meters.master[0]} />
          <VMeter m={meters.master[1]} />
        </div>
        <span className={s.muted}>{formatDb(project.master.volume_db)}</span>
      </div>
    </div>
  );
}
