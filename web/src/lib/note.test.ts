import { describe, expect, it } from "vitest";
import { noteOf, steady } from "./note";

describe("noteOf", () => {
  it("names the open strings of a 7-string and a bass", () => {
    const open = [30.868, 41.203, 61.735, 82.407, 110, 146.83, 196, 246.94, 329.63];
    expect(open.map((hz) => `${noteOf(hz).name}${noteOf(hz).octave}`)).toEqual(["B0", "E1", "B1", "E2", "A2", "D3", "G3", "B3", "E4"]);
    for (const hz of open) expect(Math.abs(noteOf(hz).cents)).toBeLessThan(0.2);
  });
  it("tells how far off a note is", () => {
    expect(noteOf(110 * 2 ** (-20 / 1200))).toEqual({ name: "A", octave: 2, cents: -20 });
    expect(noteOf(466.16).name).toBe("A♯");
  });
});

it("steady ignores one wrong reading", () => {
  expect(steady([110, 220, 110.2, 110.1, 109.9])).toBe(110.1);
});
