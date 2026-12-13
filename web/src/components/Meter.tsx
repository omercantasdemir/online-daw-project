"use client";

import { type MeterBallistics, meterFraction } from "@/lib/audio-math";
import s from "./ui.module.css";

export function VMeter({ m }: { m?: MeterBallistics }) {
  const level = m ? meterFraction(m.level) : 0;
  const hold = m ? meterFraction(m.hold) : 0;
  return (
    <div className={s.meter} onClick={() => m?.resetClip()} title="Peak (click clears the clip light)">
      <div className={s.meterFill} style={{ height: `${level * 100}%` }} />
      {hold > 0 && <div className={s.meterHold} style={{ bottom: `calc(${hold * 100}% - 1px)` }} />}
      {m?.clipped && <div className={s.meterClip} />}
    </div>
  );
}

export function HMeter({ m }: { m?: MeterBallistics }) {
  const level = m ? meterFraction(m.level) : 0;
  return (
    <div className={s.hMeter}>
      <div className={s.hMeterFill} style={{ width: `${level * 100}%` }} />
    </div>
  );
}
