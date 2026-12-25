"use client";

import { useState } from "react";
import { type Clip, clipName } from "@/engine/protocol";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import s from "./ui.module.css";

/** Speed and pitch: made anew on release, so it isn't done for every step of a drag. */
function StretchControls({ c }: { c: Clip }) {
  const run = useDaw((st) => st.run);
  const [draft, setDraft] = useState<{ speed: number; semitones: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const now = { speed: c.stretch?.speed ?? 1, semitones: c.stretch?.semitones ?? 0 };
  const v = draft ?? now;
  const send = async (next: { speed: number; semitones: number }) => {
    if (next.speed === now.speed && next.semitones === now.semitones) {
      setDraft(null);
      return;
    }
    setBusy(true);
    await run("clip.stretch", { clip_id: c.id, ...next });
    setBusy(false);
    setDraft(null);
  };
  const slider = (key: "speed" | "semitones", label: string, min: number, max: number, step: number, text: string) => (
    <label className={s.param}>
      <span>{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={v[key]}
        disabled={busy}
        onChange={(e) => setDraft({ ...v, [key]: Number(e.target.value) })}
        onPointerUp={() => draft && void send(draft)}
        onKeyUp={() => draft && void send(draft)}
        onBlur={() => draft && !busy && void send(draft)}
      />
      <span className={s.muted}>{text}</span>
    </label>
  );
  return (
    <>
      {slider("speed", S.speed, 0.5, 2, 0.01, `×${v.speed.toFixed(2)}`)}
      {slider("semitones", S.pitch, -12, 12, 1, `${v.semitones > 0 ? "+" : ""}${v.semitones} ${S.semitones}`)}
      <div className={s.row}>
        <button className={s.btn} disabled={busy || !c.stretch} onClick={() => void send({ speed: 1, semitones: 0 })}>
          {S.asRecorded}
        </button>
        {busy && (
          <span className={s.muted} role="status">
            {S.working}
          </span>
        )}
      </div>
    </>
  );
}

export function ClipPanel() {
  const project = useDaw((st) => st.project);
  const selected = useDaw((st) => st.selectedClip);
  const position = useDaw((st) => st.status.position);
  const run = useDaw((st) => st.run);
  if (!project) return null;
  const track = project.tracks.find((t) => t.clips.some((c) => c.id === selected));
  const c = track?.clips.find((c) => c.id === selected);
  if (!c) return <div className={s.muted}>{S.selectClip}</div>;
  const ms = (f: number) => Math.round((f / project.sample_rate) * 1000);
  const frames = (v: string) => Math.round((Number(v) / 1000) * project.sample_rate);
  return (
    <div className={s.form}>
      <div className={s.section}>
        <input
          className={s.input}
          key={`${c.id}-${c.name}`}
          defaultValue={clipName(c, track)}
          maxLength={200}
          aria-label={S.name}
          onBlur={(e) => {
            const name = e.target.value.trim();
            if (name && name !== clipName(c, track)) run("clip.set", { clip_id: c.id, name });
          }}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
        <label className={s.param}>
          <span>{S.gain}</span>
          <input type="range" min={-24} max={12} step={0.5} value={c.gain_db} onChange={(e) => run("clip.set", { clip_id: c.id, gain_db: Number(e.target.value) })} />
          <span className={s.muted}>{c.gain_db.toFixed(1)} dB</span>
        </label>
        <label className={s.param}>
          <span>{S.fadeIn}</span>
          <input className={s.input} type="number" min={0} defaultValue={ms(c.fade_in)} key={`fi${c.fade_in}`} onBlur={(e) => run("clip.set", { clip_id: c.id, fade_in: frames(e.target.value) })} />
          <span className={s.muted}>ms</span>
        </label>
        <label className={s.param}>
          <span>{S.fadeOut}</span>
          <input className={s.input} type="number" min={0} defaultValue={ms(c.fade_out)} key={`fo${c.fade_out}`} onBlur={(e) => run("clip.set", { clip_id: c.id, fade_out: frames(e.target.value) })} />
          <span className={s.muted}>ms</span>
        </label>
        <label className={s.row}>
          <input type="checkbox" checked={c.reverse} onChange={(e) => run("clip.set", { clip_id: c.id, reverse: e.target.checked })} />
          <span>{S.reverse}</span>
        </label>
      </div>
      <div className={s.section}>
        {c.takes && c.takes.length > 1 && (
          <>
            <span className={s.title}>{S.takes}</span>
            <div className={s.row} role="radiogroup" aria-label={S.takes}>
              {c.takes.map((_, i) => (
                <button key={i} role="radio" aria-checked={i === (c.take ?? 0)} className={cx(s.btn, i === (c.take ?? 0) && s.on)} onClick={() => run("clip.take", { clip_id: c.id, take: i })}>
                  {i + 1}
                </button>
              ))}
            </div>
            <span className={s.muted}>{S.takesHelp}</span>
          </>
        )}
        <StretchControls key={c.id} c={c} />
      </div>
      <div className={s.section}>
        <button className={s.btn} disabled={position <= c.start || position >= c.start + c.length} onClick={() => run("clip.split", { clip_id: c.id, at: position })}>
          {S.splitAtPlayhead}
        </button>
        <button className={s.btn} onClick={() => run("clip.duplicate", { clip_id: c.id, start: c.start + c.length })}>
          {S.duplicate}
        </button>
        <button className={s.btn} onClick={() => run("clip.delete", { clip_id: c.id })}>
          {S.delete}
        </button>
        <span className={s.muted}>
          {S.clipRange((c.start / project.sample_rate).toFixed(3), ((c.start + c.length) / project.sample_rate).toFixed(3))}
        </span>
      </div>
    </div>
  );
}
