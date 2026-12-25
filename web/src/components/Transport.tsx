"use client";

import { nextLoopRange } from "@/lib/topbar";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import s from "./ui.module.css";

const ICONS = {
  home: "M5 4h3v16H5zM20 4v16L9 12z",
  stop: "M5 5h14v14H5z",
  play: "M7 3.5v17L21 12z",
  record: "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16z",
  loop: "M7 7h9V4l5 4.5L16 13v-3H8v4H5V9a2 2 0 0 1 2-2zm10 10H8v3l-5-4.5L8 11v3h8v-4h3v5a2 2 0 0 1-2 2z",
  click: "M9 3h6l4 18H5zM11 6l-2 9h3l6-9-1-1-4 7V6z",
};

function Key({ icon, text, title, down, tone, onClick, disabled }: { icon: keyof typeof ICONS; text: string; title: string; down?: boolean; tone?: "play" | "rec" | "loop"; onClick: () => void; disabled: boolean }) {
  return (
    <button className={cx(s.key, down && s.keyDown, tone && s[`key_${tone}`])} title={title} aria-label={text} aria-pressed={down} onClick={onClick} disabled={disabled}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path fillRule="evenodd" d={ICONS[icon]} />
      </svg>
      <span>{text}</span>
    </button>
  );
}

/** The big keys. */
export function Transport() {
  const p = useDaw((st) => st.project);
  const status = useDaw((st) => st.status);
  const isBrowser = useDaw((st) => st.conn?.kind === "browser");
  const countIn = useDaw((st) => st.countIn);
  const { run, record, setCountIn, setTuner } = useDaw.getState();
  const off = !p;
  const busy = status.recording || Boolean(status.count_in);
  const loopOn = Boolean(p?.loop_enabled && p.loop_range);
  return (
    <div className={s.transport}>
      <div className={s.keys}>
        <Key icon="home" text={S.home} title={`${S.home} (Home)`} onClick={() => run("transport.locate", { frame: 0 })} disabled={off} />
        <Key icon="stop" text={S.stop} title={`${S.play} / ${S.stop} (${S.spaceKey})`} onClick={() => run("transport.stop")} disabled={off} />
        <Key icon="play" text={S.play} title={`${S.play} / ${S.stop} (${S.spaceKey})`} tone="play" down={status.playing} onClick={() => run("transport.play")} disabled={off} />
        <Key icon="record" text={S.record} title={`${S.record} (R) · ${S.loopRecordHelp}`} tone="rec" down={busy} onClick={record} disabled={off} />
        <Key icon="loop" text={S.loop} title={`${S.loop} (L)`} tone="loop" down={loopOn} onClick={() => p && run("transport.loop", nextLoopRange(p, status.position))} disabled={off} />
        <Key icon="click" text={S.metronome} title={`${S.metronome} (K)`} tone="loop" down={Boolean(p?.metronome)} onClick={() => run("transport.metronome", { on: !p?.metronome })} disabled={off} />
      </div>
      <div className={s.keysMore}>
        {!isBrowser && (
          <button className={s.btn} onClick={() => setCountIn((countIn + 1) % 3)} disabled={off} title={`${S.countIn(countIn)} · ${S.countInHelp}`} aria-label={S.countIn(countIn)}>
            {S.countIn(countIn)}
          </button>
        )}
        <button className={s.btn} onClick={() => setTuner(true)} disabled={off}>
          {S.tuner}
        </button>
      </div>
    </div>
  );
}
