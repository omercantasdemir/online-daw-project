"use client";

import { useEffect, useState } from "react";
import { type DrumClip, type DrumLane, framesPerBar } from "@/engine/protocol";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import s from "./ui.module.css";

function findDrum(tracks: { id: number; drums: DrumClip[] }[], id: number | null) {
  for (const t of tracks) {
    const d = t.drums.find((d) => d.id === id);
    if (d) return { d, trackId: t.id };
  }
  return null;
}

export function DrumEditor() {
  const project = useDaw((st) => st.project);
  const selectedClip = useDaw((st) => st.selectedClip);
  const selectedTrack = useDaw((st) => st.selectedTrack);
  const position = useDaw((st) => st.status.position);
  const { run, select } = useDaw.getState();
  const [kit, setKit] = useState<string[]>([]);
  useEffect(() => {
    run<string[]>("drums.kit").then((k) => k && setKit(k));
  }, [run]);
  if (!project) return null;
  const found = findDrum(project.tracks, selectedClip);
  if (!found) {
    return (
      <div className={s.row}>
        <span className={s.muted}>{S.selectDrumClip}</span>
        {selectedTrack != null && (
          <button
            className={s.btn}
            onClick={async () => {
              const bar = framesPerBar(project);
              const r = await run<{ clip_id: number }>("drums.add", { track_id: selectedTrack, start: Math.round(Math.floor(position / bar) * bar), bars: 1 });
              if (r) select(r.clip_id, selectedTrack);
            }}
          >
            {S.addDrumClip}
          </button>
        )}
      </div>
    );
  }
  const { d } = found;
  const steps = d.bars * d.steps_per_bar;
  const beatEvery = Math.max(1, d.steps_per_bar / project.time_signature[0]);
  const setLanes = (lanes: DrumLane[]) => run("drums.set", { clip_id: d.id, lanes });
  const toggle = (li: number, si: number, accent: boolean) => {
    const lanes = d.lanes.map((l) => ({ ...l, steps: [...l.steps] }));
    const cur = lanes[li].steps[si];
    lanes[li].steps[si] = accent ? (cur === 127 ? 0 : 127) : cur ? 0 : 100;
    setLanes(lanes);
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div className={s.row}>
        <span className={s.muted}>{S.bars}</span>
        <select className={s.select} value={d.bars} onChange={(e) => run("drums.set", { clip_id: d.id, bars: Number(e.target.value) })}>
          {[1, 2, 4, 8, 16].map((b) => (
            <option key={b}>{b}</option>
          ))}
        </select>
        <span className={s.muted}>{S.steps}</span>
        <select className={s.select} value={d.steps_per_bar} onChange={(e) => run("drums.set", { clip_id: d.id, steps_per_bar: Number(e.target.value) })}>
          {[4, 8, 12, 16, 24, 32].map((b) => (
            <option key={b}>{b}</option>
          ))}
        </select>
        <button
          className={s.btn}
          disabled={d.lanes.length >= 16}
          onClick={() => {
            const used = new Set(d.lanes.map((l) => l.sound));
            const sound = kit.find((k) => !used.has(k)) ?? kit[0] ?? "kick";
            setLanes([...d.lanes, { sound, gain_db: 0, steps: new Array(steps).fill(0) }]);
          }}
        >
          {S.addLane}
        </button>
        <button className={s.btn} onClick={() => run("drums.delete", { clip_id: d.id })}>
          {S.delete}
        </button>
        <span className={s.muted}>click = on/off · shift+click = accent</span>
      </div>
      <div className={s.drumGrid} style={{ gridTemplateColumns: `200px repeat(${steps}, minmax(14px, 1fr))` }}>
        {d.lanes.map((l, li) => (
          <div key={li} style={{ display: "contents" }}>
            <div className={s.drumLaneHead}>
              <select
                className={s.select}
                value={l.sound}
                onChange={(e) => setLanes(d.lanes.map((x, i) => (i === li ? { ...x, sound: e.target.value } : x)))}
              >
                {[...new Set([...kit, l.sound])].map((k) => (
                  <option key={k} value={k}>
                    {S.kit[k] ?? k}
                  </option>
                ))}
              </select>
              <input
                type="range"
                min={-24}
                max={6}
                step={0.5}
                value={l.gain_db}
                style={{ width: 60 }}
                title={`${l.gain_db} dB`}
                onChange={(e) => setLanes(d.lanes.map((x, i) => (i === li ? { ...x, gain_db: Number(e.target.value) } : x)))}
              />
              <button className={cx(s.btn, s.small)} onClick={() => setLanes(d.lanes.filter((_, i) => i !== li))}>
                ✕
              </button>
            </div>
            {l.steps.slice(0, steps).map((v, si) => (
              <button
                key={si}
                className={cx(s.step, si % beatEvery === 0 && s.stepBeat, v > 0 && s.stepOn)}
                style={v > 0 ? { opacity: 0.45 + 0.55 * (v / 127) } : undefined}
                onClick={(e) => toggle(li, si, e.shiftKey)}
                title={`${S.step(si + 1)}${v ? ` · ${v}` : ""}`}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
