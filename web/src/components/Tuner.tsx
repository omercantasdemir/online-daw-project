"use client";

import { useEffect, useRef, useState } from "react";
import { IN_TUNE, noteOf, steady } from "@/lib/note";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import s from "./ui.module.css";

/** Readings this unclear don't count. */
const CLEAR = 0.7;
/** The last note stays on screen this long after the string dies. */
const LINGER_MS = 1500;

function Dial({ trackInput }: { trackInput: number }) {
  const setOpen = useDaw((st) => st.setTuner);
  const heard = useDaw((st) => st.heard);
  const conn = useDaw((st) => st.conn);
  const audio = useDaw((st) => st.status.audio);
  const { run } = useDaw.getState();
  const [input, setInput] = useState(trackInput);
  const recent = useRef<number[]>([]);
  const lastHeard = useRef(0);
  const live = conn?.kind !== "browser";

  useEffect(() => {
    recent.current = [];
    void run("tuner.set", { input });
    return () => {
      if (useDaw.getState().conn) void run("tuner.set", { input: null });
    };
  }, [input, run]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setOpen]);

  const [hz, setHz] = useState<number | null>(null);
  useEffect(() => {
    if (!heard) return;
    const now = Date.now();
    if (heard.hz != null && heard.clarity >= CLEAR) {
      // A new string starts afresh, the same one gets steadier.
      const r = recent.current;
      if (r.length > 0 && Math.abs(Math.log2(heard.hz / r[r.length - 1])) > 1 / 24) r.length = 0;
      r.push(heard.hz);
      if (r.length > 5) r.shift();
      lastHeard.current = now;
      setHz(steady(r));
    } else if (now - lastHeard.current > LINGER_MS) {
      recent.current = [];
      setHz(null);
    }
  }, [heard]);

  const note = hz == null ? null : noteOf(hz);
  const ok = note != null && Math.abs(note.cents) <= IN_TUNE;
  return (
    <div className={s.overlay} onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div className={cx(s.modal, s.tuner)} role="dialog" aria-modal="true" aria-label={S.tuner}>
        <div className={s.row}>
          <span className={s.title}>{S.tuner}</span>
          <span className={s.spacer} />
          {live && (
            <select className={s.select} value={input} onChange={(e) => setInput(Number(e.target.value))} aria-label={S.input}>
              {Array.from({ length: Math.max(audio?.in_channels ?? 1, input + 1) }, (_, i) => (
                <option key={i} value={i}>
                  {S.inN(i + 1)}
                </option>
              ))}
            </select>
          )}
          <button className={cx(s.btn, s.iconBtn)} onClick={() => setOpen(false)} aria-label={S.close} autoFocus>
            ✕
          </button>
        </div>
        <div className={cx(s.tunerNote, ok && s.tunerOk)}>
          {note ? note.name : "–"}
          <sub>{note?.octave ?? ""}</sub>
        </div>
        <div className={s.tunerScale} aria-hidden="true">
          {Array.from({ length: 21 }, (_, i) => (
            <i key={i} style={{ height: i === 10 ? 26 : i % 5 === 0 ? 16 : 9 }} />
          ))}
          {note && <b className={cx(ok && s.tunerNeedleOk)} style={{ left: `${50 + Math.max(-50, Math.min(50, note.cents))}%` }} />}
        </div>
        <div className={s.tunerText} role="status">
          {note ? (
            <>
              <span>{ok ? S.tunerOk : note.cents < 0 ? S.tunerFlat : S.tunerSharp}</span>
              <span className={s.muted}>
                {note.cents > 0 ? "+" : ""}
                {note.cents.toFixed(0)} cent · {hz!.toFixed(1)} Hz
              </span>
            </>
          ) : (
            <span className={s.muted}>{heard && heard.level < 0.0003 ? S.tunerNoSound : S.tunerPlay}</span>
          )}
        </div>
      </div>
    </div>
  );
}

export function Tuner() {
  const open = useDaw((st) => st.tunerOpen);
  const input = useDaw((st) => {
    const ts = st.project?.tracks ?? [];
    return (ts.find((t) => t.id === st.selectedTrack && t.input != null) ?? ts.find((t) => t.armed && t.input != null))?.input ?? 0;
  });
  return open ? <Dial trackInput={input} /> : null;
}
