import { describe, expect, it } from "vitest";
import { addPoint, formatLineValue, movePoint, pointAt, valueToY, yToValue } from "./lines";

const view = { start: 0, fpp: 100, trackHeight: 84 };
const P = (at: number, value: number) => ({ at, value });

describe("automation lines", () => {
  it("goes from height to value and back", () => {
    for (const db of [6, 0, -12, -30]) expect(yToValue("volume", valueToY("volume", db, 84), 84)).toBeCloseTo(db, 1);
    for (const pan of [-1, 0, 0.5, 1]) expect(yToValue("pan", valueToY("pan", pan, 84), 84)).toBeCloseTo(pan, 2);
    expect(yToValue("volume", 84, 84)).toBe(-96);
    expect(valueToY("volume", -96, 84)).toBe(valueToY("volume", -42, 84));
    expect(yToValue("volume", valueToY("volume", 0.5, 84), 84)).toBe(0); // sticks to 0 dB
  });

  it("finds, adds and moves points in time order", () => {
    const pts = [P(1000, 0), P(5000, -6)];
    expect(pointAt(pts, "volume", view, 52, valueToY("volume", -6, 84) + 3)).toBe(1);
    expect(pointAt(pts, "volume", view, 30, 40)).toBe(-1);
    expect(addPoint(pts, P(3000, -3))).toEqual({ points: [P(1000, 0), P(3000, -3), P(5000, -6)], index: 1 });
    expect(addPoint(pts, P(5000, 2))).toEqual({ points: [P(1000, 0), P(5000, 2)], index: 1 });
    expect(addPoint([], P(7, 1)).index).toBe(0);
    expect(movePoint(pts, 0, 9999, 1)).toEqual([P(4999, 1), P(5000, -6)]);
    expect(movePoint(pts, 0, -50, 1)[0].at).toBe(0);
  });

  it("writes values the way people read them", () => {
    expect([formatLineValue("volume", -96), formatLineValue("volume", 2), formatLineValue("volume", -3.5), formatLineValue("pan", -0.3), formatLineValue("pan", 0)]).toEqual(["−∞ dB", "+2.0 dB", "−3.5 dB", "L30", "C"]);
  });
});
