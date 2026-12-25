"use client";

import { useEffect, useState } from "react";
import { projectEnd } from "@/engine/protocol";
import { formatBars, formatClock, parseBars } from "@/lib/audio-math";
import { needle, reels } from "@/lib/playhead";
import { TIME_SIGNATURES, parseTempoBpm } from "@/lib/topbar";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import { Reel } from "./Reel";
import s from "./ui.module.css";

const SWEEP = 48;
const MARKS = [-30, -20, -10, -7, -5, -3, 0, 3, 6];
const NUMBERS = [-20, -10, -5, 0, 6];

function mark(db: number, r: number): [number, number] {
  const a = (needle(db) * SWEEP * Math.PI) / 180;
  return [100 + Math.sin(a) * r, 128 - Math.cos(a) * r];
}

/** One side's level, with a needle. */
function Vu({ side, label }: { side: 0 | 1; label: string }) {
  const m = useDaw((st) => st.meters.master[side]);
  useDaw((st) => st.meterTick);
  return (
    <div className={s.vu} onClick={() => m.resetClip()} title={S.meterHelp}>
      <svg viewBox="0 0 200 116" aria-hidden="true">
        {MARKS.map((db) => {
          const [x1, y1] = mark(db, 84);
          const [x2, y2] = mark(db, NUMBERS.includes(db) ? 94 : 90);
          return <line key={db} x1={x1} y1={y1} x2={x2} y2={y2} stroke={db >= 0 ? "#c4281a" : "#3a2a10"} strokeWidth={db >= 0 ? 3.2 : 2} />;
        })}
        {NUMBERS.map((db) => {
          const [x, y] = mark(db, 104);
          return (
            <text key={db} x={x} y={y + 4} textAnchor="middle" fontSize="11" fontWeight="600" fill={db >= 0 ? "#b32114" : "#3a2a10"}>
              {db > 0 ? `+${db}` : Math.abs(db)}
            </text>
          );
        })}
        <text x="14" y="106" fontSize="14" fontWeight="650" fill="#3a2a10">
          {label}
        </text>
        <g className={s.needle} style={{ transform: `rotate(${(needle(m.level) * SWEEP).toFixed(1)}deg)` }}>
          <line x1="100" y1="128" x2="100" y2="36" stroke="#1a1206" strokeWidth="2.4" strokeLinecap="round" />
        </g>
        <circle cx="184" cy="100" r="6" fill={m.clipped ? "#ff3b24" : "#7a3a2c"} className={cx(m.clipped && s.lampOn)} />
      </svg>
    </div>
  );
}

/** Bar and beat on counter wheels; click to type where to go. */
function Counter() {
  const project = useDaw((st) => st.project);
  const position = useDaw((st) => st.status.position);
  const [typed, setTyped] = useState<string | null>(null);
  if (!project) return null;
  if (typed != null) {
    return (
      <input
        className={cx(s.input, s.counterInput)}
        value={typed}
        autoFocus
        onFocus={(e) => e.target.select()}
        onChange={(e) => setTyped(e.target.value)}
        onBlur={() => setTyped(null)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setTyped(null);
          if (e.key !== "Enter") return;
          const f = parseBars(typed, project);
          if (f != null) void useDaw.getState().run("transport.locate", { frame: f });
          setTyped(null);
        }}
        aria-label={S.positionHelp}
      />
    );
  }
  const now = formatBars(position, project);
  const [bar, beat] = now.split(".");
  return (
    <button className={s.counter} onClick={() => setTyped(now)} title={S.positionHelp} aria-label={`${S.positionHelp}: ${now}`}>
      {[...bar.padStart(3, "0")].map((d, i) => (
        <b key={i}>{d}</b>
      ))}
      <b className={s.counterBeat}>{beat}</b>
    </button>
  );
}

/** The top of the machine: reels, meters, counter, tempo. */
export function Deck() {
  const project = useDaw((st) => st.project);
  const conn = useDaw((st) => st.conn);
  const playing = useDaw((st) => st.status.playing);
  const position = useDaw((st) => st.status.position);
  const { run } = useDaw.getState();
  const [tempo, setTempo] = useState("");
  useEffect(() => {
    if (project) setTempo(String(project.tempo_bpm));
  }, [project?.tempo_bpm, project]);
  const p = project;
  const name = p?.name ?? S.appName;
  const tape = reels(p ? position / Math.max(p.sample_rate * 60, projectEnd(p)) : 0);
  return (
    <header className={s.deck}>
      <Reel id="rl" tape={tape.left} turning={playing} />
      <div className={s.deckPanel}>
        <Vu side={0} label={S.left} />
        <div className={s.deckMid}>
          <div className={s.deckName}>
            <span title={name}>{name}</span>
            <span className={s.badge}>{conn?.kind === "mock" ? S.demo : conn?.kind === "browser" ? S.browser : S.engine}</span>
          </div>
          <Counter />
          {p && (
            <div className={s.deckTempo}>
              <input
                className={cx(s.input, s.tempoInput)}
                value={tempo}
                onChange={(e) => setTempo(e.target.value)}
                onBlur={() => {
                  const next = parseTempoBpm(tempo, p.tempo_bpm);
                  if (next != null) run("project.set", { tempo_bpm: next });
                  else setTempo(String(p.tempo_bpm));
                }}
                onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                inputMode="decimal"
                aria-label={S.tempo}
              />
              <span>{S.tempo}</span>
              <select
                className={s.select}
                value={`${p.time_signature[0]}/${p.time_signature[1]}`}
                aria-label={S.timeSignature}
                onChange={(e) => run("project.set", { time_signature: e.target.value.split("/").map(Number) })}
              >
                {TIME_SIGNATURES.map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
              <span className={s.deckClock}>{formatClock(position, p.sample_rate)}</span>
            </div>
          )}
        </div>
        <Vu side={1} label={S.right} />
      </div>
      <Reel id="rr" tape={tape.right} turning={playing} />
    </header>
  );
}
