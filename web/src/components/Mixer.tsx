"use client";

import type { Track } from "@/engine/protocol";
import { dbToFader, faderToDb, formatDb } from "@/lib/audio-math";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { trackColor } from "@/timeline/draw";
import { cx } from "./cx";
import { Tones } from "./Effects";
import { Knob } from "./Knob";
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
      title={S.faderHelp}
    />
  );
}

function Strip({ t, i }: { t: Track; i: number }) {
  const run = useDaw((st) => st.run);
  const meters = useDaw((st) => st.meters);
  const selected = useDaw((st) => st.selectedTrack === t.id);
  const select = useDaw((st) => st.select);
  const color = useDaw((st) => trackColor(st.project?.tracks ?? [], t.id));
  const pan = t.pan === 0 ? "C" : t.pan < 0 ? `L${Math.round(-t.pan * 100)}` : `R${Math.round(t.pan * 100)}`;
  return (
    <div className={cx(s.channel, selected && s.channelSel)} style={{ "--c": color } as React.CSSProperties} onMouseDown={() => select(useDaw.getState().selectedClip, t.id)}>
      <Knob small label="Pan" text={pan} title={S.panHelp(pan)} value={t.pan} min={-1} max={1} step={0.01} home={0} onChange={(v) => run("track.set", { track_id: t.id, pan: v })} />
      <div className={s.faderRow}>
        <Fader db={t.volume_db} onChange={(db) => run("track.set", { track_id: t.id, volume_db: db })} />
        <VMeter m={meters.tracks[i]} />
      </div>
      <span className={s.channelDb}>{formatDb(t.volume_db)}</span>
      <div className={s.trackBtns}>
        <button className={cx(s.btn, s.small, t.mute && s.on)} onClick={() => run("track.set", { track_id: t.id, mute: !t.mute })}>
          {S.mute}
        </button>
        <button className={cx(s.btn, s.small, t.solo && s.on)} onClick={() => run("track.set", { track_id: t.id, solo: !t.solo })}>
          {S.solo}
        </button>
      </div>
      <div className={s.tapeLabel} title={t.name}>
        {t.name}
      </div>
    </div>
  );
}

/** The selected track's effects at a glance: on / off, and which tone. */
function Quick({ t }: { t: Track }) {
  const run = useDaw((st) => st.run);
  const setPanel = useDaw((st) => st.setPanel);
  return (
    <div className={s.quick}>
      <button className={s.quickName} onClick={() => setPanel("fx")}>
        {t.name}
      </button>
      <div className={s.lamps} role="group" aria-label={S.channelTone}>
        {t.fx.length === 0 && <span className={s.muted}>{S.noEffects}</span>}
        {t.fx.map((fx, i) => (
          <button key={`${i}-${fx.type}`} className={cx(s.lamp, !fx.bypass && s.lampLit)} aria-pressed={!fx.bypass} onClick={() => run("fx.set", { track_id: t.id, index: i, effect: { ...fx, bypass: !fx.bypass } })}>
            <i />
            {S.fxNames[fx.type]}
          </button>
        ))}
      </div>
      <Tones trackId={t.id} hasFx={t.fx.length > 0} />
    </div>
  );
}

export function Mixer() {
  const project = useDaw((st) => st.project);
  const meters = useDaw((st) => st.meters);
  useDaw((st) => st.meterTick);
  const run = useDaw((st) => st.run);
  const selectedTrack = useDaw((st) => st.selectedTrack);
  if (!project) return null;
  const chosen = project.tracks.find((t) => t.id === selectedTrack);
  return (
    <div className={s.mixer}>
      <div className={s.strips}>
      {project.tracks.map((t, i) => (
        <Strip key={t.id} t={t} i={i} />
      ))}
      <div className={cx(s.channel, s.channelMaster)}>
        <div className={s.knobGap} />
        <div className={s.faderRow}>
          <Fader db={project.master.volume_db} onChange={(db) => run("master.set", { volume_db: db })} />
          <VMeter m={meters.master[0]} />
          <VMeter m={meters.master[1]} />
        </div>
        <span className={s.channelDb}>{formatDb(project.master.volume_db)}</span>
        <div className={s.knobGap} />
        <div className={s.tapeLabel}>{S.master}</div>
      </div>
      </div>
      {chosen && <Quick t={chosen} />}
    </div>
  );
}
