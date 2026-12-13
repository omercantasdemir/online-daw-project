import { describe, expect, it } from "vitest";
import { MeterBallistics, dbToFader, faderToDb, formatBars, formatClock, parseBars, parseClock, snapFrames, snapTo } from "./audio-math";

const T = { sample_rate: 48000, tempo_bpm: 120, time_signature: [4, 4] as [number, number] };

describe("fader curve", () => {
  it("maps landmarks and inverts", () => {
    expect(faderToDb(0.75)).toBeCloseTo(0);
    expect(faderToDb(1)).toBeCloseTo(12);
    expect(faderToDb(0)).toBe(-96);
    for (const db of [-60, -24, -6, 0, 3, 12]) expect(faderToDb(dbToFader(db))).toBeCloseTo(db, 6);
  });
});

describe("meter ballistics", () => {
  it("rises at once, falls 20 dB/s, holds 1.5 s, lights clip", () => {
    const m = new MeterBallistics();
    m.update(1, 0.05);
    expect(m.level).toBeCloseTo(0);
    m.update(0, 0.5);
    expect(m.level).toBeCloseTo(-10);
    expect(m.hold).toBeCloseTo(0);
    m.update(0, 1.1);
    expect(m.hold).toBeLessThan(0);
    m.update(1.2, 0.05);
    expect(m.clipped).toBe(true);
  });
});

describe("time", () => {
  it("formats and parses bars", () => {
    expect(formatBars(0, T)).toBe("1.1.1");
    expect(formatBars(24000, T)).toBe("1.2.1");
    expect(formatBars(96000 + 6000, T)).toBe("2.1.2");
    expect(parseBars("2.1.2", T)).toBe(102000);
    expect(parseBars("1.5", T)).toBeNull();
  });
  it("formats and parses the clock", () => {
    expect(formatClock(48000 * 61.5, 48000)).toBe("1:01.500");
    expect(parseClock("1:01.5", 48000)).toBe(48000 * 61.5);
  });
  it("snaps", () => {
    expect(snapFrames("bar", T)).toBe(96000);
    expect(snapFrames("1/16", T)).toBe(6000);
    expect(snapTo(14000, 6000)).toBe(12000);
    expect(snapTo(-5, 0)).toBe(0);
  });
});
