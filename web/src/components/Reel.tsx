import { cx } from "./cx";
import s from "./ui.module.css";

const arm = (deg: number) => {
  const at = (d: number, r: number) => `${(50 + Math.cos((d * Math.PI) / 180) * r).toFixed(2)} ${(50 + Math.sin((d * Math.PI) / 180) * r).toFixed(2)}`;
  return `M${at(deg - 14, 10)} L${at(deg - 28, 25)} A25 25 0 0 1 ${at(deg + 28, 25)} L${at(deg + 14, 10)} Z`;
};
const ARMS = [30, 150, 270].map(arm).join(" ");

/** A tape reel; `tape` is how full it is (0.6 … 1). Turns while `turning`. */
export function Reel({ id, tape, turning }: { id: string; tape: number; turning: boolean }) {
  return (
    <svg className={s.reel} viewBox="0 0 100 100" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}m`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fff" />
          <stop offset="0.4" stopColor="#dfe3e6" />
          <stop offset="0.62" stopColor="#a4adb5" />
          <stop offset="1" stopColor="#fafbfc" />
        </linearGradient>
        <radialGradient id={`${id}t`}>
          <stop offset="0.5" stopColor="#4a2b1e" />
          <stop offset="0.74" stopColor="#71452f" />
          <stop offset="0.76" stopColor="#51301f" />
          <stop offset="1" stopColor="#6b4130" />
        </radialGradient>
      </defs>
      <circle cx="50" cy="50" r="49.5" fill={`url(#${id}m)`} />
      <circle cx="50" cy="50" r={(46.5 * tape).toFixed(1)} fill={`url(#${id}t)`} />
      <circle cx="50" cy="50" r="28.5" fill={`url(#${id}m)`} />
      <g className={cx(s.reelHub, turning && s.reelOn)}>
        <path d={ARMS} fill="#20242a" />
        <circle cx="50" cy="50" r="2.8" fill="#33393f" />
        <circle cx="50" cy="43.500" r="1.1" fill="#8b949c" />
      </g>
    </svg>
  );
}
