"use client";

import { useDaw } from "@/store";
import { S } from "@/strings";
import s from "./ui.module.css";

export function ClipPanel() {
  const project = useDaw((st) => st.project);
  const selected = useDaw((st) => st.selectedClip);
  const position = useDaw((st) => st.status.position);
  const run = useDaw((st) => st.run);
  if (!project) return null;
  const c = project.tracks.flatMap((t) => t.clips).find((c) => c.id === selected);
  if (!c) return <div className={s.muted}>{S.selectClip}</div>;
  const ms = (f: number) => Math.round((f / project.sample_rate) * 1000);
  const frames = (v: string) => Math.round((Number(v) / 1000) * project.sample_rate);
  return (
    <div className={s.form}>
      <div className={s.section}>
        <span className={s.title}>{c.media}</span>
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
