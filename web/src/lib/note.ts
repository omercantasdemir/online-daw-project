// Frequencies as notes, for the tuner.

const NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];

export interface Note {
  name: string;
  octave: number;
  /** How far off, −50…50 (hundredths of a semitone). */
  cents: number;
}

/** The nearest note in equal temperament, A4 = 440 Hz. */
export function noteOf(hz: number): Note {
  const midi = 69 + 12 * Math.log2(hz / 440);
  const n = Math.round(midi);
  return { name: NAMES[((n % 12) + 12) % 12], octave: Math.floor(n / 12) - 1, cents: Math.round((midi - n) * 1000) / 10 };
}

/** Within this many cents a string counts as in tune. */
export const IN_TUNE = 3;

/** The middle of the last few readings: one wrong octave or a pick attack doesn't move it. */
export function steady(readings: number[]): number {
  const s = [...readings].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
