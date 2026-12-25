import { describe, expect, it } from "vitest";
import { Playhead, needle, reels, tapeStart } from "./playhead";

describe("Playhead", () => {
  it("runs evenly between uneven messages", () => {
    const p = new Playhead(48000);
    p.tell(0, 0);
    p.at(0, null);
    let last = 0;
    for (let ms = 16; ms < 2000; ms += 16) {
      // Messages every ~50 ms, up to 8 ms late.
      if (ms % 48 === 0) p.tell(ms * 48, ms + ((ms / 48) % 3) * 4);
      const at = p.at(ms, null);
      expect(at - last).toBeGreaterThan(16 * 48 * 0.7);
      expect(at - last).toBeLessThan(16 * 48 * 1.3);
      last = at;
    }
    expect(Math.abs(last - 1984 * 48)).toBeLessThan(48000 * 0.02);
  });
  it("goes round a loop and follows a jump at once", () => {
    const p = new Playhead(48000);
    const loop = { start: 1000, end: 49000 };
    p.tell(48500, 0);
    p.at(0, loop);
    expect(p.at(20, loop)).toBeLessThan(3000);
    p.tell(960000, 40);
    expect(p.at(40, loop)).toBeCloseTo(960000, -3);
  });
});

describe("tapeStart", () => {
  it("keeps the playhead in the middle once there's tape behind it", () => {
    expect(tapeStart(10_000, 1000, 100, 0, null)).toBe(0);
    expect(tapeStart(150_000, 1000, 100, 0, null)).toBe(100_000);
  });
  it("leaves a loop that fits on screen where it is", () => {
    const loop = { start: 60_000, end: 100_000 };
    expect(tapeStart(99_000, 1000, 100, 20_000, loop)).toBe(20_000);
    expect(tapeStart(99_000, 1000, 100, 0, { start: 200_000, end: 240_000 })).toBe(49_000);
    expect(tapeStart(61_000, 1000, 100, 500_000, loop)).toBe(30_000);
    expect(tapeStart(99_000, 1000, 10, 0, loop)).toBe(94_000);
  });
});

it("needle and reels stay on their scales", () => {
  expect(needle(-96)).toBeCloseTo(-1, 1);
  expect(needle(6)).toBeCloseTo(1, 5);
  expect(needle(0)).toBeGreaterThan(needle(-6));
  expect(reels(0)).toEqual({ left: 1, right: 0.6 });
  expect(reels(2).right).toBe(1);
});
