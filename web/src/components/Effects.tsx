"use client";

import { useRef, useState } from "react";
import { DEFAULT_EFFECTS, EFFECT_PARAMS, type EffectType, type Fx } from "@/engine/protocol";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import s from "./ui.module.css";

const NAMES: Record<EffectType, string> = { gain: "Gain", eq: "EQ", gate: "Noise gate", delay: "Delay", reverb: "Reverb", cab: "Cab IR" };
const LABELS: Record<string, string> = {
  db: "Gain",
  low_db: "Low",
  mid_db: "Mid",
  mid_hz: "Mid freq",
  high_db: "High",
  threshold_db: "Threshold",
  release_ms: "Release",
  ms: "Time",
  feedback: "Feedback",
  mix: "Mix",
  size: "Size",
  damping: "Damping",
};

function FxCard({ trackId, index, fx, count }: { trackId: number; index: number; fx: Fx; count: number }) {
  const run = useDaw((st) => st.run);
  // Slider moves are sent at most ~30 times a second.
  const last = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const send = (next: Fx, now = false) => {
    if (pending.current) clearTimeout(pending.current);
    const go = () => {
      last.current = Date.now();
      run("fx.set", { track_id: trackId, index, effect: next });
    };
    if (now || Date.now() - last.current > 33) go();
    else pending.current = setTimeout(go, 33);
  };
  const params = EFFECT_PARAMS[fx.type];
  const v = fx as unknown as Record<string, number>;
  return (
    <div className={cx(s.fxCard, fx.bypass && s.fxOff)}>
      <div className={s.fxHead}>
        <span className={s.title}>{NAMES[fx.type]}</span>
        <span className={s.spacer} />
        <button className={cx(s.btn, s.small)} disabled={index === 0} onClick={() => run("fx.move", { track_id: trackId, from: index, to: index - 1 })} title="Earlier">
          ←
        </button>
        <button className={cx(s.btn, s.small)} disabled={index === count - 1} onClick={() => run("fx.move", { track_id: trackId, from: index, to: index + 1 })} title="Later">
          →
        </button>
        <button className={cx(s.btn, s.small, !fx.bypass && s.on)} onClick={() => send({ ...fx, bypass: !fx.bypass }, true)} title={S.bypass}>
          ⏻
        </button>
        <button className={cx(s.btn, s.small)} onClick={() => run("fx.remove", { track_id: trackId, index })} title={S.remove}>
          ✕
        </button>
      </div>
      {fx.type === "cab" && <span className={s.muted}>{fx.media}</span>}
      {params.map((p) => (
        <label key={p.key} className={s.param}>
          <span>{LABELS[p.key] ?? p.key}</span>
          <input type="range" min={p.min} max={p.max} step={p.step} value={v[p.key]} onChange={(e) => send({ ...fx, [p.key]: Number(e.target.value) } as Fx)} />
          <span className={s.muted}>
            {Number(v[p.key]).toFixed(p.step < 1 ? (p.step < 0.1 ? 2 : 1) : 0)} {p.unit}
          </span>
        </label>
      ))}
    </div>
  );
}

export function Effects() {
  const project = useDaw((st) => st.project);
  const selected = useDaw((st) => st.selectedTrack);
  const run = useDaw((st) => st.run);
  const [cabPath, setCabPath] = useState<string | null>(null);
  const t = project?.tracks.find((t) => t.id === selected);
  if (!t) return <div className={s.muted}>{S.selectTrack}</div>;
  const addCab = async () => {
    if (!cabPath?.trim()) return;
    const m = await run<{ media: string }>("media.add", { path: cabPath.trim() });
    if (m) {
      await run("fx.add", { track_id: t.id, effect: { type: "cab", media: m.media, mix: 1, bypass: false } });
      setCabPath(null);
    }
  };
  return (
    <div className={s.fxChain}>
      {t.fx.map((fx, i) => (
        <FxCard key={`${i}-${fx.type}`} trackId={t.id} index={i} fx={fx} count={t.fx.length} />
      ))}
      <div className={s.section} style={{ width: 230 }}>
        <span className={s.title}>{t.name}</span>
        <select
          className={s.select}
          value=""
          onChange={(e) => {
            const type = e.target.value as EffectType;
            if (type === "cab") setCabPath("");
            else if (type) run("fx.add", { track_id: t.id, effect: { ...DEFAULT_EFFECTS[type], bypass: false } });
          }}
        >
          <option value="">{S.addEffect}</option>
          {(Object.keys(NAMES) as EffectType[]).map((k) => (
            <option key={k} value={k}>
              {NAMES[k]}
            </option>
          ))}
        </select>
        {cabPath !== null && (
          <>
            <input className={s.input} autoFocus value={cabPath} onChange={(e) => setCabPath(e.target.value)} placeholder={S.cabPath} onKeyDown={(e) => e.key === "Enter" && addCab()} />
            <div className={s.row}>
              <button className={cx(s.btn, s.on)} onClick={addCab}>
                {S.loadIr}
              </button>
              <button className={s.btn} onClick={() => setCabPath(null)}>
                ✕
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
