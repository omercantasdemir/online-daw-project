import { describe, expect, it } from "vitest";
import { demoProject } from "@/engine/mock";
import type { Clip } from "@/engine/protocol";
import { RULER, dragFade, dragTrim, hitTest, trimLimits, zoomAt } from "./geometry";

const v = { start: 0, fpp: 1000, trackHeight: 80 };

describe("hit testing", () => {
  const p = demoProject(); // guitar clip 96000…480000 on track 0, drums on track 2
  const y0 = RULER + 40;
  it("finds clips, edges and fade handles", () => {
    expect(hitTest(p, v, 10, 5).kind).toBe("ruler");
    expect(hitTest(p, v, 10, y0)).toEqual({ kind: "lane", track: 0 });
    expect(hitTest(p, v, 200, y0)).toMatchObject({ kind: "clip", track: 0 });
    expect(hitTest(p, v, 97, y0).kind).toBe("clip-start");
    expect(hitTest(p, v, 478, y0).kind).toBe("clip-end");
    const c = p.tracks[0].clips[0];
    c.fade_in = 48000;
    expect(hitTest(p, v, 144, RULER + 3).kind).toBe("fade-in");
    expect(hitTest(p, v, 200, RULER + 2 * 80 + 40)).toMatchObject({ kind: "drum", track: 2 });
    expect(hitTest(p, v, 200, RULER + 3 * 80 + 10).kind).toBe("none");
  });
});

describe("drag maths", () => {
  const c: Clip = { id: 1, media: "m", start: 1000, offset: 100, length: 500, gain_db: 0, reverse: false, fade_in: 0, fade_out: 0 };
  it("keeps trims inside the recording", () => {
    expect(trimLimits(c, 1000)).toEqual({ minStart: 900, maxEnd: 1900 });
    expect(dragTrim(c, 1000, "start", 0, 0)).toEqual({ start: 900, end: 1500 });
    expect(dragTrim(c, 1000, "end", 5000, 0)).toEqual({ start: 1000, end: 1900 });
    expect(dragTrim(c, 1000, "end", 0, 0)).toEqual({ start: 1000, end: 1001 });
    const r = { ...c, reverse: true };
    expect(trimLimits(r, 1000)).toEqual({ minStart: 600, maxEnd: 1600 });
  });
  it("clamps fades", () => {
    expect(dragFade(c, "in", 1200)).toBe(200);
    expect(dragFade({ ...c, fade_out: 400 }, "in", 1450)).toBe(100);
    expect(dragFade(c, "out", 1300)).toBe(200);
  });
  it("zooms around the pointer", () => {
    const z = zoomAt({ start: 1000, fpp: 100, trackHeight: 80 }, 50, 0.5);
    expect(z.fpp).toBe(50);
    expect(z.start + 50 * z.fpp).toBe(1000 + 50 * 100);
  });
});
