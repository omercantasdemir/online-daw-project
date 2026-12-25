"use client";

import { useRef } from "react";
import { cx } from "./cx";
import s from "./ui.module.css";

export interface KnobProps {
  value: number;
  min: number;
  max: number;
  step: number;
  /** Double-click goes here. */
  home: number;
  onChange: (v: number) => void;
  label: string;
  /** The value as people read it. */
  text: string;
  title?: string;
  /** Even turns for ratios (frequencies, times). */
  log?: boolean;
  small?: boolean;
}

/** Pixels of dragging for the whole range. */
const TRAVEL = 170;

/** A knob: drag up / down (or sideways), arrow keys, double-click for the usual value. */
export function Knob({ value, min, max, step, home, onChange, label, text, title, log, small }: KnobProps) {
  const drag = useRef<{ x: number; y: number; turn: number } | null>(null);
  const turnOf = (v: number) => (log ? Math.log(Math.max(min, v) / min) / Math.log(max / min) : (v - min) / (max - min));
  const set = (turn: number) => {
    const t = Math.min(1, Math.max(0, turn));
    const v = log ? min * (max / min) ** t : min + t * (max - min);
    const next = Math.min(max, Math.max(min, Math.round(v / step) * step));
    const clean = Number(next.toFixed(4));
    if (clean !== value) onChange(clean);
  };
  const turn = turnOf(value);
  return (
    <div className={cx(s.knob, small && s.knobSmall)}>
      <div
        className={s.knobCap}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={text}
        title={title ?? label}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, turn };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (d) set(d.turn + (d.y - e.clientY + (e.clientX - d.x)) / (e.shiftKey ? TRAVEL * 5 : TRAVEL));
        }}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
        onDoubleClick={() => onChange(home)}
        onKeyDown={(e) => {
          const by = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 }[e.key];
          if (by === undefined) return;
          e.preventDefault();
          e.stopPropagation();
          if (log) set(turn + by * 0.02);
          else onChange(Number(Math.min(max, Math.max(min, value + by * Math.max(step, (max - min) / 100))).toFixed(4)));
        }}
      >
        <i style={{ transform: `rotate(${(-135 + turn * 270).toFixed(1)}deg)` }} />
      </div>
      {!small && (
        <>
          <span className={s.knobLabel}>{label}</span>
          <span className={s.knobText}>{text}</span>
        </>
      )}
    </div>
  );
}
